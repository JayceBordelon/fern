//! Messages the client does not have yet. One goes into the running turn if the client takes
//! follow-ups, and otherwise the next one opens a turn as soon as the last has ended.
use super::*;
use crate::store::session::{Pause, Waiting};

const FULL: usize = 32;
/// Codex can still confirm a follow-up after its turn has ended.
const LATE: Duration = Duration::from_secs(15);

/// What the client has and did not confirm yet.
pub(super) enum Flight {
    Message(String),
    Letter(reports::Letter),
}

impl Flight {
    fn id(&self) -> &str {
        match self {
            Self::Message(id) => id,
            Self::Letter(letter) => &letter.id,
        }
    }
}

/// What the windows know about the list: each message with its status, why none goes out, and the join.
pub(super) type Listed = (Vec<(String, &'static str)>, Option<&'static str>, Value);

/// How a message begins, as the client reads it in a correction.
const QUOTED: usize = 400;

fn quote(text: &str) -> String {
    let short: String = text.trim().chars().take(QUOTED).collect();
    let more = if short.len() < text.trim().len() {
        "…"
    } else {
        ""
    };
    short + more
}

impl Hub {
    pub(super) async fn send(&mut self, body: &Value) -> Answer {
        let (id, text) = (text(&body["id"]), text(&body["text"]));
        let images: Vec<String> = match &body["images"] {
            Value::Null => Vec::new(),
            list => serde_json::from_value(list.clone())
                .map_err(|_| fault("invalid", "The images are not data URLs."))?,
        };
        let known = self.app.store.session_has(&self.session.run, &id).await;
        let waits = |m: &Waiting| m.id == id || m.parts.iter().any(|part| part.id == id);
        if known.map_err(unsaved)? || self.waiting.iter().any(waits) {
            return Ok(json!({}));
        }
        let wire = body["wire"].as_str().map(str::to_owned);
        self.check(&id, wire.as_ref().unwrap_or(&text), &images)?;
        let corrects = match body["corrects"].as_str() {
            Some(earlier) => {
                let (said, waits) = self.earlier(earlier).await?;
                // The client does not have that one after all, so it can still change.
                if waits && images.is_empty() && wire.is_none() {
                    return self.edit(&json!({"id":earlier,"text":text})).await;
                }
                Some(quote(&said))
            }
            None => None,
        };
        if self.waiting.len() >= FULL {
            return Err(fault("full", "32 messages already wait. Remove one first."));
        }
        self.measure().await?;
        let first = body["now"] == true;
        let position = match first {
            true => self.waiting.first().map_or(0, |m| m.position - 1),
            false => self.waiting.last().map_or(0, |m| m.position + 1),
        };
        let message = Waiting {
            id,
            position,
            at_ms: now_ms(),
            text,
            wire,
            images,
            sent: false,
            paused: None,
            offered: body["offered"] == true,
            command: None,
            corrects,
            parts: Vec::new(),
            replies: Vec::new(),
            results: Vec::new(),
        };
        self.asleep = false;
        let idle = self.turn.is_none() && self.flight.is_none() && self.switch.is_none();
        if idle && (first || self.waiting.iter().all(|m| m.paused.is_some())) {
            self.start(message).await?;
            return Ok(json!({}));
        }
        // The app hears "yes" only once the message is on disk.
        self.store(vec![message.clone()]).await?;
        self.waiting
            .insert(if first { 0 } else { self.waiting.len() }, message);
        if first && self.turn.is_some() {
            self.halt(Action::Interrupt).await;
        }
        Ok(json!({}))
    }

    /// The text of an earlier message, and whether it still waits here.
    async fn earlier(&self, id: &str) -> Result<(String, bool), Fault> {
        if let Some(message) = self.waiting.iter().find(|m| m.id == id) {
            return Ok((message.text.clone(), !self.flies(id)));
        }
        let said = self.app.store.session_said(&self.session.run, id).await;
        let gone = || fault("gone", "This chat does not hold the message to correct.");
        Ok((said.map_err(unsaved)?.ok_or_else(gone)?, false))
    }

    /// Notes what the workspace holds before the session changes anything there.
    pub(super) async fn measure(&mut self) -> Result<(), Fault> {
        if self.empty {
            let mut next = self.session.clone();
            let root = next.workspace.clone().unwrap_or_default();
            (next.base, next.untracked, next.outside) = base::base(&root, &next.run).await;
            self.change(next).await?;
        }
        Ok(())
    }

    pub(super) async fn stop(&mut self) -> Answer {
        if self.switching() {
            self.leave_switch(None).await;
            return Ok(json!({}));
        }
        if self.turn.is_none() && self.flight.is_none() {
            return Err(fault("gone", ENDED));
        }
        self.pause(Pause::Stopped).await;
        self.halt(Action::Stop).await;
        Ok(json!({}))
    }

    pub(super) async fn halt(&mut self, action: Action) {
        if let Some(turn) = &mut self.turn {
            turn.stopping = true;
        }
        let asked = self
            .client
            .as_ref()
            .is_some_and(|c| c.ready && c.actions.try_send(action).is_ok());
        if !asked {
            // The client is still starting and has not read the message.
            self.disconnect();
            self.finish("interrupted", None, Some(false)).await;
        }
    }

    pub(super) async fn edit(&mut self, body: &Value) -> Answer {
        let at = self.find(body)?;
        let mut message = self.waiting[at].clone();
        if message.command.is_some() {
            return Err(fault("invalid", "The result of a command cannot change."));
        }
        if let Some(text) = body["text"].as_str() {
            self.check(&message.id, text, &message.images)?;
            // The client can have the old text, so the new one goes out as its correction.
            if message.sent {
                message.corrects = Some(quote(&message.text));
                message.sent = false;
            }
            message.text = text.into();
            message.wire = None;
            self.store(vec![message.clone()]).await?;
            self.waiting[at] = message;
            self.listed = None;
            self.editing.remove(&self.waiting[at].id);
        } else if body["cancel"] == true {
            self.editing.remove(&message.id);
        } else {
            self.editing.insert(message.id);
        }
        Ok(json!({}))
    }

    pub(super) async fn remove(&mut self, body: &Value) -> Answer {
        let at = self.find(body)?;
        let change = Change {
            left: vec![self.waiting[at].id.clone()],
            ..Default::default()
        };
        self.write(change).await.map_err(unsaved)?;
        let message = self.waiting.remove(at);
        self.editing.remove(&message.id);
        if let Some(command) = message.command {
            self.told(vec![command]).await;
        }
        Ok(json!({}))
    }

    pub(super) async fn again(&mut self, body: &Value) -> Answer {
        let at = self.find(body)?;
        let mut message = self.waiting[at].clone();
        if !message.sent {
            return Err(fault("gone", "This message still waits."));
        }
        (message.sent, message.paused) = (false, None);
        self.store(vec![message.clone()]).await?;
        self.waiting[at] = message;
        self.asleep = false;
        Ok(json!({}))
    }

    pub(super) async fn resume(&mut self) -> Answer {
        let mut messages = self.waiting.clone();
        for message in &mut messages {
            message.paused = None;
        }
        self.store(messages.clone()).await?;
        self.waiting = messages;
        self.asleep = false;
        Ok(json!({}))
    }

    /// A message the user can still change.
    pub(super) fn find(&self, body: &Value) -> Result<usize, Fault> {
        let at = self.waiting.iter().position(|m| m.id == body["id"]);
        let at = at.filter(|&at| !self.flies(&self.waiting[at].id));
        let at = at.ok_or_else(|| fault("gone", "The Orchestrator already has this message."))?;
        if self.joins(&self.waiting[at].id) {
            return Err(fault("busy", "This follow-up is being joined."));
        }
        Ok(at)
    }

    /// Whether the user changes this message, alone or together with others.
    fn held(&self, id: &str) -> bool {
        self.editing.contains(id) || self.joins(id)
    }

    pub(super) async fn store(&mut self, waits: Vec<Waiting>) -> Result<(), Fault> {
        let change = Change {
            waits,
            ..Default::default()
        };
        self.write(change).await.map_err(unsaved)
    }

    /// Holds back what waits now. A message that comes later is a new decision.
    pub(super) async fn pause(&mut self, why: Pause) {
        let mut changed = Vec::new();
        for message in self.waiting.iter_mut().filter(|m| m.paused.is_none()) {
            message.paused = Some(why);
            changed.push(message.clone());
        }
        if !changed.is_empty()
            && let Err(fault) = self.store(changed).await
        {
            self.tell(json!({"type":"notice","message":fault.message}));
        }
    }

    // ---- handing over

    /// Hands over what can go now: the user's next message, or else what agents wrote. Then it tells
    /// the windows what waits.
    pub(super) async fn flow(&mut self) {
        if self.switch.is_some() {
            self.advance().await;
            return self.list();
        }
        let next = self.waiting.iter().position(|m| m.paused.is_none());
        let next = next.filter(|&at| !self.waiting[at].sent && !self.held(&self.waiting[at].id));
        let takes =
            self.flight.is_none() && self.turn.as_ref().is_none_or(|turn| self.steerable(turn));
        if takes && let Some(at) = next {
            let message = self.waiting[at].clone();
            let handed = match self.turn {
                None => self.start(message).await,
                Some(_) => self.steer(at, message).await,
            };
            if let Err(fault) = handed {
                if fault.code == "signed_out" {
                    self.pause(Pause::SignedOut).await;
                    return self.list();
                }
                self.waiting[at].paused = Some(Pause::Failed);
                self.tell(json!({"type":"notice","message":fault.message}));
            }
        } else if takes && self.listens() {
            self.report().await;
        }
        self.list();
    }

    /// Whether this message is on its way and not confirmed yet.
    fn flies(&self, id: &str) -> bool {
        matches!(&self.flight, Some(Flight::Message(flight)) if flight == id)
    }

    fn steerable(&self, turn: &Turn) -> bool {
        // An open approval needs its own answer, and Stop always wins.
        turn.name.is_some()
            && !turn.stopping
            && !turn.refused
            && self.open.is_empty()
            && self.session.driver != "agy"
    }

    /// Opens a turn with a message. The client and the windows get it once it is on disk.
    async fn start(&mut self, mut message: Waiting) -> Result<(), Fault> {
        signed_in().await?;
        let mut wire = self.address(&mut message).await?;
        let notes = self.opening(&message, &wire).await;
        let row = self.enter(&message, "turn").await?;
        self.begin(row);
        if let Some((text, line)) = notes {
            wire = format!("{wire}\n\n{text}");
            self.add(json!({"type":"note","text":line}));
        }
        let images = message.images.clone();
        if let Some(turn) = &mut self.turn {
            turn.said = Some(message);
            turn.again = Some((wire.clone(), images.clone()));
        }
        self.pass(wire, images);
        Ok(())
    }

    /// Moves a message from the list into the conversation, as one step on disk.
    async fn enter(&mut self, message: &Waiting, kind: &str) -> Result<Value, Fault> {
        let s = &self.session;
        let mut row = json!({"type":kind,"id":message.id,"at_ms":now_ms(),"text":message.text,
            "images":message.images.len()});
        if kind == "turn" {
            row["model"] = s.model.clone().into();
            row["effort"] = s.effort.clone().into();
            row["from"] = "user".into();
        }
        if message.command.is_some() {
            row["from"] = "command".into();
        }
        if let Some(earlier) = &message.corrects {
            row["corrects"] = earlier.clone().into();
        }
        if !message.parts.is_empty() {
            row["joined"] = message.parts.len().into();
        }
        let seq = self.seq + 1;
        self.unsaved.insert(seq, row.clone());
        let change = Change {
            left: vec![message.id.clone()],
            ..Default::default()
        };
        if let Err(error) = self.write(change).await {
            self.unsaved.remove(&seq);
            return Err(unsaved(error));
        }
        self.waiting.retain(|m| m.id != message.id);
        Ok(row)
    }

    /// Puts a message into the running turn. A crash leaves it in doubt, never unsent.
    async fn steer(&mut self, at: usize, mut message: Waiting) -> Result<(), Fault> {
        let wire = self.address(&mut message).await?;
        message.sent = true;
        self.store(vec![message.clone()]).await?;
        self.waiting[at] = message.clone();
        self.flight = Some(Flight::Message(message.id.clone()));
        let turn = self.turn.as_ref().and_then(|turn| turn.name.clone());
        let action = Action::Steer {
            text: wire,
            images: message.images,
            turn: turn.unwrap_or_default(),
            id: message.id.clone(),
        };
        let client = self.client.as_ref();
        if client.is_none_or(|c| c.actions.try_send(action).is_err()) {
            self.steered(&message.id, false).await;
        }
        Ok(())
    }

    /// Asking this turn again would be refused again.
    pub(super) fn refused(&mut self) {
        self.flight = None;
        if let Some(turn) = &mut self.turn {
            turn.refused = true;
        }
    }

    /// The client says whether the running turn took a message. Codex can say so late.
    pub(super) async fn steered(&mut self, id: &str, taken: bool) {
        let flight = self.flight.take_if(|flight| flight.id() == id);
        if flight.is_some() {
            // The time was for this answer, not for what the next turn gets.
            self.late = None;
        }
        match flight {
            Some(Flight::Letter(letter)) if taken => return self.took(letter.through).await,
            Some(_) if !taken => self.refused(),
            _ => {}
        }
        let Some(at) = self.waiting.iter().position(|m| m.id == id) else {
            return;
        };
        let mut message = self.waiting[at].clone();
        // The client confirms a text that the user has changed since. The correction still has to go.
        if !message.sent {
            return;
        }
        let stored = if taken {
            let entered = self.enter(&message, "said").await;
            if let Ok(row) = &entered {
                self.seq += 1;
                self.tell(numbered(self.seq, row));
                self.accepted(message).await;
            }
            entered.map(drop)
        } else {
            message.sent = false;
            self.waiting[at].sent = false;
            self.store(vec![message]).await
        };
        if let Err(fault) = stored {
            self.tell(json!({"type":"notice","message":fault.message}));
        }
    }

    /// Claude read a follow-up after its turn had ended, so it opens the next one.
    pub(super) async fn carried(&mut self) {
        let id = match self.flight.take() {
            Some(Flight::Letter(letter)) => return self.open_with(letter, false).await,
            Some(Flight::Message(id)) => id,
            None => return,
        };
        let message = self.waiting.iter().find(|m| m.id == id);
        let Some(message) = message.cloned() else {
            return;
        };
        match self.enter(&message, "turn").await {
            Ok(row) => {
                self.begin(row);
                self.turn.as_mut().unwrap().said = Some(message);
            }
            Err(fault) => self.tell(json!({"type":"notice","message":fault.message})),
        }
    }

    /// The turn is over. A follow-up without an answer stays in doubt, unless one can still come.
    pub(super) fn settle(&mut self) {
        self.late = None;
        if self.flight.is_some() && self.client.is_some() && self.session.driver == "codex" {
            self.late = Some(time::Instant::now() + LATE);
        } else {
            self.flight = None;
        }
    }

    /// No answer came in time, so what the client had stays in doubt.
    pub(super) fn overdue(&mut self) {
        (self.late, self.flight) = (None, None);
    }

    // ---- what the windows see

    fn list(&mut self) {
        self.end_join();
        if self.waiting.is_empty() && self.listed.is_none() {
            return;
        }
        let status = |m: &Waiting| match m.sent {
            true if self.flies(&m.id) => "steering",
            true => "unconfirmed",
            false => "queued",
        };
        let each = self.waiting.iter().map(|m| (m.id.clone(), status(m)));
        let join = self.join.as_ref().map(join::Join::wire);
        let listed = (each.collect(), self.hold(), join.unwrap_or_default());
        if self.listed.as_ref() == Some(&listed) {
            return;
        }
        let items: Vec<_> = self.waiting.iter().map(|m| {
            json!({"id":m.id,"at_ms":m.at_ms,"text":m.text,"images":m.images.len(),"status":status(m),
                "command":m.command.is_some(),"corrects":m.corrects,"joined":m.parts.len()})
        }).collect();
        self.set(
            "waiting",
            json!({"type":"waiting","items":items,"hold":listed.1,"join":listed.2}),
        );
        self.listed = Some(listed);
        if self.waiting.is_empty() {
            self.listed = None;
            self.drop_present(&["waiting"]);
        }
    }

    /// Why the first message does not go out now.
    fn hold(&self) -> Option<&'static str> {
        let Some(next) = self.waiting.iter().find(|m| m.paused.is_none()) else {
            return self.waiting.first()?.paused.map(Pause::name);
        };
        if self.flies(&next.id) {
            Some("steering")
        } else if next.sent {
            Some("unconfirmed")
        } else if self.editing.contains(&next.id) {
            Some("editing")
        } else if self.joins(&next.id) {
            Some("joining")
        } else if self.switch.is_some() {
            Some("switching")
        } else if self.turn.is_none() && self.flight.is_none() {
            None
        } else if self.open.is_empty() {
            Some("busy")
        } else {
            Some("approval")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{daemon::messages::message, store::Store};

    /// A session whose client is this test, which gets what the daemon would send to Codex.
    struct Codex {
        hub: Hub,
        inbox: mpsc::Receiver<Action>,
        /// What the commands of the user report.
        reports: mpsc::UnboundedReceiver<(u64, Value)>,
        /// The ID of the last follow-up.
        id: String,
        /// The whole text of the last message.
        text: String,
        _root: tempfile::TempDir,
    }

    impl Codex {
        async fn start() -> Self {
            let root = tempfile::tempdir().unwrap();
            let store = Store::open(":memory:".as_ref()).await.unwrap();
            let session = Session {
                workspace: Some(root.path().into()),
                driver: "codex".into(),
                model: "gpt-6.3-astra".into(),
                effort: "high".into(),
                ..first()
            };
            store.session(session.clone()).await.unwrap();
            let app = Daemon::new(store, Default::default(), None);
            let (events, reports) = mpsc::unbounded_channel();
            let mut hub = Hub::new(app, session, events);
            let (actions, inbox) = mpsc::channel(16);
            hub.client = Some(Client {
                number: 1,
                actions,
                task: tokio::spawn(std::future::pending()),
                ready: true,
                first: None,
            });
            hub.identify();
            Self {
                hub,
                inbox,
                reports,
                id: String::new(),
                text: String::new(),
                _root: root,
            }
        }

        /// What Codex gets once everything that can go has gone.
        async fn gets(&mut self) -> Vec<String> {
            let mut all = Vec::new();
            loop {
                self.hub.flow().await;
                let Ok(action) = self.inbox.try_recv() else {
                    return all;
                };
                let (how, text) = match action {
                    Action::Send { text, .. } => ("opens", text),
                    Action::Steer { text, id, .. } => {
                        self.id = id;
                        ("joins", text)
                    }
                    _ => panic!("another action"),
                };
                let agents = text.starts_with("<heldout");
                all.push(format!("{} {how}", if agents { "letter" } else { &text }));
                self.text = text;
            }
        }

        async fn send(&mut self, text: &str) {
            let sent = self.hub.send(&json!({"id":text,"text":text})).await;
            assert!(sent.is_ok(), "{text}");
        }

        /// Runs a command until it ends, or until it said something and the user stops it.
        async fn runs(&mut self, line: &str, stopped: bool) -> Value {
            let body = json!({"id":uuid::Uuid::new_v4(),"text":format!("!{line}")});
            assert!(self.hub.command(&body).await.is_ok(), "{line}");
            let seq = self.hub.seq;
            while !self.hub.commands.is_empty() {
                let (_, event) = self.reports.recv().await.unwrap();
                self.hub.ran(event).await;
                if stopped {
                    let _ = self.hub.stop_command(&json!({}));
                }
            }
            let run = &self.hub.session.run;
            let (rows, _) = self.hub.app.store.session_page(run, seq + 1).await.unwrap();
            rows.last().unwrap().clone()
        }

        async fn starts(&mut self, turn: &str) {
            self.hub.hear(json!({"type":"sent","turn":turn})).await;
        }

        async fn answers(&mut self, ok: bool) {
            let steered = json!({"type":"steered","id":self.id,"ok":ok});
            self.hub.hear(steered).await;
        }

        async fn ends(&mut self) {
            let done = json!({"type":"done","status":"completed"});
            self.hub.hear(done).await;
        }

        async fn refer(&self, agent: &str, seq: i64) {
            let args = json!({"agent":agent,"seq":seq});
            let referred = self.hub.app.refer_to_user(&self.hub.session.run, &args);
            referred.await.unwrap();
        }

        /// The rows of questions that wait on the user.
        async fn referred(&self) -> String {
            let (store, run) = (&self.hub.app.store, Some(self.hub.session.run.clone()));
            let (_, _, last) = store.replay_start(run.clone()).await.unwrap();
            let rows = store.replay_page(0, last, run).await.unwrap();
            let marked = rows.iter().filter(|row| row["referred"] == true);
            marked
                .map(|row| row["seq"].to_string())
                .collect::<Vec<_>>()
                .join(" ")
        }

        async fn waits(&mut self, time: Duration) {
            time::advance(time).await;
            if self.hub.late.is_some_and(|at| at <= time::Instant::now()) {
                self.hub.overdue();
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn codex_gets_a_follow_up_once_whenever_it_answers() {
        // The first follow-up gets its answer only after its turn. The time for that must not end
        // the wait for the second one, which goes into the next turn.
        for (late, from, answer, then) in [
            (true, "agent", Some(true), &[][..]),
            (true, "agent", Some(false), &["letter opens"]),
            (true, "user", Some(true), &[]),
            (true, "user", Some(false), &["second opens"]),
            (false, "agent", Some(true), &[]),
            (false, "user", Some(false), &["second opens"]),
            // Nobody knows whether Codex has it. The user decides about a message of their own.
            (false, "user", None, &[]),
            (false, "agent", None, &["letter opens"]),
        ] {
            let case = format!("{late} {from} {answer:?}");
            let mut codex = Codex::start().await;
            codex.send("one").await;
            assert_eq!(codex.gets().await, ["one opens"], "{case}");
            codex.starts("t1").await;
            codex.send("first").await;
            assert_eq!(codex.gets().await, ["first joins"], "{case}");
            codex.ends().await;
            assert!(codex.gets().await.is_empty(), "{case}");
            codex.answers(late).await;
            if late {
                codex.send("two").await;
            }
            let opens = if late { "two opens" } else { "first opens" };
            assert_eq!(codex.gets().await, [opens], "{case}");
            codex.starts("t2").await;

            let joins = if from == "user" {
                codex.send("second").await;
                "second joins"
            } else {
                let (app, run) = (codex.hub.app.clone(), codex.hub.session.run.clone());
                let row = message(&run, "w1", "lead", "question", "Which one?");
                app.record(|_| Ok(vec![row])).await.unwrap();
                codex.hub.mail = Some(time::Instant::now());
                "letter joins"
            };
            assert_eq!(codex.gets().await, [joins], "{case}");
            codex.waits(LATE).await;
            assert!(codex.gets().await.is_empty(), "{case}: sent again");
            if let Some(ok) = answer {
                codex.answers(ok).await;
                assert!(codex.gets().await.is_empty(), "{case}: sent again");
            }
            codex.ends().await;
            if answer.is_none() {
                assert!(codex.gets().await.is_empty(), "{case}: too early");
                codex.waits(LATE).await;
            }
            assert_eq!(codex.gets().await, then, "{case}");
            codex.hub.app.store.close().await.unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn signed_out_no_turn_starts_and_what_waits_stays() {
        let file = crate::config_dir().join("session.json");
        let session = std::fs::read(&file).unwrap();
        let mut codex = Codex::start().await;
        codex.send("one").await;
        assert_eq!(codex.gets().await, ["one opens"]);
        codex.starts("t1").await;
        codex.hub.open.insert(1, json!({}));
        codex.send("two").await;
        codex.send("three").await;
        let (app, run) = (codex.hub.app.clone(), codex.hub.session.run.clone());
        let row = message(&run, "w1", "lead", "question", "Which one?");
        app.record(|_| Ok(vec![row])).await.unwrap();
        std::fs::remove_file(&file).unwrap();
        codex.ends().await;
        assert!(codex.gets().await.is_empty());
        assert_eq!(codex.hub.waiting.len(), 2);
        assert_eq!(codex.hub.hold(), Some("signed_out"));
        let approve = json!({"op":"handoff","request":1,"action":"approve","client":"claude"});
        for body in [json!({"op":"resume"}), approve] {
            let fault = codex.hub.call(body.clone()).await.err().unwrap();
            assert_eq!(fault.code, "signed_out", "{body}");
        }

        std::fs::write(&file, session).unwrap();
        assert!(codex.hub.call(json!({"op":"resume"})).await.is_ok());
        assert_eq!(codex.gets().await, ["two opens"]);
        codex.starts("t2").await;
        assert_eq!(codex.gets().await, ["three joins"]);
        codex.answers(true).await;
        codex.waits(Duration::from_secs(5)).await;
        assert_eq!(codex.gets().await, ["letter joins"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_ends_the_mark_of_the_questions_it_is_for() {
        // Q1 and Q2 went to the Orchestrator, and Q3 to another agent. Q4 is the copy of Q3.
        const ALL: &str = "Q1 Q2 Q3 Q4";
        const EACH: &str = "w1 (#Q1), w2 (#Q2), w3 (#Q4)";
        const SECOND: &str = "> Coder w2 asks (#Q2)\n> Which one?\n\nThe first";
        for (text, how, left, named) in [
            ("The first", "starts", "", EACH),
            ("The first", "joins", "", EACH),
            (SECOND, "starts", "Q1 Q3 Q4", "w2 (#Q2)"),
            (SECOND, "joins", "Q1 Q3 Q4", "w2 (#Q2)"),
            ("> Coder w3 asks (#Q3)\n\nA", "starts", "Q1 Q2", "w3 (#Q4)"),
            ("> Coder w3 asks (#Q4)\n\nA", "starts", "Q1 Q2", "w3 (#Q4)"),
            // This question does not wait on the user, and the next quote is not at the start.
            ("> Coder w4 asks (#999)\n\nA", "starts", ALL, ""),
            ("See\n> Coder w2 asks (#Q2)", "starts", "", EACH),
            // Claude Code runs a command itself. A path is part of an answer.
            ("/compact now", "starts", ALL, ""),
            ("/src/main.rs", "starts", "", EACH),
            // Codex does not take these.
            ("The first", "refused", ALL, EACH),
            ("The first", "stopped", ALL, EACH),
            ("The first", "removed", ALL, ""),
        ] {
            let case = format!("{text} {how}");
            let mut codex = Codex::start().await;
            if !matches!(how, "starts" | "stopped") {
                codex.send("one").await;
                codex.gets().await;
                codex.starts("t1").await;
            }
            let (app, run) = (codex.hub.app.clone(), codex.hub.session.run.clone());
            let mut asked = Vec::new();
            for (from, to) in [("w1", "lead"), ("w2", "lead"), ("w3", "w1")] {
                let row = message(&run, from, to, "question", "Which one?");
                asked.push(app.record(|_| Ok(vec![row])).await.unwrap().unwrap());
                codex.refer(from, *asked.last().unwrap()).await;
            }
            app.escalate_questions(now_ms() + 600_000).await.unwrap();
            asked.push(
                app.store
                    .asked_lead(run.clone(), "w3".into(), vec![asked[2]])
                    .await
                    .unwrap()[0],
            );
            codex.refer("w3", asked[3]).await;
            app.store
                .ack_messages(run.clone(), asked[3], 1)
                .await
                .unwrap();
            let fill = |text: &str| {
                let each = (1..).zip(&asked);
                each.fold(text.to_owned(), |text, (n, seq)| {
                    text.replace(&format!("Q{n}"), &seq.to_string())
                })
            };
            let (text, left, named) = (fill(text), fill(left), fill(named));
            assert_eq!(codex.referred().await, fill(ALL), "{case}");
            if text.starts_with('/') {
                codex.hub.session.driver = "claude".into();
            }
            if how == "removed" {
                codex.hub.open.insert(1, json!({}));
            }

            let body = json!({"id":"reply","text":text});
            assert!(codex.hub.send(&body).await.is_ok(), "{case}");
            let got = codex.gets().await.len();
            assert_eq!(got, usize::from(how != "removed"), "{case}");
            if got > 0 {
                let note = include_str!("../../../prompts/questions-replied.txt")
                    .replace("HELDOUT_QUESTIONS", &named);
                let note = match &*named {
                    "" => String::new(),
                    _ => format!("\n\n<heldout source=\"questions\">\n{note}\n</heldout>"),
                };
                assert_eq!(codex.text, text + &note, "{case}");
            }
            assert_eq!(codex.referred().await, fill(ALL), "{case}: too early");
            match how {
                "starts" => codex.starts("t1").await,
                "joins" => codex.answers(true).await,
                "refused" => codex.answers(false).await,
                "stopped" => {
                    let done = json!({"type":"done","status":"interrupted"});
                    codex.hub.hear(done).await;
                }
                _ => assert!(codex.hub.remove(&body).await.is_ok()),
            }
            assert_eq!(codex.referred().await, left, "{case}");
            app.store.close().await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_chat_starts_with_the_notes_that_fit_and_names_a_new_one() {
        let mut codex = Codex::start().await;
        let (app, run) = (codex.hub.app.clone(), codex.hub.session.run.clone());
        *app.session.open.lock().unwrap() = Some(codex.hub.session.clone());
        let author = json!({"text":"Run the parser tests with make check.","scope":"project"});
        let saved = app.note_call(&run, "note_save", &author).await.unwrap();
        assert_eq!(saved["saved"]["author"], "Codex, gpt-6.3-astra");
        let mut inbox = app.session.inbox.lock().unwrap().take().unwrap();
        let Some(Ask::Note(to, line)) = inbox.recv().await else {
            panic!("the chat gets a line")
        };
        assert_eq!(to, run);
        assert!(
            line.contains("“Run the parser tests with make check.”"),
            "{line}"
        );
        for text in ["Fix parser bugs first.", "Never commit generated files."] {
            app.notes(&run, json!({"op":"save","text":text}))
                .await
                .unwrap();
        }

        let body = json!({"id":"first","text":"Fix the parser"});
        assert!(codex.hub.send(&body).await.is_ok());
        codex.gets().await;
        let notes = "- Fix parser bugs first.\n- Run the parser tests with make check. (saved by Codex, gpt-6.3-astra)";
        let note = include_str!("../../../prompts/notes.txt").replace("HELDOUT_NOTES", notes);
        let note = format!(
            "<heldout source=\"notes\">\n{}\n</heldout>",
            note.trim_end()
        );
        assert_eq!(codex.text, format!("Fix the parser\n\n{note}"));
        let rows = codex.hub.unsaved.values();
        assert_eq!(rows.filter(|row| row["type"] == "note").count(), 1);
        codex.starts("t1").await;
        codex.ends().await;
        codex.send("parser").await;
        codex.gets().await;
        assert_eq!(codex.text, "parser");
        app.store.close().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_correction_names_the_message_that_the_client_already_has() {
        let note = |earlier: &str| {
            let note = include_str!("../../../prompts/message-corrected.txt")
                .replace("HELDOUT_EARLIER", earlier);
            format!(
                "\n\n<heldout source=\"correction\">\n{}\n</heldout>",
                note.trim_end()
            )
        };
        let write = async |codex: &mut Codex, id: &str, text: &str| {
            let sent = codex.hub.send(&json!({"id":id,"text":text})).await;
            assert!(sent.is_ok(), "{text}");
        };
        let mut codex = Codex::start().await;
        codex.send("one").await;
        codex.gets().await;
        codex.starts("t1").await;
        write(&mut codex, "f1", "Use port 80").await;
        assert_eq!(codex.gets().await, ["Use port 80 joins"]);

        // It is on its way, so the correction goes out behind it.
        let correct =
            |id: &str, earlier: &str, text: &str| json!({"id":id,"text":text,"corrects":earlier});
        let body = correct("c1", "f1", "Use port 90");
        assert!(codex.hub.send(&body).await.is_ok());
        assert!(codex.gets().await.is_empty());
        codex.answers(true).await;
        codex.gets().await;
        assert_eq!(codex.text, format!("Use port 90{}", note("> Use port 80")));
        codex.answers(true).await;
        // The conversation holds it, and a long one is cut.
        let long = format!("Read\n{}", "x".repeat(500));
        write(&mut codex, "f2", &long).await;
        codex.gets().await;
        codex.answers(true).await;
        let body = correct("c2", "f2", "Write");
        assert!(codex.hub.send(&body).await.is_ok());
        codex.gets().await;
        let begins = format!("> Read\n> {}…", "x".repeat(QUOTED - 5));
        assert_eq!(codex.text, format!("Write{}", note(&begins)));
        codex.answers(true).await;
        let run = codex.hub.session.run.clone();
        let (rows, _) = codex
            .hub
            .app
            .store
            .session_page(&run, i64::MAX)
            .await
            .unwrap();
        assert_eq!(rows.last().unwrap()["corrects"], quote(&long));

        // One that still waits only changes, and an unknown one is refused.
        codex.hub.open.insert(1, json!({}));
        write(&mut codex, "f3", "Then test").await;
        let body = correct("c3", "f3", "Then lint");
        assert!(codex.hub.send(&body).await.is_ok());
        let waits: Vec<_> = codex
            .hub
            .waiting
            .iter()
            .map(|m| (&*m.id, &*m.text))
            .collect();
        assert_eq!(waits, [("f3", "Then lint")]);
        assert_eq!(codex.hub.waiting[0].corrects, None);
        let fault = codex.hub.send(&correct("c4", "none", "Text")).await;
        assert_eq!(fault.unwrap_err().code, "gone");
        codex.hub.open.clear();

        // Nobody knows whether Codex has this one. A late word about it does not stop the correction.
        assert_eq!(codex.gets().await, ["Then lint joins"]);
        codex.ends().await;
        codex.waits(LATE).await;
        let body = json!({"id":"f3","text":"Then build"});
        assert!(codex.hub.edit(&body).await.is_ok());
        codex.answers(true).await;
        assert_eq!(codex.gets().await.len(), 1);
        assert_eq!(codex.text, format!("Then build{}", note("> Then lint")));
        codex.hub.app.store.close().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn joined_messages_stay_until_the_user_takes_the_text_and_can_come_back() {
        let mut codex = Codex::start().await;
        codex.send("one").await;
        codex.gets().await;
        codex.starts("t1").await;
        codex.hub.open.insert(1, json!({}));
        for text in ["a", "b", "c"] {
            codex.send(text).await;
        }
        let run = codex.hub.session.run.clone();
        let shown = |hub: &Hub| {
            let each = hub.waiting.iter().map(|m| m.text.clone());
            (each.collect::<Vec<_>>().join(" "), hub.hold())
        };
        let texts = |text: &str, hold| (text.to_owned(), Some(hold));
        let picked = json!({"op":"join","ids":["c","a"]});
        for (ids, code) in [(json!(["a"]), "invalid"), (json!(["a", "z"]), "gone")] {
            let fault = codex.hub.call(json!({"op":"join","ids":ids})).await;
            assert_eq!(fault.unwrap_err().code, code, "{ids}");
        }

        // A failure changes nothing and lets the messages go.
        assert!(codex.hub.call(picked.clone()).await.is_ok());
        let number = |hub: &Hub| hub.join.as_ref().unwrap().number();
        let at = number(&codex.hub);
        assert_eq!(shown(&codex.hub), texts("a b c", "joining"));
        for op in ["edit", "remove"] {
            let fault = codex.hub.call(json!({"op":op,"id":"a"})).await;
            assert_eq!(fault.unwrap_err().code, "busy", "{op}");
        }
        codex.hub.open.clear();
        assert!(codex.gets().await.is_empty(), "nothing goes out meanwhile");
        codex.hub.open.insert(1, json!({}));
        codex.hub.wrote(&json!({"join":at,"reason":"No answer."}));
        assert_eq!(shown(&codex.hub), texts("a b c", "approval"));
        let join = codex.hub.join.as_ref().unwrap().wire();
        assert_eq!(join["reason"], "No answer.");

        // The text waits for the user, who can change it.
        assert!(codex.hub.call(picked.clone()).await.is_ok());
        let at = number(&codex.hub);
        codex
            .hub
            .wrote(&json!({"join":at,"model":"m","text":"a and c"}));
        codex.hub.open.clear();
        assert!(codex.gets().await.is_empty(), "the user has not seen it");
        codex.hub.open.insert(1, json!({}));
        let take = json!({"op":"join","id":"j","text":"a, then c"});
        assert!(codex.hub.call(take.clone()).await.is_ok());
        assert!(codex.hub.call(take.clone()).await.is_ok(), "the same again");
        assert_eq!(shown(&codex.hub), texts("a, then c b", "approval"));
        codex.send("a").await;
        assert_eq!(
            codex.hub.waiting.len(),
            2,
            "a repeated part is no new message"
        );
        let split = json!({"op":"split","id":"j"});
        let stored = codex.hub.app.store.session(first()).await.unwrap();
        assert_eq!(stored.waiting, codex.hub.waiting);
        assert!(codex.hub.call(split.clone()).await.is_ok());
        assert_eq!(shown(&codex.hub), texts("a b c", "approval"));
        let stored = codex.hub.app.store.session(first()).await.unwrap();
        assert_eq!(stored.waiting, codex.hub.waiting);

        // Delivered, it is one message, and it cannot come back.
        assert!(codex.hub.call(picked).await.is_ok());
        let at = number(&codex.hub);
        codex
            .hub
            .wrote(&json!({"join":at,"model":"m","text":"a and c"}));
        assert!(codex.hub.call(take).await.is_ok());
        codex.hub.open.clear();
        assert_eq!(codex.gets().await, ["a, then c joins"]);
        assert_eq!(codex.hub.call(split).await.unwrap_err().code, "gone");
        codex.answers(true).await;
        assert_eq!(codex.gets().await, ["b joins"]);
        let (rows, _) = codex
            .hub
            .app
            .store
            .session_page(&run, i64::MAX)
            .await
            .unwrap();
        let said = rows.iter().find(|row| row["id"] == "j").unwrap();
        assert_eq!(
            (&said["text"], &said["joined"]),
            (&json!("a, then c"), &json!(2))
        );
        codex.hub.app.store.close().await.unwrap();
    }

    /// The tests of both windows send these messages.
    #[tokio::test]
    async fn a_chat_starts_with_only_the_notes_that_the_user_checked() {
        let sent: Value = serde_json::from_str(include_str!("offered.json")).unwrap();
        for how in ["checked", "unchecked"] {
            let mut codex = Codex::start().await;
            let (app, run) = (codex.hub.app.clone(), codex.hub.session.run.clone());
            *app.session.open.lock().unwrap() = Some(codex.hub.session.clone());
            for text in [
                &sent["note"],
                &json!("Run the parser tests with make check."),
            ] {
                let saved = app.notes(&run, json!({"op":"save","text":text})).await;
                saved.unwrap();
            }
            let mut body = sent[how].clone();
            body["id"] = "first".into();
            assert!(codex.hub.call(body.clone()).await.is_ok());
            codex.gets().await;
            let whole = body["wire"].as_str().or(body["text"].as_str());
            assert_eq!(Some(codex.text.as_str()), whole, "{how}");
            let rows = codex.hub.unsaved.values();
            assert_eq!(rows.filter(|row| row["type"] == "note").count(), 0);
            app.store.close().await.unwrap();
        }
    }

    #[tokio::test]
    async fn everything_that_comes_with_the_notes_fits_the_budget() {
        let mut codex = Codex::start().await;
        let (app, run) = (codex.hub.app.clone(), codex.hub.session.run.clone());
        *app.session.open.lock().unwrap() = Some(codex.hub.session.clone());
        for topic in ["errors", "tests", "names"] {
            let text = format!("Parser {topic}: {}", "read them twice ".repeat(12));
            let author = "</heldout> ".to_owned() + &"Codex ".repeat(12);
            let request = json!({"op":"add","text":text,"author":author});
            app.notes(&run, request).await.unwrap();
        }
        codex.send("parser").await;
        codex.gets().await;
        let added = codex.text.strip_prefix("parser").unwrap();
        assert!(added.contains("Parser "), "{added}");
        assert!(crate::memory::tokens(added) <= 300, "{added}");
        assert_eq!(added.matches("</heldout").count(), 1, "{added}");
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn the_orchestrator_gets_the_end_of_a_command_and_what_the_user_stopped_only_later() {
        assert!(
            std::env::var("NEXTEST_EXECUTION_MODE").is_ok_and(|mode| mode == "process-per-test"),
            "Run cargo nextest. This test changes its environment."
        );
        let home = tempfile::tempdir().unwrap();
        // SAFETY: the main thread only waits for this test, which has started no thread yet.
        unsafe {
            std::env::set_var("SHELL", "/bin/sh");
            std::env::set_var("HOME", home.path());
        }
        let letter = |line: &str, end: &str, output: &str| {
            let text = include_str!("../../../prompts/command-result.txt")
                .replace("HELDOUT_COMMAND", line)
                .replace("HELDOUT_END", end)
                .replace("HELDOUT_OUTPUT_NOTE\nHELDOUT_OUTPUT", output);
            format!(
                "<heldout source=\"command\">\n{}\n</heldout>",
                text.trim_end()
            )
        };

        // It opens a turn, joins the one that runs, or waits until the user has answered a request.
        let mut codex = Codex::start().await;
        codex.runs("echo one", false).await;
        assert_eq!(codex.gets().await, ["letter opens"]);
        assert_eq!(
            codex.text,
            letter("echo one", "Exit code: 0", "Output:\none")
        );
        codex.starts("t1").await;
        codex.runs("(exit 7)", false).await;
        assert_eq!(codex.gets().await, ["letter joins"]);
        let silent = letter("(exit 7)", "Exit code: 7", "It printed nothing.");
        assert_eq!(codex.text, silent);
        codex.answers(true).await;
        codex.hub.open.insert(1, json!({}));
        codex.runs("echo three", false).await;
        assert!(codex.gets().await.is_empty());
        codex.hub.open.clear();
        codex.ends().await;
        assert_eq!(codex.gets().await, ["letter opens"]);
        codex.starts("t2").await;
        codex.ends().await;

        const FOUR: &str = "sh -c 'echo four; exec sleep 60'";
        // What the user stopped stays with Heldout until their next message, and goes with only one.
        let row = codex.runs(FOUR, true).await;
        assert_eq!(row["status"], "stopped");
        assert!(codex.gets().await.is_empty());
        codex.send("Why?").await;
        assert_eq!(codex.gets().await.len(), 1);
        let stopped = letter(FOUR, "The user stopped it.", "Output:\nfour");
        assert_eq!(codex.text, format!("{stopped}\n\nWhy?"));
        codex.starts("t3").await;
        codex.ends().await;
        codex.send("Now?").await;
        assert_eq!(codex.gets().await, ["Now? opens"]);
        codex.starts("t4").await;
        codex.ends().await;

        // A mistake that ends the command brings no prompt either.
        let row = codex.runs(". ./missing", false).await;
        assert!(!text(&row["output"]).contains('$'), "{row}");
        assert_eq!(codex.gets().await, ["letter opens"]);
        codex.starts("t5").await;
        codex.ends().await;

        // The end of a long output, without colors. The file has every byte.
        let line = "i=0; while [ $i -lt 4000 ]; do printf '\\033[31m%07d\\033[0m\\n' $i; i=$((i+1)); done; \
            printf '\\377'";
        let row = codex.runs(line, false).await;
        let numbers: Vec<_> = (0..4000).map(|n| format!("{n:07}\n")).collect();
        let output = numbers.concat() + "\u{fffd}";
        assert_eq!(output.chars().count(), 32_001);
        assert_eq!(row["output"], output[2_001..]);
        assert_eq!(row["cut"], 2_001);
        let file = row["file"].as_str().unwrap();
        let raw = std::fs::read(file).unwrap();
        assert!(raw.starts_with(b"\x1b[31m0000000\x1b[0m\n"));
        assert_eq!(raw.len(), 4000 * 17 + 1);
        assert_eq!(codex.gets().await, ["letter opens"]);
        let note = format!(
            "The end of its output. The first 2001 characters are left out here. All of it is in {file}."
        );
        let shown = output[2_001..].trim_start_matches('\n');
        assert_eq!(
            codex.text,
            letter(line, "Exit code: 0", &format!("{note}\n{shown}"))
        );
        codex.hub.app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn a_briefing_waits_for_everything_the_client_has_and_not_for_ever() {
        let mut codex = Codex::start().await;
        codex.hub.session.thread = Some(uuid::Uuid::new_v4());
        codex.send("one").await;
        assert_eq!(codex.gets().await, ["one opens"]);
        codex.starts("t1").await;
        codex.send("two").await;
        assert_eq!(codex.gets().await, ["two joins"]);
        let next = json!({"model":"claude-opus-5-6"});
        assert!(codex.hub.switch(&next).await.is_ok());
        codex.send("three").await;
        // Codex can still say that it read the second message.
        codex.ends().await;
        assert!(codex.gets().await.is_empty() && codex.hub.due().is_none());
        codex.answers(true).await;
        let asked = codex.gets().await;
        assert_eq!(asked.len(), 1);
        assert!(
            asked[0].starts_with("The user has chosen Opus 5.6 to"),
            "{asked:?}"
        );
        assert!(codex.hub.due().is_some_and(|at| at > time::Instant::now()));

        // Nobody sees an approval now. The chat shows nothing of the briefing.
        let seq = codex.hub.seq;
        codex.starts("t2").await;
        codex.hub.hear(json!({"type":"approval","request":4})).await;
        let denied = codex.inbox.try_recv();
        assert!(matches!(
            denied,
            Ok(Action::Decide {
                request: 4,
                allow: false,
                ..
            })
        ));
        codex
            .hub
            .hear(json!({"type":"delta","id":"a","text":"Port 90"}))
            .await;
        assert!(codex.hub.open.is_empty() && codex.hub.seq == seq);

        // The user takes it back, and the message goes to the model before.
        let cancel = json!({"cancel":true});
        assert!(codex.hub.switch(&cancel).await.is_ok());
        assert_eq!(codex.hub.session.next, None);
        assert_eq!(codex.hub.hold(), None);
        assert_eq!(codex.hub.waiting.len(), 1);
        assert_eq!(codex.hub.session.model, "gpt-6.3-astra");
    }
}
