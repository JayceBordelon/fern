//! What a message of the user means for the questions that wait on them. The card of a question goes
//! once the Orchestrator has the reply, and a note below the message tells it to pass the answer on.
use super::*;

/// The number of the question that a message quotes, as the app writes it at the start.
fn quoted(text: &str) -> Option<i64> {
    let line = text.lines().next()?.strip_prefix("> ")?;
    let (_, seq) = line.strip_suffix(')')?.rsplit_once(" asks (#")?;
    seq.parse().ok()
}

impl Hub {
    /// What the client gets for a message. Remembers which questions its note names.
    pub(super) async fn address(&self, message: &mut Waiting) -> Result<String, Fault> {
        let mut wire = message.wire.as_ref().unwrap_or(&message.text).clone();
        message.replies.clear();
        message.results.clear();
        if self.bare(message) {
            return Ok(wire);
        }
        let results;
        (results, message.results) = self.results(wire.len()).await?;
        wire.insert_str(0, &results);
        let run = self.session.run.clone();
        let referred = self.app.store.referred(run, quoted(&message.text)).await;
        let referred = referred.map_err(unsaved)?;
        if referred.is_empty() {
            return Ok(wire);
        }
        let names = referred
            .iter()
            .map(|(agent, question)| format!("{agent} (#{})", question.re));
        let names = names.collect::<Vec<_>>().join(", ");
        message.replies = referred.iter().map(|(_, q)| q.asked).collect();
        let note = crate::prompts::fill(
            include_str!("../../../prompts/questions-replied.txt"),
            &[("FERN_QUESTIONS", &names)],
        );
        if !wire.is_empty() {
            wire += "\n\n";
        }
        wire += &format!("<fern source=\"questions\">\n{note}\n</fern>");
        Ok(wire)
    }

    /// Whether a message goes out exactly as it is.
    fn bare(&self, message: &Waiting) -> bool {
        // Claude Code runs a command such as /compact itself, and a note would change it.
        let command = message.text.split_whitespace().next().unwrap_or_default();
        let command = command.strip_prefix('/').is_some_and(|c| !c.contains('/'));
        // The result of a command of the user answers no question.
        message.command.is_some() || command && self.session.driver == "claude"
    }

    /// The notes that fit the first message of a chat, for the client, and a line that names them.
    pub(super) async fn opening(&self, message: &Waiting) -> Option<(String, String)> {
        if !self.empty || self.bare(message) {
            return None;
        }
        // Notes that the user picked are in the message and must not find more of themselves.
        let words = message.text.split(crate::memory::HEADING).next()?;
        let request = json!({"op":"recall","query":words,"stage":"chat"});
        let found = self.app.notes(&self.session.run, request).await;
        let found = found
            .inspect_err(|error| eprintln!("fern: could not read the notes: {error:#}"))
            .ok()?;
        let (text, notes) = crate::daemon::notes::given(&found["items"], &message.text)?;
        let line = format!(
            "Notes that went along with this message: {}",
            notes.join(", ")
        );
        Some((text, line))
    }

    /// The client has this message of the user.
    pub(super) async fn accepted(&mut self, message: Waiting) {
        if let Some(command) = message.command {
            return self.told(vec![command]).await;
        }
        if !message.results.is_empty() {
            self.told(message.results).await;
        }
        if !message.replies.is_empty() {
            let ended = self
                .app
                .end_referrals(&self.session.run, message.replies)
                .await;
            if let Err(error) = ended {
                eprintln!("fern: could not mark the user's questions as replied to: {error:#}");
            }
        }
        // It can hold a lasting correction.
        self.learn(message.text).await;
    }
}
