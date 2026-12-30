//! Another model becomes the Orchestrator of the running session. The one before it finishes its turn
//! and writes a briefing, and a fresh client of the new model starts from that. The session changes
//! hands in one step on disk, once the new model works. Until then the one before it still leads, so a
//! restart or an error leaves exactly one of them.
use super::*;

/// How long the model may take for its briefing. After that, Heldout puts a record together itself.
const LIMIT: Duration = Duration::from_secs(5 * 60);
pub(super) const SLOW: &str = "It took longer than 5 minutes.";
pub(super) const BUSY: &str = "Another model is taking over. Cancel that first.";

pub(super) struct Switch {
    /// The session as it is once the new model leads.
    next: Session,
    stage: Stage,
}

enum Stage {
    /// The Orchestrator finishes its turn first.
    Waits,
    /// It writes the briefing. Nothing of that is a part of the chat.
    Writes {
        until: time::Instant,
        /// The client has the request, so what ends now is the answer to it.
        asked: bool,
        /// Each message of the model by its ID. The last one is the briefing.
        said: Vec<(String, String)>,
    },
    /// The new model has it and has not shown any work yet.
    Starts(Start),
}

struct Start {
    text: String,
    /// Why the text is a record of Heldout.
    why: Option<String>,
    opening: String,
    /// It has already failed once without any work.
    again: bool,
    /// What its client said so far, for the chat once it leads.
    heard: Vec<Value>,
}

fn name(session: &Session) -> String {
    crate::commands::model_name(&session.model)
}

/// Whether this event shows that the model works.
fn works(event: &Value) -> bool {
    match event["type"].as_str().unwrap_or_default() {
        "item" | "delta" | "plan" | "approval" | "questions" | "view_request"
        | "handoff_request" => true,
        "progress" => matches!(event["phase"].as_str(), Some("thinking" | "writing")),
        "usage" => event["input"].as_i64() > Some(0) || event["output"].as_i64() > Some(0),
        "done" => event["status"] == "completed",
        _ => false,
    }
}

/// Why each model of the catalog cannot start now, by its ID.
pub(super) async fn closed(app: &Daemon) -> Answer {
    let facts = app
        .facts()
        .await
        .map_err(|error| fault("invalid", lead::sentence(&error)))?;
    let mut closed = json!({});
    for model in lead::models() {
        let id = text(&model["id"]);
        if let Err(why) = facts.check(&id, None) {
            closed[&id] = why.trim_start_matches(&id).trim_start_matches(": ").into();
        }
    }
    Ok(json!({"closed":closed}))
}

/// Refuses a model that cannot start now. Asking the clients can take seconds, so this happens before
/// the session gets the request.
pub(super) async fn check(app: &Daemon, body: &Value) -> Result<(), Fault> {
    let Some(model) = body["model"].as_str() else {
        return Ok(());
    };
    signed_in().await?;
    let facts = app
        .facts()
        .await
        .map_err(|error| fault("invalid", lead::sentence(&error)))?;
    let known = facts.check(model, body["effort"].as_str());
    known.map(drop).map_err(|why| {
        let why = why.trim_start_matches(model).trim_start_matches(": ");
        let name = crate::commands::model_name(model);
        fault("invalid", format!("{name} cannot start now: {why}."))
    })
}

