//! One turn of presentation metadata. Keep plan steps and sanitized tool progress public.
use super::{activity, permissions};
use serde_json::{Value, json};
use std::collections::HashSet;
use tokio::time::{Duration, Instant};

const QUIET: Duration = Duration::from_secs(60);

/// Notices when a client says nothing at all, so a stalled one does not look busy.
pub(super) struct Quiet {
    heard: Instant,
    pub(super) told: bool,
}

impl Quiet {
    pub(super) fn new() -> Self {
        Self {
            heard: Instant::now(),
            told: false,
        }
    }

    pub(super) fn due(&self) -> Instant {
        self.heard + QUIET
    }

    pub(super) fn tell(&mut self) -> Value {
        self.told = true;
        json!({"type":"quiet","seconds":QUIET.as_secs()})
    }

    /// Any row ends the silence, even one that Heldout does not show.
    pub(super) fn heard(&mut self) -> Option<Value> {
        self.heard = Instant::now();
        std::mem::take(&mut self.told).then(|| json!({"type":"quiet","seconds":0}))
    }
}

#[derive(Default)]
pub(super) struct Progress {
    phase: &'static str,
    session: Option<String>,
    usage: Option<(u64, u64)>,
    codex_total: Option<(u64, u64)>,
    agy_steps: HashSet<u64>,
}

impl Progress {
    pub(super) fn push(&mut self, driver: &str, raw: &Value) -> Vec<Value> {
        match driver {
            "codex" if raw["params"].is_object() => self.codex(raw),
            "claude" => self.claude(raw),
            "agy" => self.agy(raw),
            _ => None,
        }
        .into_iter()
        .collect()
    }

    fn phase(&mut self, phase: &'static str) -> Option<Value> {
        if self.phase == phase {
            return None;
        }
        self.phase = phase;
        Some(json!({"type":"progress","phase":phase}))
    }

    fn usage(&mut self, (input, output): (u64, u64)) -> Option<Value> {
        if self.usage == Some((input, output)) {
            return None;
        }
        self.usage = Some((input, output));
        Some(json!({"type":"usage","input":input,"output":output}))
    }

    fn add(&mut self, (input, output): (u64, u64)) -> Option<Value> {
        let (i, o) = self.usage.unwrap_or_default();
        self.usage((i.checked_add(input)?, o.checked_add(output)?))
    }

    fn codex(&mut self, row: &Value) -> Option<Value> {
        let p = &row["params"];
        match row["method"].as_str()? {
            "item/started" => self.phase(match p["item"]["type"].as_str()? {
                "reasoning" => "thinking",
                "agentMessage" => "writing",
                "plan" => "planning",
                "contextCompaction" => "compacting",
                _ => return None,
            }),
            "item/completed"
                if matches!(
                    (p["item"]["type"].as_str()?, self.phase),
                    ("reasoning", "thinking") | ("contextCompaction", "compacting")
                ) =>
            {
                self.phase("")
            }
            "item/mcpToolCall/progress" => {
                let id = p["itemId"]
                    .as_str()
                    .filter(|id| permissions::identifier(id))?;
                let detail = activity::line(&p["message"], 100)?;
                Some(json!({"type":"progress","id":id,"detail":detail}))
            }
            "item/reasoning/summaryPartAdded"
            | "item/reasoning/summaryTextDelta"
            | "item/reasoning/textDelta" => self.phase("thinking"),
            "item/agentMessage/delta" if !p["delta"].as_str()?.is_empty() => self.phase("writing"),
            "item/plan/delta" if !p["delta"].as_str()?.is_empty() => self.phase("planning"),
            "error" if p["willRetry"] == true => self.phase("retrying"),
            "turn/plan/updated" => {
                let mut steps = Vec::new();
                for entry in p["plan"].as_array()? {
                    let step = entry["step"].as_str()?;
                    let status = entry["status"].as_str()?;
                    if step.trim().is_empty()
                        || !matches!(status, "pending" | "inProgress" | "completed")
                    {
                        return None;
                    }
                    steps.push(json!({"step":step,"status":status}));
                }
                Some(json!({"type":"plan","steps":steps}))
            }
            "thread/tokenUsage/updated" => {
                let tokens = &p["tokenUsage"];
                let counts =
                    |v: &Value| Some((v["inputTokens"].as_u64()?, v["outputTokens"].as_u64()?));
                let last = counts(&tokens["last"])?;
                // Only add the latest response. The thread counters must advance
                // by exactly that amount, even for two equally sized responses.
                let total = counts(&tokens["total"])?;
                let before = (total.0.checked_sub(last.0)?, total.1.checked_sub(last.1)?);
                if self.codex_total.is_some_and(|prior| prior != before) {
                    return None;
                }
                self.codex_total = Some(total);
                self.add(last)
            }
            _ => None,
        }
    }

