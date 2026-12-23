// Only live, top-level calls can open the viewer. Never forward a provider row.
use super::{HashSet, Value, json};
use crate::view;

fn request(args: &Value, emit: &impl Fn(Value)) {
    if view::acknowledge(args).is_err() {
        return;
    }
    let mut request = args.clone();
    if let Some(end) = request.as_object_mut().unwrap().remove("end_line") {
        request["endLine"] = end;
    }
    emit(json!({"type":"view_request","request":request}));
}

// Codex already deduplicates completed items and checks the current thread and turn.
pub(super) fn completed(item: &Value, emit: &impl Fn(Value)) {
    if item["type"] == "mcpToolCall"
        && item["server"] == "fern"
        && item["tool"] == "show"
        && item["status"] == "completed"
        && item["error"].is_null()
        && item["result"]["isError"] != true
    {
        request(&item["arguments"], emit);
    }
}

#[derive(Default)]
pub(super) struct Calls(HashSet<String>);

impl Calls {
    pub(super) fn observe(
        &mut self,
        driver: &str,
        session: Option<&str>,
        row: &Value,
        emit: &impl Fn(Value),
    ) {
        if row["isReplay"] == true
            || !row["parent_tool_use_id"].is_null()
            || !row["agent_id"].is_null()
        {
            return;
        }
        match driver {
            "claude" if row["type"] == "assistant" => {
                for block in row["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"] == "tool_use"
                        && block["name"] == view::TOOL
                        && let Some(id) = block["id"].as_str()
                        && self.0.insert(id.to_owned())
                    {
                        request(&block["input"], emit);
                    }
                }
            }
            "agy" if row["event"] == "step_update" => {
                let step = &row["step_update"];
                let call = &step["tool_info"];
                if step["state"] == "DONE"
                    && step["step_type"] == "tool"
                    && step["subagent_info"].is_null()
                    && step["conversation_id"]
                        .as_str()
                        .is_none_or(|id| Some(id) == session)
                    && call["name"] == view::TOOL
                    && call["error"].is_null()
                    && let Some(id) = step["step_index"].as_u64()
                    && self.0.insert(id.to_string())
                {
                    match &call["parameters"] {
                        Value::String(text) => {
                            if let Ok(args) = serde_json::from_str(text) {
                                request(&args, emit);
                            }
                        }
                        args => request(args, emit),
                    }
                }
            }
            _ => {}
        }
    }
}