impl Hub {
    /// A model starts the change, `now` skips the step it is at, and `cancel` takes it back.
    pub(super) async fn switch(&mut self, body: &Value) -> Answer {
        if body["cancel"] == true {
            self.leave_switch(None).await;
            return Ok(json!({}));
        }
        if body["now"] == true {
            return self.hurry().await;
        }
        if self.switch.is_some() {
            return Err(fault("busy", BUSY));
        }
        let next = self.routed(body)?;
        if next.model == self.session.model {
            return Err(fault(
                "invalid",
                format!("{} already leads this chat.", name(&next)),
            ));
        }
        for message in &self.waiting {
            lead::check_input(&next.driver, "", &message.images).map_err(|reason| {
                fault(
                    "invalid",
                    format!("A follow-up does not fit {}. {reason}", name(&next)),
                )
            })?;
        }
        let next = Session {
            thread: None,
            ..next
        };
        let stored = self.app.store.session_record(&self.session.run).await;
        // Without any message there is nothing to tell the new model.
        if self.turn.is_none() && stored.map_err(unread)?.said.is_empty() {
            self.move_to(next).await?;
            return Ok(json!({}));
        }
        let marked = Session {
            next: Some(next.model.clone()),
            ..self.session.clone()
        };
        self.change(marked).await?;
        self.asleep = false;
        self.switch = Some(Switch {
            next,
            stage: Stage::Waits,
        });
        self.show_switch();
        Ok(json!({}))
    }

    /// Whether the client works for the change and not for the chat.
    pub(super) fn switching(&self) -> bool {
        let switch = self.switch.as_ref();
        switch.is_some_and(|switch| !matches!(switch.stage, Stage::Waits))
    }

    /// The client that gets the messages that wait now.
    pub(super) fn reader(&self) -> &str {
        let switch = self.switch.as_ref();
        switch.map_or(&self.session.driver, |switch| &switch.next.driver)
    }

    /// When the briefing has to be there.
    pub(super) fn due(&self) -> Option<time::Instant> {
        match self.switch.as_ref()?.stage {
            Stage::Writes { until, .. } => Some(until),
            _ => None,
        }
    }

    fn show_switch(&mut self) {
        let Some(switch) = &self.switch else {
            self.drop_present(&["switching"]);
            return self.tell(json!({"type":"switching","state":null}));
        };
        let state = match &switch.stage {
            Stage::Waits => "waits",
            Stage::Writes { .. } => "writes",
            Stage::Starts(_) => "starts",
        };
        let event = json!({"type":"switching","state":state,"from":self.session.model,"to":switch.next.model});
        self.set("switching", event);
    }

    /// Ends the turn, or goes on without the briefing.
    async fn hurry(&mut self) -> Answer {
        match self.switch.as_ref().map(|switch| &switch.stage) {
            Some(Stage::Waits) if self.turn.is_some() => self.halt(Action::Stop).await,
            Some(Stage::Writes { .. }) => self.unbriefed("You skipped the briefing.").await,
            Some(_) => {}
            None => return Err(fault("gone", "The change of the model has ended.")),
        }
        Ok(json!({}))
    }

    /// Asks for the briefing once nothing is on its way to the client any more.
    pub(super) async fn advance(&mut self) {
        let idle = self.turn.is_none() && self.flight.is_none() && !self.handing();
        let Some(switch) = self.switch.as_mut() else {
            return;
        };
        if !idle || !matches!(switch.stage, Stage::Waits) {
            return;
        }
        switch.stage = Stage::Writes {
            until: time::Instant::now() + LIMIT,
            asked: false,
            said: Vec::new(),
        };
        let request = briefing::request(&name(&switch.next));
        self.show_switch();
        if self.session.thread.is_none() {
            return self
                .unbriefed("Its client has no session to write from.")
                .await;
        }
        self.pass(request, Vec::new());
    }