    fn claude(&mut self, row: &Value) -> Option<Value> {
        if !row["parent_tool_use_id"].is_null() || !row["agent_id"].is_null() {
            return None;
        }
        if self.other_session(&row["session_id"]) {
            return None;
        }
        let event = &row["event"];
        match row["type"].as_str()? {
            "system" if row["subtype"] == "init" => {
                self.session = Some(row["session_id"].as_str()?.into());
                None
            }
            "system" if row["subtype"] == "api_retry" => {
                self.phase = "retrying";
                Some(json!({"type":"progress","phase":"retrying","detail":retry(row)}))
            }
            "system" if row["subtype"] == "status" && row["status"] == "compacting" => {
                self.phase("compacting")
            }
            "system" if row["subtype"] == "status" && self.phase == "compacting" => self.phase(""),
            "stream_event" => match event["type"].as_str()? {
                "content_block_start" => match event["content_block"]["type"].as_str()? {
                    "thinking" | "redacted_thinking" => self.phase("thinking"),
                    "text" => self.phase("writing"),
                    _ => None,
                },
                "content_block_delta" => match event["delta"]["type"].as_str()? {
                    "thinking_delta" => self.phase("thinking"),
                    "text_delta" => self.phase("writing"),
                    _ => None,
                },
                // A finished response no longer thinks or writes, though its turn can go on
                // for a tool, a background task or a hook.
                "message_stop" => self.phase(""),
                _ => None,
            },
            // Assistant blocks can repeat a message's usage. The result covers the turn.
            "result" => self.usage(counts(&row["usage"])?),
            _ => None,
        }
    }

    fn agy(&mut self, row: &Value) -> Option<Value> {
        match row["event"].as_str()? {
            "init" => {
                self.session = Some(row["conversation_id"].as_str()?.into());
                return None;
            }
            "step_update" => {}
            _ => return None,
        }
        let step = &row["step_update"];
        let index = step["step_index"].as_u64()?;
        if self.other_session(&step["conversation_id"])
            || self.agy_steps.contains(&index)
            || !step["subagent_info"].is_null()
        {
            return None;
        }
        match (step["step_type"].as_str()?, step["state"].as_str()?) {
            ("agent_response", "ACTIVE") if !step["text_delta"].as_str()?.is_empty() => {
                self.phase("writing")
            }
            // Antigravity's terminal result includes previous turns.
            ("agent_response" | "checkpoint", "DONE") => {
                let usage = counts(&step["usage"])?;
                self.agy_steps.insert(index);
                self.add(usage)
            }
            _ => None,
        }
    }

    fn other_session(&self, id: &Value) -> bool {
        matches!((self.session.as_deref(), id.as_str()), (Some(a), Some(b)) if a != b)
    }
}

/// Why Claude tries again, in Heldout's words. The raw error can hold private text.
fn retry(row: &Value) -> String {
    let reason = match row["error"].as_str().unwrap_or_default() {
        "overloaded" => "Claude is overloaded.",
        "rate_limit" => "Claude reached its rate limit.",
        "authentication_failed" => "Claude could not sign in.",
        _ if row["error_status"].is_null() => "Claude could not reach its service.",
        _ => "Claude's service returned an error.",
    };
    match (row["attempt"].as_u64(), row["max_retries"].as_u64()) {
        (Some(attempt), Some(max)) => format!("{reason} Attempt {attempt} of {max}."),
        _ => reason.into(),
    }
}

