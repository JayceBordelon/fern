//! What the Event log keeps of the session: fixed names, IDs, counts and times, never a text.
use super::*;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Recorder {
    /// The workspace, the run and the client. Null until the client starts.
    context: Value,
    /// The last write failed, and the windows know.
    failing: bool,
    session: Option<String>,
    id: Option<String>,
    parent: Option<String>,
    seen: HashSet<(String, String)>,
    calls: HashMap<String, String>,
    seq: i64,
    usage: Option<(i64, i64)>,
}

fn public_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|v| {
            !v.is_empty()
                && v.len() <= 96
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
        })
        .map(str::to_owned)
}

impl Recorder {
    fn observe(&mut self, row: &Value) -> Option<Value> {
        let mut call = None;
        let mut operation = None;
        let mut outcome = None;
        let kind = match row["type"].as_str()? {
            "ready" => {
                self.session = public_id(&row["thread"]);
                "session.opened"
            }
            "session" => {
                self.session = public_id(&row["id"]);
                "session.bound"
            }
            "background" | "sent" => {
                self.id = public_id(&row["turn"]);
                self.seen.clear();
                self.usage = None;
                self.calls.clear();
                self.parent = None;
                if row["type"] == "background" {
                    return None;
                }
                "message.sent"
            }
            "included" => "message.included",
            "steered" if row["ok"] == true => "message.steered",
            "steered" => "message.rejected",
            "progress" if row["phase"] == "retrying" => "turn.retrying",
            "usage" => {
                let (input, output) = (row["input"].as_i64()?, row["output"].as_i64()?);
                if input >= 0 && output >= 0 && self.id.is_some() {
                    self.usage = Some((input, output));
                }
                return None;
            }
            "handoff" => {
                operation = Some("handoff");
                match row["state"].as_str()? {
                    "ask" => "handoff.requested",
                    "checking" => "handoff.approved",
                    "working" => "handoff.started",
                    "done" => {
                        outcome = Some(match row["status"].as_str()? {
                            "done" => "succeeded",
                            "failed" => "failed",
                            "not_run" => "skipped",
                            _ => "unknown",
                        });
                        "handoff.finished"
                    }
                    _ => return None,
                }
            }
            "approval" => "approval.requested",
            "resolved" => "approval.resolved",
            "decision" => {
                outcome = match row["choice"].as_str() {
                    Some("once") => Some("once"),
                    Some("deny") => Some("denied"),
                    Some("session") => Some("session"),
                    _ => None,
                };
                "approval.submitted"
            }
            "item" if row["item"]["role"] == "activity" => {
                let item = &row["item"];
                let id = item["id"].as_str()?;
                let status = match item["status"].as_str() {
                    Some("completed" | "succeeded" | "success" | "done") => "succeeded",
                    Some("cancelled" | "canceled" | "interrupted") => "cancelled",
                    Some("failed" | "declined" | "error") => "failed",
                    Some("unknown") => "unknown",
                    _ => "running",
                };
                if id.len() > 256
                    || self.seen.len() >= 4096
                    || !self.seen.insert((id.to_owned(), status.to_owned()))
                {
                    return None;
                }
                call = Some(id);
                operation = Some(match item["kind"].as_str() {
                    Some("webSearch") => "webSearch",
                    Some("commandExecution") => "commandExecution",
                    Some("fileChange") => "fileChange",
                    Some("mcpToolCall") => "mcpToolCall",
                    Some("collabAgentToolCall") => "collabAgentToolCall",
                    Some("imageView") => "imageView",
                    _ => "tool",
                });
                outcome = Some(status);
                if status == "running" {
                    "tool.started"
                } else {
                    "tool.finished"
                }
            }
            "delta" | "item" if row["type"] == "delta" || row["item"]["role"] == "assistant" => {
                let id = row["id"]
                    .as_str()
                    .or_else(|| row["item"]["id"].as_str())
                    .unwrap_or("reply");
                if id.len() > 256
                    || self.seen.len() >= 4096
                    || !self.seen.insert((id.to_owned(), "assistant".into()))
                {
                    return None;
                }
                "message.received"
            }
            "done" if row["status"] == "interrupted" => "turn.cancelled",
            "done" if row["status"] == "failed" => "turn.failed",
            "done" => "turn.completed",
            "closed" | "error" => "session.failed",
            _ => return None,
        };
        self.seq += 1;
        let mut event = self.context.clone();
        event["source_seq"] = self.seq.into();
        event["ts_ms"] = now_ms().into();
        if let Some(tool) = operation {
            event["tool"] = tool.into();
        }
        if let Some(status) = outcome {
            event["status"] = status.into();
        }
        let id = uuid::Uuid::new_v4().to_string();
        event["event_id"] = id.clone().into();
        event["kind"] = kind.into();
        if let Some(s) = &self.session {
            event["session_id"] = s.clone().into();
        }
        if let Some(t) = &self.id {
            event["turn_id"] = t.clone().into();
        }
        if let Some(p) = &self.parent {
            event["parent_id"] = p.clone().into();
        }
        if let Some(key) = call {
            if kind == "tool.started" {
                self.calls.insert(key.to_owned(), id.clone());
            } else if let Some(parent) = self.calls.remove(key) {
                event["parent_id"] = parent.into();
            }
        }
        if kind == "message.sent" {
            self.parent = Some(id);
        }
        if matches!(row["type"].as_str(), Some("done" | "closed" | "error")) {
            if let Some((input, output)) = self.usage.take() {
                event["tok_in"] = input.into();
                event["tok_out"] = output.into();
            }
            self.parent = None;
            self.id = None;
        }
        Some(event)
    }
}