    /// Takes what the client says while it works for the change. Returns what belongs to the chat.
    pub(super) async fn overhear(&mut self, event: Value) -> Vec<Value> {
        let kind = text(&event["type"]);
        // The result of a handoff, and what is known about the process.
        if !self.switching() || matches!(&*kind, "handoff" | "process") {
            return vec![event];
        }
        let failed = match &*kind {
            "error" | "closed" => true,
            "done" => event["status"] != "completed",
            _ => false,
        };
        let why = event["message"].as_str().unwrap_or("It gave no answer");
        let why = lead::sentence(&anyhow::anyhow!(why.to_owned()));
        let stage = self.switch.as_mut().map(|switch| &mut switch.stage);
        match stage {
            Some(Stage::Writes { asked, said, .. }) => match &*kind {
                // Codex can still say what it took into the last turn.
                "ready" | "session" | "tools" | "steered" => return vec![event],
                "sent" => {
                    *asked = true;
                    said.clear();
                }
                "delta" | "item" => write_down(said, &event),
                "approval" | "questions" => self.deny(&event),
                // Only output from before the request has ended.
                "done" if event["continuing"] == true && !*asked => {}
                "done" if !failed => {
                    let last = said.iter().rev().map(|(_, text)| briefing::clean(text));
                    match last.into_iter().find(|text| !text.is_empty()) {
                        Some(text) => self.start_next(text, None).await,
                        None => self.unbriefed("It wrote nothing.").await,
                    }
                }
                _ if failed => self.unbriefed(&why).await,
                _ => {}
            },
            Some(Stage::Starts(start)) => {
                if failed {
                    self.unstarted(why).await;
                    return Vec::new();
                }
                start.heard.push(event.clone());
                if kind == "ready" {
                    self.greet();
                } else if works(&event) {
                    return self.take_over().await;
                }
            }
            _ => {}
        }
        Vec::new()
    }

    /// Nobody sees a request of the model while it writes, so nobody could answer it.
    fn deny(&self, event: &Value) {
        let request = event["request"].as_u64().unwrap_or_default();
        let answers = HashMap::new();
        let action = match event["type"] == "questions" {
            true => Action::Respond { request, answers },
            false => Action::Decide {
                request,
                allow: false,
                choice: None,
                answers,
            },
        };
        if let Some(client) = &self.client {
            let _ = client.actions.try_send(action);
        }
    }

    /// The model before could not write a briefing, so the new one gets what is stored.
    pub(super) async fn unbriefed(&mut self, why: &str) {
        self.disconnect();
        let run = self.session.run.clone();
        let store = &self.app.store;
        let stored = async {
            let record = store.session_record(&run).await?;
            let tasks = store.tasks(Some(run.clone())).await?;
            anyhow::Ok((record, tasks, store.open_questions(&run).await?))
        };
        match stored.await {
            Ok((record, tasks, questions)) => {
                let text = briefing::record(&name(&self.session), &record, &tasks, &questions);
                self.start_next(text, Some(why.to_owned())).await;
            }
            Err(error) => self.leave_switch(Some(unread(error).message)).await,
        }
    }

    async fn start_next(&mut self, text: String, why: Option<String>) {
        let more = self.waiting.iter().any(|m| m.paused.is_none() && !m.sent);
        let before = name(&self.session);
        let opening = briefing::opening(&before, &text, why.is_none(), self.session.solo, more);
        let Some(switch) = &mut self.switch else {
            return;
        };
        switch.stage = Stage::Starts(Start {
            text,
            why,
            opening,
            again: false,
            heard: Vec::new(),
        });
        self.show_switch();
        self.launch();
    }

    /// Only one client runs at any time, so the one before ends here.
    fn launch(&mut self) {
        let Some(Switch {
            next,
            stage: Stage::Starts(start),
        }) = &self.switch
        else {
            return;
        };
        let first = Action::Send {
            text: start.opening.clone(),
            images: Vec::new(),
            model: next.model.clone(),
            effort: next.effort.clone(),
        };
        let next = next.clone();
        self.connect(&next, first);
    }

    /// The new client is there and gets the briefing.
    fn greet(&mut self) {
        if let Some(client) = &mut self.client {
            client.ready = true;
            if let Some(first) = client.first.take() {
                let _ = client.actions.try_send(first);
            }
        }
    }

    async fn unstarted(&mut self, why: String) {
        let Some(Switch {
            stage: Stage::Starts(start),
            ..
        }) = &mut self.switch
        else {
            return;
        };
        if std::mem::replace(&mut start.again, true) {
            return self.leave_switch(Some(why)).await;
        }
        start.heard.clear();
        self.launch();
    }

