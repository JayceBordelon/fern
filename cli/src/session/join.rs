//! Several waiting messages become one. A cheap model writes it from their texts alone. Nothing changes
//! before the user takes the result, and until it is delivered they can have the messages back.
use super::*;
use crate::once::Once;

/// How long the model may take. Until then the messages do not go out.
const LIMIT: Duration = Duration::from_secs(90);
/// The clients that can run without tools, each with a cheap and fast model. The one that the
/// Orchestrator uses goes first, so the messages reach no other company without need.
const MODELS: [(&str, &str); 2] = [("claude", "claude-haiku-5-5"), ("codex", "gpt-6-luna")];
const EFFORT: &str = "low";

pub(super) struct Join {
    number: u64,
    ids: Vec<String>,
    stage: Stage,
}

enum Stage {
    /// Ends with the task that runs the client.
    Writing(JoinHandle<()>),
    Ready {
        model: String,
        text: String,
    },
    /// The messages go on as they are. The reason stays until the user has seen it.
    Failed(String),
}

impl Drop for Join {
    fn drop(&mut self) {
        if let Stage::Writing(task) = &self.stage {
            task.abort();
        }
    }
}

impl Join {
    #[cfg(test)]
    pub(super) fn number(&self) -> u64 {
        self.number
    }

    pub(super) fn wire(&self) -> Value {
        let mut row = json!({"ids":self.ids});
        match &self.stage {
            Stage::Writing(_) => row["state"] = "writing".into(),
            Stage::Ready { model, text } => {
                row["state"] = "ready".into();
                row["model"] = model.as_str().into();
                row["text"] = text.as_str().into();
            }
            Stage::Failed(reason) => {
                row["state"] = "failed".into();
                row["reason"] = reason.as_str().into();
            }
        }
        row
    }
}

impl Hub {
    /// `ids` starts a join, `text` puts the result in the place of its messages, and `cancel` leaves
    /// them as they are.
    pub(super) async fn join(&mut self, body: &Value) -> Answer {
        if body["cancel"] == true {
            self.leave_join();
        } else if let Some(text) = body["text"].as_str() {
            self.unite(super::text(&body["id"]), text).await?;
        } else {
            let ids: Vec<String> = serde_json::from_value(body["ids"].clone()).unwrap_or_default();
            self.write_join(&ids)?;
        }
        Ok(json!({}))
    }

    pub(super) fn leave_join(&mut self) {
        self.join = None;
    }

    /// The reason of a failed one goes with its messages.
    pub(super) fn end_join(&mut self) {
        let waits = |id: &String| self.waiting.iter().any(|m| m.id == *id);
        if (self.join.as_ref()).is_some_and(|join| !join.ids.iter().any(waits)) {
            self.join = None;
        }
    }

    /// Whether this message waits for the end of a join.
    pub(super) fn joins(&self, id: &str) -> bool {
        self.join.as_ref().is_some_and(|join| {
            !matches!(join.stage, Stage::Failed(_)) && join.ids.iter().any(|known| known == id)
        })
    }

    fn write_join(&mut self, ids: &[String]) -> Result<(), Fault> {
        if self
            .join
            .as_ref()
            .is_some_and(|join| !matches!(join.stage, Stage::Failed(_)))
        {
            return Err(fault("busy", "Another join is not finished."));
        }
        let mut parts = Vec::new();
        for id in ids {
            let at = self.find(&json!({"id":id}))?;
            let message = &self.waiting[at];
            // The client may have it.
            if message.sent {
                return Err(fault("gone", "One of these follow-ups was already sent."));
            }
            if message.command.is_some() {
                return Err(fault(
                    "invalid",
                    "The result of a command cannot be joined.",
                ));
            }
            parts.push(at);
        }
        parts.sort_unstable();
        parts.dedup();
        if parts.len() < 2 {
            return Err(fault("invalid", "Choose at least two follow-ups."));
        }
        let parts: Vec<_> = parts.iter().map(|&at| &self.waiting[at]).collect();
        let images: Vec<_> = parts.iter().flat_map(|m| m.images.clone()).collect();
        // Better now than after the model has written.
        lead::check_input(&self.session.driver, "", &images)
            .map_err(|reason| fault("invalid", reason))?;
        let messages: Vec<_> = parts
            .iter()
            .map(|m| json!({"text":m.text,"images":m.images.len(),"corrects":m.corrects}))
            .collect();
        let input = json!({"messages":messages}).to_string();
        let ids: Vec<String> = parts.iter().map(|m| m.id.clone()).collect();
        for id in &ids {
            self.editing.remove(id);
        }

        let number = crate::request_number();
        let (app, events) = (self.app.clone(), self.events.clone());
        let (run, driver) = (self.session.run.clone(), self.session.driver.clone());
        let task = tokio::spawn(async move {
            let written = time::timeout(LIMIT, write(&app, &driver, &input)).await;
            let mut event = json!({"type":"joined","run":run,"join":number});
            match written {
                Ok(Ok((model, text))) => {
                    event["model"] = model.into();
                    event["text"] = text.into();
                }
                Ok(Err(reason)) => event["reason"] = reason.into(),
                Err(_) => {
                    let reason = format!("The model took longer than {} seconds.", LIMIT.as_secs());
                    event["reason"] = reason.into();
                }
            }
            let _ = events.send((HELDOUT, event));
        });
        self.join = Some(Join {
            number,
            ids,
            stage: Stage::Writing(task),
        });
        Ok(())
    }

