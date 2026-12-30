// Only live, top-level calls can open the viewer. Never forward a provider row.
use super::{HashSet, Value, agy, json};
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
        && item["server"] == "heldout"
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
            "agy" if agy::main(session, row) => {
                if let Some(args) = agy::called(row, "show")
                    && let Some(id) = row["step_update"]["step_index"].as_u64()
                    && self.0.insert(id.to_string())
                {
                    request(&args, emit);
                }
            }
            _ => {}
        }
    }
}