    /// The new model works, so it leads from here on. Returns what its client said until now.
    async fn take_over(&mut self) -> Vec<Value> {
        let Some(Switch {
            next,
            stage: Stage::Starts(start),
        }) = &self.switch
        else {
            return Vec::new();
        };
        let next = next.clone();
        // Codex names its session when it is ready, and the others with their first words.
        let ids = start
            .heard
            .iter()
            .map(|event| match event["type"].as_str() {
                Some("ready") => &event["thread"],
                Some("session") => &event["id"],
                _ => &Value::Null,
            });
        let thread = ids.filter_map(|id| id.as_str()?.parse().ok()).next_back();
        // What changed meanwhile, such as the draft and the process, stays.
        let session = Session {
            driver: next.driver,
            model: next.model,
            effort: next.effort,
            thread,
            next: None,
            ..self.session.clone()
        };
        let row = json!({"type":"switch","id":uuid::Uuid::new_v4(),"at_ms":now_ms(),"from":self.session.model,
            "to":session.model,"text":start.text,"why":start.why});
        let turn = json!({"type":"turn","id":uuid::Uuid::new_v4(),"at_ms":now_ms(),"text":"","images":0,
            "model":session.model,"effort":session.effort,"from":"switch"});
        self.unsaved.insert(self.seq + 1, row.clone());
        self.unsaved.insert(self.seq + 2, turn.clone());
        if let Err(fault) = self.change(session).await {
            self.unsaved.remove(&(self.seq + 1));
            self.unsaved.remove(&(self.seq + 2));
            self.leave_switch(Some(fault.message)).await;
            return Vec::new();
        }
        let Some(Switch {
            stage: Stage::Starts(start),
            ..
        }) = self.switch.take()
        else {
            return Vec::new();
        };
        self.seq += 1;
        self.tell(numbered(self.seq, &row));
        self.identify();
        self.tell_route();
        self.show_switch();
        self.begin(turn);
        if let Some(turn) = &mut self.turn {
            turn.again = Some((start.opening, Vec::new()));
        }
        self.mail = Some(time::Instant::now());
        start.heard
    }

    /// The model before goes on. With a reason, the change failed, and the user decides about what waits.
    pub(super) async fn leave_switch(&mut self, why: Option<String>) {
        let working = self.switching();
        let next = self.switch.take().map(|switch| switch.next);
        if working {
            self.disconnect();
            self.drop_present(&["progress"]);
            self.mail = Some(time::Instant::now());
        }
        if self.session.next.is_some() {
            let kept = Session {
                next: None,
                ..self.session.clone()
            };
            let _ = self.change(kept).await;
        }
        if let (Some(why), Some(next)) = (why, next) {
            self.pause(Pause::Failed).await;
            let text = format!(
                "{} could not take over: {why} {} still leads this chat.",
                name(&next),
                name(&self.session)
            );
            self.add(json!({"type":"note","text":text}));
            self.save().await;
        }
        self.show_switch();
    }

    /// The daemon ended in the middle of a change, which nobody continues.
    pub(super) async fn recall_switch(&mut self) {
        let Some(model) = self.session.next.take() else {
            return;
        };
        let text = format!(
            "The daemon restarted before {} took over. {} still leads this chat.",
            crate::commands::model_name(&model),
            name(&self.session)
        );
        self.add(json!({"type":"note","text":text}));
        let _ = self.change(self.session.clone()).await;
    }
}

/// Keeps what the model writes. A whole message replaces its parts.
fn write_down(said: &mut Vec<(String, String)>, event: &Value) {
    let whole = event["type"] == "item";
    let source = if whole { &event["item"] } else { event };
    if whole && source["role"] != "assistant" {
        return;
    }
    let (id, part) = (text(&source["id"]), text(&source["text"]));
    match said.iter_mut().find(|(known, _)| *known == id) {
        Some((_, text)) if whole => *text = part,
        Some((_, text)) => text.push_str(&part),
        None => said.push((id, part)),
    }
}