    /// The model has answered, or could not.
    pub(super) fn wrote(&mut self, event: &Value) {
        let join = self.join.as_mut();
        let Some(join) = join.filter(|join| event["join"] == join.number) else {
            return;
        };
        join.stage = match event["text"].as_str() {
            Some(text) => Stage::Ready {
                model: super::text(&event["model"]),
                text: text.into(),
            },
            None => Stage::Failed(super::text(&event["reason"])),
        };
    }

    /// Puts one message where the first of the joined ones was, in one step on disk.
    async fn unite(&mut self, id: String, text: &str) -> Result<(), Fault> {
        // The answer to the same request was lost.
        if self.waiting.iter().any(|m| m.id == id) {
            return Ok(());
        }
        let gone = || fault("gone", "This join has ended.");
        let ids = match &self.join {
            Some(Join {
                ids,
                stage: Stage::Ready { .. },
                ..
            }) => ids.clone(),
            _ => return Err(gone()),
        };
        let parts = self.waiting.iter().filter(|m| ids.contains(&m.id));
        let parts: Vec<Waiting> = parts.cloned().collect();
        let first = parts.first().ok_or_else(gone)?;
        let images: Vec<_> = parts.iter().flat_map(|m| m.images.clone()).collect();
        // The saved notes that the user chose go along with the new text.
        let notes: String = parts
            .iter()
            .filter_map(|m| m.wire.as_ref()?.strip_prefix(&m.text))
            .collect();
        let wire = (!notes.is_empty()).then(|| format!("{text}{notes}"));
        self.check(&id, wire.as_deref().unwrap_or(text), &images)?;
        let message = Waiting {
            id,
            position: first.position,
            at_ms: now_ms(),
            text: text.into(),
            wire,
            images,
            sent: false,
            paused: parts
                .iter()
                .all(|m| m.paused.is_some())
                .then_some(first.paused)
                .flatten(),
            offered: parts.iter().any(|m| m.offered),
            command: None,
            corrects: None,
            parts,
            replies: Vec::new(),
            results: Vec::new(),
        };
        let change = Change {
            waits: vec![message.clone()],
            left: ids.clone(),
            ..Default::default()
        };
        self.write(change).await.map_err(unsaved)?;
        let at = self.waiting.iter().position(|m| ids.contains(&m.id));
        self.waiting.retain(|m| !ids.contains(&m.id));
        self.waiting.insert(at.unwrap_or_default(), message);
        self.join = None;
        Ok(())
    }

    /// Takes a join back while its message waits.
    pub(super) async fn split(&mut self, body: &Value) -> Answer {
        let at = self.find(body)?;
        let message = &self.waiting[at];
        if message.parts.is_empty() || message.sent {
            return Err(fault("gone", "This join can no longer be undone."));
        }
        let (id, paused) = (message.id.clone(), message.paused);
        let mut parts = message.parts.clone();
        for part in &mut parts {
            part.paused = paused;
        }
        let change = Change {
            waits: parts.clone(),
            left: vec![id.clone()],
            ..Default::default()
        };
        self.write(change).await.map_err(unsaved)?;
        self.editing.remove(&id);
        self.waiting.splice(at..=at, parts);
        // One that was not joined can stand between them.
        self.waiting.sort_by_key(|m| m.position);
        Ok(json!({}))
    }
}

/// The model that joined the messages and what it wrote, or why no model could.
async fn write(app: &Daemon, driver: &str, input: &str) -> Result<(String, String), String> {
    let facts = app.facts().await.map_err(|error| lead::sentence(&error))?;
    let mut models = MODELS;
    models.sort_by_key(|(client, _)| *client != driver);
    let mut refused = Vec::new();
    for (client, model) in models {
        if let Err(why) = facts.check(model, Some(EFFORT)) {
            let why = why.trim_start_matches(model).trim_start_matches(": ");
            let name = crate::commands::model_name(model);
            refused.push(format!("{name}: {why}."));
            continue;
        }
        let once = Once {
            client,
            model,
            effort: EFFORT,
            rules: include_str!("../../../prompts/join-messages.txt").trim_end(),
            text: input,
        };
        // Another model could fail for the same reason and would cost a second time.
        return Ok((model.to_owned(), once.answer().await?));
    }
    Err(format!(
        "No model that joins messages can start now. {}",
        refused.join(" ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_joining_model_runs_on_its_client() {
        for (client, model) in MODELS {
            assert!(crate::router::driver_model(client, model), "{model}");
        }
    }
}
