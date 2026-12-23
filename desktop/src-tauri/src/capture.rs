//! Reduce public desktop events to bounded metadata before they enter a queue.
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Default)]
struct Turn {
    session: Option<String>,
    id: Option<String>,
    parent: Option<String>,
    seen: HashSet<(String, String)>,
    calls: HashMap<String, String>,
    model: Option<String>,
    seq: i64,
    usage: Option<(i64, i64)>,
}

pub(crate) struct Capture {
    context: Value,
    active: Mutex<Turn>,
    tx: mpsc::Sender<Value>,
    told: AtomicBool,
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

impl Turn {
    fn observe(&mut self, context: &Value, row: &Value) -> Option<Value> {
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
            "model" => {
                self.model = public_id(&row["model"]);
                return None;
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
        let mut event = context.clone();
        event["source_seq"] = self.seq.into();
        event["ts_ms"] = fern::now_ms().into();
        if let Some(tool) = operation {
            event["tool"] = tool.into();
        }
        if let Some(status) = outcome {
            event["status"] = status.into();
        }
        if let Some(model) = &self.model {
            event["model"] = model.clone().into();
        }
        let id = Uuid::new_v4().to_string();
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

impl Capture {
    pub(crate) fn new(
        path: &Path,
        run: &str,
        driver: &str,
        model: &str,
        notify: impl Fn() + Send + 'static,
    ) -> Option<Self> {
        if crate::history::FIXTURE {
            return None;
        }
        let workspace = fern::local::workspace_id(path).ok()?;
        let context = json!({"op":"append","workspace_id":workspace,"profile_id":"local","source":"desktop",
            "run_id":run,"harness":driver,"model":model,"agent_id":"driver"});
        let (tx, mut rx) = mpsc::channel(128);
        tokio::spawn(async move {
            let mut failed = false;
            while let Some(data) = rx.recv().await {
                if fern::local::request("ledger", data).await.is_err() {
                    if !failed {
                        notify();
                    }
                    failed = true;
                } else {
                    failed = false;
                }
            }
        });
        Some(Self {
            context,
            tx,
            active: Mutex::new(Turn::default()),
            told: AtomicBool::new(false),
        })
    }
    /// False the first time an event is lost. Repeating it would hide other messages.
    pub(crate) fn record(&self, row: &Value) -> bool {
        let Ok(mut state) = self.active.lock() else {
            return false;
        };
        if let Some(event) = state.observe(&self.context, row) {
            return self.tx.try_send(event).is_ok() || self.told.swap(true, Ordering::Relaxed);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn usage_is_a_final_snapshot_not_a_sum_of_streamed_totals() {
        let mut t = Turn::default();
        t.observe(&json!({}), &json!({"type":"sent","turn":"t1"}));
        for count in [1, 4, 9] {
            assert!(
                t.observe(
                    &json!({}),
                    &json!({"type":"usage","input":10,"output":count})
                )
                .is_none()
            );
        }
        let done = t
            .observe(&json!({}), &json!({"type":"done","status":"completed"}))
            .unwrap();
        assert_eq!(done["tok_in"], 10);
        assert_eq!(done["tok_out"], 9);
        assert_eq!(done["source_seq"], 2);
        let ended = t.observe(&json!({}), &json!({"type":"closed"})).unwrap();
        assert!(ended.get("tok_in").is_none());
    }
    #[tokio::test]
    async fn a_full_queue_is_reported_once() {
        let (tx, _rx) = mpsc::channel(1);
        let capture = Capture {
            context: json!({}),
            tx,
            active: Mutex::default(),
            told: false.into(),
        };
        let sent = json!({"type":"sent","turn":"t"});
        let kept: Vec<_> = (0..4).map(|_| capture.record(&sent)).collect();
        assert_eq!(kept, [true, false, true, true]);
    }
    #[test]
    fn coalesces_chunks_without_private_fields() {
        let mut t = Turn::default();
        let user = t
            .observe(
                &json!({}),
                &json!({"type":"sent","turn":"t1","text":"CANARY"}),
            )
            .unwrap();
        let chunk = json!({"type":"delta","id":"answer","text":"CANARY"});
        let assistant = t.observe(&json!({}), &chunk).unwrap();
        assert_eq!(assistant["parent_id"], user["event_id"]);
        for _ in 0..5000 {
            assert!(t.observe(&json!({}), &chunk).is_none());
        }
        let item = json!({"type":"item","item":{"role":"activity","kind":"webSearch","id":"t2","arguments":"CANARY"}});
        let tool = t.observe(&json!({}), &item).unwrap();
        assert!(t.observe(&json!({}), &item).is_none());
        assert!(
            !json!([user, assistant, tool])
                .to_string()
                .contains("CANARY")
        );
    }
}