fn counts(usage: &Value) -> Option<(u64, u64)> {
    Some((
        usage["input_tokens"].as_u64()?,
        usage["output_tokens"].as_u64()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phase(name: &str) -> Value {
        json!({"type":"progress","phase":name})
    }

    fn usage(input: u64, output: u64) -> Value {
        json!({"type":"usage","input":input,"output":output})
    }

    #[test]
    fn codex_reports_phase_changes_without_payloads() {
        let mut p = Progress::default();
        for (kind, name) in [
            ("reasoning", "thinking"),
            ("agentMessage", "writing"),
            ("plan", "planning"),
            ("contextCompaction", "compacting"),
        ] {
            let start = json!({"method":"item/started","params":{"item":{
                "type":kind,"summary":["private"],"content":["private"],"text":"private"}}});
            assert_eq!(p.push("codex", &start), [phase(name)]);
            assert!(p.push("codex", &start).is_empty());
        }
        // A turn goes on after Codex compacts, so the label must not outlive the item.
        let done =
            json!({"method":"item/completed","params":{"item":{"type":"contextCompaction"}}});
        assert_eq!(p.push("codex", &done), [phase("")]);
        for (method, name) in [
            ("item/reasoning/summaryPartAdded", "thinking"),
            ("item/reasoning/summaryTextDelta", "thinking"),
            ("item/reasoning/textDelta", "thinking"),
            ("item/plan/delta", "planning"),
            ("item/agentMessage/delta", "writing"),
        ] {
            let row = json!({"method":method,"params":{"delta":"private"}});
            assert_eq!(Progress::default().push("codex", &row), [phase(name)]);
        }
        let mut retry =
            json!({"method":"error","params":{"willRetry":true,"error":{"message":"private"}}});
        assert_eq!(p.push("codex", &retry), [phase("retrying")]);
        retry["params"]["willRetry"] = false.into();
        assert!(Progress::default().push("codex", &retry).is_empty());
    }

    #[test]
    fn codex_tool_progress_only_reports_a_redacted_line() {
        let row = json!({"method":"item/mcpToolCall/progress","params":{
            "itemId":"call","message":"Reading\n  API_KEY=PRIVATE","arguments":"PRIVATE"}});
        let events = Progress::default().push("codex", &row);
        assert_eq!(events[0]["id"], "call");
        assert!(
            events[0]["detail"]
                .as_str()
                .unwrap()
                .starts_with("Reading ")
        );
        assert!(!events[0].to_string().contains("PRIVATE"));
    }

    #[test]
    fn only_explicit_public_plan_fields_cross_the_bridge() {
        let mut p = Progress::default();
        let steps = json!([{"step":"Read","status":"completed"},{"step":"Edit","status":"inProgress"},
                           {"step":"Check","status":"pending"}]);
        let mut row =
            json!({"method":"turn/plan/updated","params":{"explanation":"private","plan":steps}});
        row["params"]["plan"][0]["arguments"] = json!({"command":"private"});
        assert_eq!(
            p.push("codex", &row),
            [json!({"type":"plan","steps":steps})]
        );
        row["params"]["plan"][1]["status"] = json!("private");
        assert!(p.push("codex", &row).is_empty());
        row["params"]["plan"][1] = json!({"step":{"text":"private"},"status":"completed"});
        assert!(p.push("codex", &row).is_empty());
    }

    #[test]
    fn codex_counts_distinct_responses_even_when_their_sizes_match() {
        let mut p = Progress::default();
        let row = |i, o| {
            json!({"method":"thread/tokenUsage/updated","params":{"tokenUsage":{
            "last":{"inputTokens":12,"outputTokens":4,"reasoningOutputTokens":3},
            "total":{"inputTokens":i,"outputTokens":o}}}})
        };
        assert_eq!(p.push("codex", &row(1012, 104)), [usage(12, 4)]);
        assert!(p.push("codex", &row(1012, 104)).is_empty());
        assert!(p.push("codex", &row(1024, 105)).is_empty());
        assert_eq!(p.push("codex", &row(1024, 108)), [usage(24, 8)]);
        assert!(p.push("codex", &row(1012, 104)).is_empty());
        assert_eq!(
            Progress::default().push("codex", &row(1036, 112)),
            [usage(12, 4)]
        );
    }

    #[test]
    fn claude_hidden_blocks_and_retries_only_change_the_phase() {
        let mut p = Progress::default();
        let stream = |event: Value| json!({"type":"stream_event","event":event});
        for kind in ["redacted_thinking", "thinking"] {
            let start = stream(
                json!({"type":"content_block_start","content_block":{"type":kind,"data":"private"}}),
            );
            assert_eq!(p.push("claude", &start), [phase("thinking")]);
            let delta = stream(
                json!({"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"private"}}),
            );
            assert!(p.push("claude", &delta).is_empty());
            let text = stream(
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"private"}}),
            );
            assert_eq!(p.push("claude", &text), [phase("writing")]);
        }
        let mut retry = json!({"type":"system","subtype":"api_retry","error":"private"});
        for (error, status, reason) in [
            (
                "private",
                Value::Null,
                "Claude could not reach its service.",
            ),
            ("private", 500.into(), "Claude's service returned an error."),
            ("rate_limit", 429.into(), "Claude reached its rate limit."),
            (
                "authentication_failed",
                401.into(),
                "Claude could not sign in.",
            ),
        ] {
            retry["error"] = error.into();
            retry["error_status"] = status;
            let mut event = phase("retrying");
            event["detail"] = reason.into();
            assert_eq!(p.push("claude", &retry), [event]);
        }
        let compact = json!({"type":"system","subtype":"status","status":"compacting"});
        assert_eq!(p.push("claude", &compact), [phase("compacting")]);
        assert!(p.push("claude", &compact).is_empty());
        let compacted =
            json!({"type":"system","subtype":"status","status":null,"compact_result":"success"});
        assert_eq!(p.push("claude", &compacted), [phase("")]);
        assert_eq!(p.push("claude", &compact), [phase("compacting")]);
        // Once a response stops, the turn may wait for minutes. It is not thinking then.
        let stop = stream(json!({"type":"message_stop"}));
        assert_eq!(p.push("claude", &stop), [phase("")]);
        assert!(p.push("claude", &stop).is_empty());
    }

    #[test]
    fn claude_uses_only_the_turn_result_once() {
        let mut p = Progress::default();
        let tokens = json!({"input_tokens":21,"output_tokens":7});
        p.push(
            "claude",
            &json!({"type":"system","subtype":"init","session_id":"main"}),
        );
        for row in [
            json!({"type":"result","session_id":"other","usage":tokens}),
            json!({"type":"assistant","message":{"id":"m","usage":tokens}}),
            json!({"type":"result","agent_id":"child","usage":tokens}),
            json!({"type":"result","parent_tool_use_id":"t","usage":tokens}),
            json!({"type":"result","usage":{"input_tokens":21}}),
            json!({"type":"result","usage":{"input_tokens":-1,"output_tokens":7}}),
        ] {
            assert!(p.push("claude", &row).is_empty());
        }
        let result = json!({"type":"result","usage":tokens,"modelUsage":{"m":{"inputTokens":900}}});
        assert_eq!(p.push("claude", &result), [usage(21, 7)]);
        assert!(p.push("claude", &result).is_empty());
    }

    #[test]
    fn agy_counts_completed_steps_once_and_skips_the_session_total() {
        let mut p = Progress::default();
        p.push("agy", &json!({"event":"init","conversation_id":"main"}));
        let mut row = json!({"event":"step_update","step_update":{"step_type":"agent_response",
            "state":"ACTIVE","step_index":4,"conversation_id":"child","text_delta":"private"}});
        assert!(p.push("agy", &row).is_empty());
        row["step_update"]["conversation_id"] = "main".into();
        assert_eq!(p.push("agy", &row), [phase("writing")]);
        assert!(p.push("agy", &row).is_empty());
        row["step_update"]["state"] = "DONE".into();
        row["step_update"]["usage"] =
            json!({"input_tokens":278,"output_tokens":4,"thinking_tokens":2});
        assert_eq!(p.push("agy", &row), [usage(278, 4)]);
        assert!(p.push("agy", &row).is_empty());
        let checkpoint = json!({"event":"step_update","step_update":{"step_type":"checkpoint",
            "state":"DONE","step_index":5,"usage":{"input_tokens":116,"output_tokens":7}}});
        assert_eq!(p.push("agy", &checkpoint), [usage(394, 11)]);
        let result = json!({"event":"result","result":{"num_turns":2,"usage":{"input_tokens":30778,"output_tokens":15}}});
        assert!(p.push("agy", &result).is_empty());
    }

    #[test]
    fn unrelated_rows_never_infer_progress_or_usage() {
        for row in [
            Value::Null,
            json!({"method":"turn/started","params":{"turn":{"id":"t"}}}),
            json!({"method":"item/agentMessage/delta","params":{"delta":""}}),
            json!({"method":"item/started","params":{"item":{"type":"commandExecution","command":"private"}}}),
            json!({"method":"thread/tokenUsage/updated","params":{"tokenUsage":{"total":{"inputTokens":20,"outputTokens":7}}}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"private"}}}),
            json!({"type":"user","message":{"content":"private"}}),
            json!({"event":"step_update","step_update":{"step_type":"tool","step_index":2,
                "state":"ACTIVE","tool_info":{"parameters":"private","output":"private"}}}),
            json!({"event":"error","error":"retrying"}),
        ] {
            for driver in ["codex", "claude", "agy", "unknown"] {
                assert!(Progress::default().push(driver, &row).is_empty());
            }
        }
    }
}