impl Hub {
    /// The events that follow come from the client that starts now.
    pub(super) fn identify(&mut self) {
        let s = &self.session;
        let workspace = s.workspace.as_deref().map(crate::local::workspace_id);
        self.recorder.context = json!({"op":"append","workspace_id":workspace.and_then(Result::ok),
            "profile_id":"local","source":"desktop","run_id":s.run,"harness":s.driver,"agent_id":"driver"});
    }

    pub(super) async fn record(&mut self, row: &Value) {
        let Some(mut event) = self.recorder.observe(row) else {
            return;
        };
        event["model"] = self.session.model.clone().into();
        let written = self.app.store.ledger(event).await;
        let known = std::mem::replace(&mut self.recorder.failing, written.is_err());
        if let Err(error) = written
            && !known
        {
            eprintln!("heldout: could not write to the Event log: {error:#}");
            let message =
                "Heldout could not write to the Event log. Some events are missing there.";
            self.tell(json!({"type":"notice","message":message}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn usage_is_a_final_snapshot_not_a_sum_of_streamed_totals() {
        let mut t = Recorder::default();
        t.observe(&json!({"type":"sent","turn":"t1"}));
        for count in [1, 4, 9] {
            assert!(
                t.observe(&json!({"type":"usage","input":10,"output":count}))
                    .is_none()
            );
        }
        let done = t
            .observe(&json!({"type":"done","status":"completed"}))
            .unwrap();
        assert_eq!(done["tok_in"], 10);
        assert_eq!(done["tok_out"], 9);
        assert_eq!(done["source_seq"], 2);
        let ended = t.observe(&json!({"type":"closed"})).unwrap();
        assert!(ended.get("tok_in").is_none());
    }
    #[test]
    fn coalesces_chunks_without_private_fields() {
        let mut t = Recorder::default();
        let user = t
            .observe(&json!({"type":"sent","turn":"t1","text":"CANARY"}))
            .unwrap();
        let chunk = json!({"type":"delta","id":"answer","text":"CANARY"});
        let assistant = t.observe(&chunk).unwrap();
        assert_eq!(assistant["parent_id"], user["event_id"]);
        for _ in 0..5000 {
            assert!(t.observe(&chunk).is_none());
        }
        let item = json!({"type":"item","item":{"role":"activity","kind":"webSearch","id":"t2","arguments":"CANARY"}});
        let tool = t.observe(&item).unwrap();
        assert!(t.observe(&item).is_none());
        assert!(
            !json!([user, assistant, tool])
                .to_string()
                .contains("CANARY")
        );
    }
}
