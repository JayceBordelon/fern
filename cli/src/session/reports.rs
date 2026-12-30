//! What agents write to the Orchestrator. The daemon hands it over as a turn of its own, or puts it
//! into the running one. The ledger keeps every message until the client has taken it.
use super::*;

/// A single longer message still travels, on its own.
const SIZE: usize = 96 * 1024;
const AGAIN: Duration = Duration::from_secs(5);

/// Several messages in one text for the model.
pub(super) struct Letter {
    pub id: String,
    pub text: String,
    /// Who wrote, for the page.
    pub cause: Vec<Value>,
    /// The last message it holds. Every earlier one is in it, or was closed.
    pub through: i64,
}

/// Puts the messages into a letter until it is full. `name` tells the model who an agent is.
fn letter(batch: &[Value], name: impl Fn(&str) -> String) -> Letter {
    let mut parts = Vec::new();
    let (mut size, mut through) = (0, 0);
    let mut cause = Vec::new();
    for m in batch {
        let (from, kind, seq) = (text(&m["from"]), text(&m["kind"]), m["seq"].as_i64());
        // Whoever asked got an answer or has ended.
        if m["closed"] == true {
            through = seq.unwrap_or(through);
            continue;
        }
        let mut head = format!("{} · {kind}", name(&from));
        if kind == "done" {
            head += &format!(" ({})", m["status"].as_str().unwrap_or("idle"));
        }
        head += &format!(" · #{}", m["seq"]);
        let task = m["task"].as_str().map(str::to_owned);
        let replies = m["replies_to"].as_array().into_iter().flatten();
        let answers: Vec<_> = task
            .into_iter()
            .chain(replies.map(|seq| format!("#{seq}")))
            .collect();
        if !answers.is_empty() {
            head += &format!(" · replies to {}", answers.join(", "));
        }
        let said = m["text"].as_str().filter(|text| !text.is_empty());
        let mut part = format!("{head}\n{}", said.unwrap_or("(no text)"));
        if kind == "question" {
            part += &format!(
                "\nAnswer with worker_send {{\"worker\":\"{from}\",\"re\":{},\"message\":\"…\"}}.",
                m["seq"]
            );
        }
        if !parts.is_empty() && size + part.len() > SIZE {
            break;
        }
        size += part.len();
        through = seq.unwrap_or(through);
        parts.push(part);
        cause.push(json!({"from":from,"kind":kind,"status":m["status"]}));
    }
    let intro = match parts.len() {
        1 => "Heldout relayed a message from a worker in this run.".to_owned(),
        n => format!("Heldout relayed {n} messages from workers in this run."),
    };
    parts.insert(0, intro);
    Letter {
        id: uuid::Uuid::new_v4().to_string(),
        text: format!(
            "<heldout source=\"workers\">\n{}\n</heldout>",
            parts.join("\n\n")
        ),
        cause,
        through,
    }
}

impl Hub {
    /// Whether the agents' messages can go out now.
    pub(super) fn listens(&self) -> bool {
        !self.asleep && self.mail.is_some_and(|at| at <= time::Instant::now())
    }

    /// Hands over what agents wrote, if anything is due.
    pub(super) async fn report(&mut self) {
        let run = self.session.run.clone();
        let (batch, due) = match self.app.store.pending_messages(run, now_ms()).await {
            Ok(pending) => pending,
            Err(error) => {
                eprintln!("heldout: could not read what the agents wrote: {error:#}");
                self.mail = Some(time::Instant::now() + AGAIN);
                return;
            }
        };
        self.mail = due.map(|ms| time::Instant::now() + Duration::from_millis(ms));
        if batch.is_empty() {
            return;
        }
        // More can wait behind this letter.
        self.mail = Some(time::Instant::now());
        let letter = letter(&batch, |id| self.describe(id));
        if letter.cause.is_empty() {
            return self.took(letter.through).await;
        }
        let Some(turn) = &self.turn else {
            if signed_in().await.is_err() {
                self.mail = Some(time::Instant::now() + AGAIN);
                return;
            }
            return self.open_with(letter, true).await;
        };
        let action = Action::Steer {
            text: letter.text.clone(),
            images: Vec::new(),
            turn: turn.name.clone().unwrap_or_default(),
            id: letter.id.clone(),
        };
        self.flight = Some(Flight::Letter(letter));
        let client = self.client.as_ref();
        if client.is_none_or(|c| c.actions.try_send(action).is_err()) {
            self.refused();
        }
    }

