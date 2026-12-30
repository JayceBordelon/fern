//! Public details of one agent, joined to the live Heldout worker roster.
use super::*;

#[derive(Default)]
pub(super) struct Task {
    title: Option<String>,
    estimated_usd: Option<f64>,
    unpriced: bool,
}

impl Log {
    // The store has already removed duplicate events and priced each request.
    // A resume keeps the same task total. Never report a partial estimate.
    pub(super) fn observe_task(&mut self, msg: &Value) {
        let row = match msg.get("agent") {
            Some(agent) => agent,
            None if msg["event"]["kind"] == "usage" => &msg["event"],
            None => return,
        };
        let (Some(run), Some(id)) = (row["run_id"].as_str(), row["agent_id"].as_str()) else {
            return;
        };
        if id == "main" {
            return;
        }
        let task = self.tasks.entry((run.into(), id.into())).or_default();
        if let Some(title) = msg["agent"]["title"].as_str() {
            task.title = Some(title.into());
        }
        if msg["event"]["kind"] == "usage" && !task.unpriced {
            if let Some(usd) = msg["event"]["estimated_usd"].as_f64() {
                *task.estimated_usd.get_or_insert(0.0) += usd;
            } else {
                task.unpriced = true;
                task.estimated_usd = None;
            }
        }
    }

    pub(super) fn agent_row(&self, run: &str, mut worker: Value) -> Value {
        let (Some(id), Some(status)) = (worker["worker"].as_str(), worker["status"].as_str())
        else {
            return worker;
        };
        let key = (run.to_owned(), id.to_owned());
        let state = self.turns.get(&key).and_then(Turn::state);
        if status == "working" && state.is_some_and(|s| s["worker_state"]["state"] == "waiting") {
            worker["status"] = "waiting".into();
        }
        let task = self.tasks.get(&key);
        let step = self.milestones.get(&key).map(|m| &m["milestone"]);
        if let Some(title) = task.and_then(|t| t.title.as_ref()) {
            worker["title"] = json!(title);
        }
        worker["progress"] = json!(step.map(|m| json!({"done":m["done"],"total":m["total"]})));
        worker["stage"] = json!(step.map(|m| &m["label"]));
        worker["estimated_usd"] = json!(task.and_then(|t| t.estimated_usd));
        worker
    }
}
