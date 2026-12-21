//! Public task details for the driver, joined to the live Fern worker roster.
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

    pub(super) fn task_list(&self, run: &str, workers: Vec<Value>) -> Value {
        let mut tasks = Vec::new();
        for worker in workers.into_iter().filter(|w| w["run"] == run) {
            let (Some(id), Some(status)) = (worker["id"].as_str(), worker["status"].as_str())
            else {
                continue;
            };
            let key = (run.to_owned(), id.to_owned());
            let Some(task) = self.tasks.get(&key) else {
                continue;
            };
            let state = self.turns.get(&key).and_then(Turn::state);
            let status = if status == "working"
                && state.is_some_and(|s| s["worker_state"]["state"] == "waiting")
            {
                "waiting"
            } else {
                status
            };
            let step = self.milestones.get(&key).map(|m| &m["milestone"]);
            let progress = step.map(|m| json!({"done":m["done"],"total":m["total"]}));
            tasks.push(json!({
                "worker":id, "title":task.title, "model":worker["model"],
                "status":status, "on_stage":status == "working",
                "progress":progress, "stage":step.map(|m| &m["label"]),
                "estimated_usd":task.estimated_usd
            }));
        }
        json!({"tasks":tasks})
    }
}