    /// Opens a turn with a letter. Claude can already have it, if it came too late for the last one.
    pub(super) async fn open_with(&mut self, letter: Letter, send: bool) {
        let s = &self.session;
        let row = json!({"type":"turn","id":letter.id,"at_ms":now_ms(),"text":"","images":0,
            "model":s.model,"effort":s.effort,"from":"agents","cause":letter.cause});
        self.unsaved.insert(self.seq + 1, row.clone());
        self.begin(row);
        let turn = self.turn.as_mut().unwrap();
        turn.letter = Some(letter.through);
        turn.again = send.then(|| (letter.text.clone(), Vec::new()));
        self.save().await;
        if send {
            self.pass(letter.text, Vec::new());
        }
    }

    /// The client has these messages, so nobody sends them again.
    pub(super) async fn took(&mut self, through: i64) {
        let run = self.session.run.clone();
        if let Err(error) = self.app.store.ack_messages(run, through, now_ms()).await {
            eprintln!("heldout: could not mark the agents' messages as read: {error:#}");
        }
    }

    /// An agent as the model knows it: its ID, its title and its model.
    fn describe(&self, id: &str) -> String {
        let agent = self.app.workers.resolved_row(&self.session.run, id);
        let agent = agent.unwrap_or_default();
        let model = agent["model"].as_str().map(crate::commands::model_name);
        let names = [
            Some(id.to_owned()),
            agent["title"].as_str().map(str::to_owned),
            model,
        ];
        let names: Vec<_> = names
            .into_iter()
            .flatten()
            .filter(|n| !n.is_empty())
            .collect();
        names.join(" · ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wrote(seq: i64, kind: &str, more: Value) -> Value {
        let mut m = json!({"seq":seq,"from":"w1","kind":kind,"text":format!("text {seq}")});
        for (key, value) in more.as_object().unwrap() {
            m[key] = value.clone();
        }
        m
    }

    #[test]
    fn a_letter_says_who_wrote_what_and_how_to_answer() {
        let batch = [
            wrote(3, "note", json!({"text":""})),
            wrote(5, "question", json!({"closed":true})),
            wrote(7, "question", json!({})),
            wrote(
                8,
                "done",
                json!({"from":"w2","status":"failed","task":"t2","replies_to":[4,6]}),
            ),
        ];
        let all = letter(&batch, |id| format!("{id} · Agent"));
        assert_eq!(
            all.text,
            "<heldout source=\"workers\">\n\
             Heldout relayed 3 messages from workers in this run.\n\n\
             w1 · Agent · note · #3\n(no text)\n\n\
             w1 · Agent · question · #7\ntext 7\n\
             Answer with worker_send {\"worker\":\"w1\",\"re\":7,\"message\":\"…\"}.\n\n\
             w2 · Agent · done (failed) · #8 · replies to t2, #4, #6\ntext 8\n</heldout>"
        );
        assert_eq!(all.through, 8);
        assert_eq!(
            all.cause[2],
            json!({"from":"w2","kind":"done","status":"failed"})
        );
        // Nothing is left to say, but the question must not come up again.
        let closed = letter(&batch[1..2], str::to_owned);
        assert_eq!((closed.cause.len(), closed.through), (0, 5));
    }

    #[test]
    fn a_full_letter_leaves_the_rest_for_the_next_one() {
        let long = |seq, size| wrote(seq, "note", json!({"text":"x".repeat(size)}));
        let batch = [
            long(1, SIZE),
            long(2, SIZE / 2),
            long(3, SIZE / 4),
            long(4, SIZE / 2),
        ];
        for (from, through) in [(0, 1), (1, 3), (3, 4)] {
            assert_eq!(letter(&batch[from..], str::to_owned).through, through);
        }
    }
}
