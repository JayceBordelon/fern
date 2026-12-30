//! One Antigravity stream-json turn. Only agent_response steps carry chat text.
use super::activity;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Decoder {
    session: String,
    replies: BTreeMap<u64, Reply>,
    activities: BTreeMap<u64, Activity>,
    finished: bool,
}

#[derive(Default)]
struct Reply {
    text: String,
    done: bool,
}

// Every update sends the whole row, so a sparse or repeated step is harmless.
struct Activity {
    name: String,
    agents: usize,
    item: Value,
}

/// The Heldout tool and the arguments in a call. Eager tools take direct parameters. The lazy wrapper
/// nests them under Arguments.
fn heldout<'a>(name: &str, input: &'a Value) -> Option<(String, &'a Value)> {
    if name == "call_mcp_tool" && input["ServerName"] == "heldout" {
        return Some((input["ToolName"].as_str()?.into(), &input["Arguments"]));
    }
    Some((name.strip_prefix("mcp_heldout_")?.into(), input))
}

/// The arguments of a finished call of this Heldout tool.
pub(crate) fn called(row: &Value, tool: &str) -> Option<Value> {
    let step = &row["step_update"];
    let call = &step["tool_info"];
    let made = step["state"] == "DONE"
        && step["step_type"] == "tool"
        && step["subagent_info"].is_null()
        && call["error"].is_null();
    // Parameters can be an object or JSON text.
    let input = match &call["parameters"] {
        Value::String(text) => serde_json::from_str(text).ok()?,
        value => value.clone(),
    };
    let (name, args) = heldout(call["name"].as_str()?, &input)?;
    (made && name == tool).then(|| args.clone())
}

/// Whether a row is about the chat itself, not about a conversation of a subagent.
pub(super) fn main(session: Option<&str>, row: &Value) -> bool {
    let id = row["step_update"]["conversation_id"].as_str();
    id.is_none_or(|id| Some(id) == session)
}

impl Decoder {
    pub(super) fn push(&mut self, row: &Value) -> Vec<Value> {
        let mut events = Vec::new();
        if self.finished {
            return events;
        }
        match row["event"].as_str() {
            Some("init") => self.session(row, &mut events),
            Some("step_update") => self.step(&row["step_update"], &mut events),
            Some("result") => {
                let result = &row["result"];
                self.session(result, &mut events);
                let response = result["response"].as_str().unwrap_or_default();
                let error = if result["status"] != "SUCCESS" || message(&result["error"]).is_some()
                {
                    Some(failure(result))
                } else {
                    self.complete(response, &mut events);
                    let empty = response.trim().is_empty()
                        && self.replies.values().all(|r| r.text.trim().is_empty());
                    empty.then_some("Antigravity returned no response.")
                };
                self.finish(error, &mut events);
            }
            Some("error") => self.finish(Some(failure(row)), &mut events),
            _ => {}
        }
        events
    }

    fn session(&mut self, data: &Value, events: &mut Vec<Value>) {
        if let Some(id) = data["conversation_id"].as_str()
            && !id.trim().is_empty()
            && id != self.session
        {
            id.clone_into(&mut self.session);
            events.push(json!({"type":"session","id":id}));
        }
    }

    fn step(&mut self, step: &Value, events: &mut Vec<Value>) {
        if let Some(id) = step["conversation_id"].as_str()
            && !self.session.is_empty()
            && id != self.session
        {
            return;
        }
        let Some(index) = step["step_index"].as_u64() else {
            return;
        };
        let status = match step["state"].as_str() {
            Some("ACTIVE") => "inProgress",
            Some("DONE") => "completed",
            Some("ERROR") if step["step_type"] == "tool" => "failed",
            _ => return,
        };
        if step["step_type"] == "tool"
            || step["step_type"] == "subagent"
            || step["subagent_info"].is_object()
        {
            self.activity(index, step, status, events);
            return;
        }
        if step["step_type"] != "agent_response" {
            return;
        }
        let reply = self.replies.entry(index).or_default();
        if reply.done {
            return;
        }
        reply.done = status == "completed";
        let mut text = step["text_delta"].as_str().unwrap_or_default();
        // DONE can carry a final fragment (even just a newline) or replay the step.
        // ACTIVE fragments can legitimately repeat.
        if reply.done {
            text = text.strip_prefix(&reply.text).unwrap_or(text);
        }
        if !text.is_empty() {
            reply.text.push_str(text);
            events.push(delta(index, text));
        }
    }

    fn activity(&mut self, index: u64, step: &Value, status: &str, events: &mut Vec<Value>) {
        let tool = &step["tool_info"];
        let agents = &step["subagent_info"];
        let row = self.activities.entry(index).or_insert_with(|| Activity {
            name: String::new(),
            agents: 0,
            item: json!({"id":format!("activity-{index}"),"role":"activity"}),
        });
        if !matches!(row.item["status"].as_str(), None | Some("inProgress")) {
            return;
        }
        let name = [step["tool_name"].as_str(), tool["name"].as_str()]
            .into_iter()
            .flatten()
            .find(|s| {
                (1..=96).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            });
        // Parameters can be an object or JSON text.
        let parsed: Option<Value> = tool["parameters"]
            .as_str()
            .and_then(|text| serde_json::from_str(text).ok());
        let mut input = parsed.as_ref().unwrap_or(&tool["parameters"]);
        row.agents = agents["subagents"].as_array().map_or(row.agents, Vec::len);
        row.name = match name {
            Some("call_mcp_tool") if input.is_null() && row.name.starts_with(activity::HELDOUT) => {
                row.name.clone()
            }
            Some(name) => name.into(),
            None if !row.name.is_empty() => row.name.clone(),
            None if row.agents > 0 => "Tasks".into(),
            None if step["step_type"] == "tool" => "Tool".into(),
            None => "Subagent".into(),
        };
        if let Some((method, args)) = heldout(&row.name, input)
            && method == "worker_send"
        {
            row.name = format!("{}{method}", activity::HELDOUT);
            input = args;
        }
        let mut next = row.item.clone();
        next["text"] = match row.agents as u64 {
            0 => row.name.clone().into(),
            n => format!("{} · {}", row.name, activity::count(n, "subagent")).into(),
        };
        activity::merge(&mut next, activity::arguments(&row.name, input));
        let workers = activity::workers(&agents["subagents"]);
        activity::merge(&mut next, json!({"worker":workers}));
        activity::merge(&mut next, activity::sources(&tool["output"]));
        if row.name.starts_with(activity::HELDOUT) {
            activity::merge(&mut next, activity::heldout_reply(&tool["output"]));
        }
        next["status"] = status.into();
        for error in [&tool["error"], &agents["error"]] {
            if !error.is_null() {
                let kind = error["type"].as_str().unwrap_or_default();
                let text = format!("{kind} {}", message(error).unwrap_or_default());
                activity::merge(&mut next, activity::failure(&text));
            }
        }
        if row.item != next {
            row.item = next;
            events.push(json!({"type":"item","item":row.item}));
        }
    }

    fn complete(&self, response: &str, events: &mut Vec<Value>) {
        if response.trim().is_empty() {
            return;
        }
        // The result can repeat the entire turn or just its last reply.
        let mut replies = self.replies.iter().filter(|(_, r)| !r.text.is_empty());
        let mut tail = response;
        let mut id = "result".to_owned();
        if let Some((&index, last)) = replies.next_back() {
            let joined =
                replies.try_fold(response, |rest, (_, reply)| after_reply(rest, &reply.text));
            if let Some(rest) = joined
                .and_then(|s| after_reply(s, &last.text))
                .or_else(|| response.strip_prefix(&last.text))
            {
                if !rest.is_empty() {
                    events.push(delta(index, rest));
                }
                return;
            }
            tail = joined.unwrap_or(response);
            if tail.is_empty() || last.text.trim_end() == tail {
                return;
            }
            // Replace a partial or replayed reply in place. Keep distinct completed
            // messages, such as commentary before a tool call.
            if !last.done
                || last.text.starts_with(tail)
                || last.text.ends_with(tail)
                || tail.ends_with(&last.text)
            {
                id = format!("reply-{index}");
            }
        }
        events.push(json!({"type":"item","item":{"id":id,"role":"assistant","text":tail}}));
    }

    fn finish(&mut self, error: Option<&str>, events: &mut Vec<Value>) {
        self.finished = true;
        let status = if error.is_some() {
            "failed"
        } else {
            "completed"
        };
        let left = match error {
            Some(text) if text.contains("canceled") || text.contains("interrupted") => {
                "interrupted"
            }
            _ => status,
        };
        for row in self.activities.values_mut() {
            if row.item["status"] == "inProgress" {
                row.item["status"] = left.into();
                events.push(json!({"type":"item","item":row.item}));
            }
        }
        events.push(json!({"type":"done","status":status,"message":error}));
    }
}

// Some results put blank lines between steps. Keep the original step whitespace.
fn after_reply<'a>(response: &'a str, text: &str) -> Option<&'a str> {
    let breaks = ['\r', '\n'];
    response.strip_prefix(text).or_else(|| {
        response
            .trim_start_matches(breaks)
            .strip_prefix(text.trim_start_matches(breaks))
    })
}

fn delta(index: u64, text: &str) -> Value {
    json!({"type":"delta","id":format!("reply-{index}"),"text":text})
}

fn message(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value["message"].as_str())
        .filter(|s| !s.trim().is_empty())
}

// Provider diagnostics can echo tool inputs. Only send known reasons to the webview.
fn failure(row: &Value) -> &'static str {
    let reason = message(&row["error"])
        .or_else(|| message(&row["message"]))
        .unwrap_or_default()
        .to_ascii_lowercase();
    match row["status"].as_str() {
        Some("CANCELED") => "Antigravity canceled the turn.",
        Some("INTERRUPTED") => "Antigravity was interrupted.",
        Some("WAITING") => "Antigravity needs input to continue.",
        _ if reason.contains("authentication required") => crate::harness::signed_out("agy"),
        _ if reason.contains("quota") || reason.contains("rate limit") => {
            "Antigravity reached its usage limit."
        }
        _ if reason.contains("invalid model selection") => {
            "Antigravity could not select that model."
        }
        _ if reason.contains("unavailable with --input-format") => {
            "That command is unavailable in Antigravity chat."
        }
        _ => "Antigravity could not complete the turn.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(index: u64, state: &str, text: &str) -> Value {
        json!({"event":"step_update","step_update":{"step_type":"agent_response",
            "step_index":index,"state":state,"text_delta":text}})
    }

    fn result(text: &str) -> Value {
        json!({"event":"result","result":{"status":"SUCCESS","response":text,"conversation_id":"c"}})
    }

    fn done() -> Value {
        json!({"type":"done","status":"completed","message":null})
    }

    #[test]
    fn one_init_and_two_turns() {
        let mut first = Decoder::default();
        let session = json!({"type":"session","id":"c"});
        let init = json!({"event":"init","conversation_id":"c","init":{"tools":["run_command"]}});
        assert_eq!(first.push(&init), std::slice::from_ref(&session));
        assert!(first.push(&init).is_empty());
        assert_eq!(
            first.push(&reply(2, "ACTIVE", "apple")),
            [delta(2, "apple")]
        );
        assert_eq!(first.push(&reply(2, "DONE", "\n")), [delta(2, "\n")]);
        assert_eq!(first.push(&result("apple\n")), [done()]);
        assert!(first.push(&result("apple\n")).is_empty());

        let mut next = Decoder::default();
        assert_eq!(
            next.push(&reply(4, "DONE", "apple\n")),
            [delta(4, "apple\n")]
        );
        assert_eq!(next.push(&result("apple\n")), [session, done()]);
    }

    fn start() -> Decoder {
        let mut decoder = Decoder::default();
        decoder.push(&json!({"event":"init","conversation_id":"c"}));
        decoder
    }

    #[test]
    fn repeated_tokens_and_replayed_done() {
        let mut d = start();
        for _ in 0..2 {
            assert_eq!(d.push(&reply(1, "ACTIVE", "ha")), [delta(1, "ha")]);
        }
        let end = reply(1, "DONE", "haha!");
        assert_eq!(d.push(&end), [delta(1, "!")]);
        assert!(d.push(&end).is_empty());
        assert!(d.push(&reply(1, "ACTIVE", "late")).is_empty());
        assert_eq!(d.push(&result("haha!\n")), [delta(1, "\n"), done()]);
    }

    #[test]
    fn final_response_resolves_an_ambiguous_repeated_fragment() {
        for answer in ["hello", "hellolo"] {
            let mut d = start();
            d.push(&reply(1, "ACTIVE", "hel"));
            d.push(&reply(1, "ACTIVE", "lo"));
            d.push(&reply(1, "DONE", "lo"));
            let events = d.push(&result(answer));
            if answer == "hello" {
                assert_eq!(
                    events[0],
                    json!({"type":"item","item":{
                    "id":"reply-1","role":"assistant","text":"hello"}})
                );
            } else {
                assert_eq!(events, [done()]);
            }
        }
    }

    #[test]
    fn any_fragment_boundary_preserves_the_answer() {
        // Apply events the same way as the transcript. A final fragment can
        // coincidentally start with the whole prefix, e.g. "a" then "apple".
        for text in ["aapple", "🧭🧭🧭\n", "hehello", "  x\n  x\n", "abcabcabc"] {
            for (offset, _) in text.char_indices() {
                let (first, last) = text.split_at(offset);
                let mut d = start();
                let mut body = String::new();
                for row in [
                    reply(1, "ACTIVE", first),
                    reply(1, "DONE", last),
                    result(text),
                ] {
                    for event in d.push(&row) {
                        match event["type"].as_str().unwrap() {
                            "delta" => {
                                assert_eq!(event["id"], "reply-1");
                                body.push_str(event["text"].as_str().unwrap());
                            }
                            "item" => {
                                assert_eq!(event["item"]["id"], "reply-1");
                                body = event["item"]["text"].as_str().unwrap().into();
                            }
                            "done" => assert_eq!(event, done()),
                            _ => panic!("{event}"),
                        }
                    }
                }
                assert_eq!(body, text, "offset {offset}");
            }
        }
    }

    #[test]
    fn interleaved_replies_and_final_echoes() {
        for answer in [
            "answer",
            "checkanswer",
            "check\n\nanswer",
            "check\n\nanswer!",
        ] {
            let mut d = start();
            assert_eq!(d.push(&reply(1, "ACTIVE", "ch")), [delta(1, "ch")]);
            assert_eq!(d.push(&reply(3, "ACTIVE", "an")), [delta(3, "an")]);
            assert_eq!(d.push(&reply(3, "DONE", "swer")), [delta(3, "swer")]);
            assert_eq!(d.push(&reply(1, "DONE", "eck")), [delta(1, "eck")]);
            let mut expected = vec![];
            if answer.ends_with('!') {
                expected.push(delta(3, "!"));
            }
            expected.push(done());
            assert_eq!(d.push(&result(answer)), expected, "{answer:?}");
        }
        let mut d = start();
        d.push(&reply(1, "DONE", "check"));
        d.push(&reply(2, "DONE", "\nanswer"));
        assert_eq!(d.push(&result("check\n\nanswer")), [done()]);
    }

    #[test]
    fn final_only_and_partial_replies() {
        let answer =
            json!({"type":"item","item":{"id":"result","role":"assistant","text":"Answer"}});
        let mut d = start();
        assert_eq!(d.push(&result("Answer")), [answer.clone(), done()]);
        let mut d = start();
        d.push(&reply(1, "DONE", "Checking"));
        assert_eq!(d.push(&result("Answer")), [answer, done()]);
        let mut d = start();
        d.push(&reply(1, "ACTIVE", "draft"));
        assert_eq!(
            d.push(&result("Answer")),
            [
                json!({"type":"item","item":{"id":"reply-1","role":"assistant","text":"Answer"}}),
                done()
            ]
        );
    }

    #[test]
    fn empty_success_requires_visible_text() {
        for response in [
            Value::Null,
            json!(""),
            json!("  \n"),
            json!({"thought":"private"}),
        ] {
            let mut d = start();
            let mut row = result("");
            row["result"]["response"] = response;
            let events = d.push(&row);
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["status"], "failed");
            assert!(events[0]["message"].is_string());
            let mut d = start();
            d.push(&reply(2, "DONE", "ok"));
            assert_eq!(d.push(&row), [done()]);
        }
    }

    #[test]
    fn tools_show_cleaned_arguments_without_their_output_or_raw_errors() {
        let mut d = start();
        let mut tool = json!({"event":"step_update","step_update":{
            "step_index":5,"step_type":"tool","state":"ACTIVE","text_delta":"private",
            "tool_info":{"name":"run_command","output":"private","parameters":{
                "CommandLine":"API_KEY=private make","Cwd":"/work","toolSummary":"private"}}
        }});
        let mut item = json!({"type":"item","item":{"id":"activity-5","role":"activity",
            "text":"run_command","status":"inProgress","target":"API_KEY=[hidden] make",
            "args":[["Command line","API_KEY=[hidden] make"],["Directory","/work"]]}});
        assert_eq!(d.push(&tool), std::slice::from_ref(&item));
        assert!(d.push(&tool).is_empty());
        tool["step_update"]["state"] = "DONE".into();
        tool["step_update"]["tool_info"]["error"] = json!({"type":"denied","message":"private"});
        item["item"]["status"] = "declined".into();
        item["item"]["error"] = "Permission declined".into();
        assert_eq!(d.push(&tool), [item]);
        assert!(d.push(&tool).is_empty());
        d.push(&reply(6, "DONE", "ok"));
        assert_eq!(d.push(&result("ok")), [done()]);
    }

    #[test]
    fn late_steps_and_cancellation_keep_each_call_and_its_arguments() {
        let mut d = start();
        let step = |index: u64, state: &str, parameters: Value| {
            json!({"event":"step_update","step_update":{"step_type":"tool","step_index":index,
                "state":state,"tool_name":"view_file","tool_info":{"parameters":parameters}}})
        };
        // Parameters can also arrive as JSON text.
        let text = json!(r#"{"AbsolutePath":"/work/a.rs"}"#);
        let first = d.push(&step(1, "ACTIVE", text));
        assert_eq!(first[0]["item"]["target"], "/work/a.rs");
        d.push(&step(2, "ACTIVE", json!({"AbsolutePath":"/work/b.rs"})));
        let settled = d.push(&step(2, "DONE", Value::Null));
        assert_eq!(settled[0]["item"]["target"], "/work/b.rs");
        assert_eq!(settled[0]["item"]["status"], "completed");
        assert!(d.push(&step(2, "ACTIVE", Value::Null)).is_empty());
        let events = d.push(&json!({"event":"result","result":{"status":"CANCELED"}}));
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["item"]["target"], "/work/a.rs");
        assert_eq!(events[0]["item"]["status"], "interrupted");
        assert_eq!(events[1]["status"], "failed");
    }

    #[test]
    fn eager_heldout_calls_identify_the_worker_and_use_direct_parameters() {
        let step = |name: &str, input: Value| {
            json!({"event":"step_update","step_update":{"step_type":"tool","step_index":2,
            "state":"DONE","tool_name":name,"tool_info":{"name":name,"parameters":input,
            "output":r#"{"worker":"w1","status":"working"}"#}}})
        };
        let send = start().push(&step(
            "mcp_heldout_worker_send",
            json!({"worker":"w1","message":"Go"}),
        ));
        assert_eq!(send[0]["item"]["text"], "mcp__heldout__worker_send");
        assert_eq!(send[0]["item"]["target"], "Go");
        assert_eq!(send[0]["item"]["worker"], "w1");
        let other = start().push(&step("mcp_other_worker_send", json!({})));
        assert!(other[0]["item"].get("worker").is_none());
    }

    #[test]
    fn a_successful_turn_keeps_a_rejected_task_failed() {
        let mut d = start();
        let mut row = json!({"event":"step_update","step_update":{
            "step_index":2,"step_type":"tool","state":"ACTIVE","tool_name":"mcp_heldout_task_queue",
            "tool_info":{"parameters":{"tasks":[{"title":"Pine"}]}}
        }});
        d.push(&row);
        row["step_update"]["state"] = "ERROR".into();
        row["step_update"]["tool_info"]["error"] = json!({"type":"TOOL_ERROR","message":"Nothing was queued. \"PRIVATE\": name its model."});
        let failed = d.push(&row);
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0]["item"]["status"], "failed");
        assert_eq!(failed[0]["item"]["error"], "Model refused");
        assert!(!failed[0].to_string().contains("PRIVATE"));
        d.push(&reply(3, "DONE", "ok"));
        assert_eq!(d.push(&result("ok")), [done()]);
    }

    #[test]
    fn heldout_calls_keep_their_names_and_worker_across_sparse_updates() {
        let step = |server: &str, tool: &str, args: Value| {
            json!({"event":"step_update","step_update":{"step_type":"tool","step_index":1,
            "state":"ACTIVE","tool_name":"call_mcp_tool","tool_info":{"parameters":{
                "ServerName":server,"ToolName":tool,"Arguments":args
            }}}})
        };
        let mut d = start();
        let send = json!({"worker":"w1","message":"Hello"});
        let opened = d.push(&step("heldout", "worker_send", send));
        assert_eq!(opened[0]["item"]["text"], "mcp__heldout__worker_send");
        assert_eq!(opened[0]["item"]["target"], "Hello");
        let done = d.push(&json!({"event":"step_update","step_update":{
            "step_type":"tool","step_index":1,"state":"DONE","tool_name":"call_mcp_tool",
            "tool_info":{"output":r#"{"worker":"w1","status":"working","extra":"PRIVATE"}"#}
        }}));
        assert_eq!(done[0]["item"]["text"], opened[0]["item"]["text"]);
        assert_eq!(done[0]["item"]["worker"], "w1");
        assert!(!done[0].to_string().contains("PRIVATE"));
        let other = start().push(&step("other", "worker_send", json!({"title":"PRIVATE"})));
        assert_eq!(other[0]["item"]["text"], "call_mcp_tool");
        assert!(!other[0].to_string().contains("PRIVATE"));
    }

    #[test]
    fn tasks_name_their_subagents_without_exposing_conversations() {
        let mut d = start();
        let mut tasks = json!({"event":"step_update","step_update":{
            "step_index":0,"step_type":"tool","state":"ACTIVE","tool_name":"tasks",
            "subagent_info":{"subagents":[{"role":"Researcher","conversation_id":"child"},
                {"type_name":"coder","log_uri":"private","workspace_uris":["private"]}]}
        }});
        let item = |status: &str| {
            json!({"type":"item","item":{"id":"activity-0","role":"activity",
            "text":"tasks · 2 subagents","worker":"Researcher, coder","status":status}})
        };
        assert_eq!(d.push(&tasks), [item("inProgress")]);
        let mut child = reply(1, "DONE", "private");
        child["step_update"]["conversation_id"] = "child".into();
        assert!(d.push(&child).is_empty());
        tasks["step_update"] = json!({"step_type":"tool","step_index":0,"state":"DONE"});
        assert_eq!(d.push(&tasks), [item("completed")]);
        assert!(d.push(&tasks).is_empty());
    }

    #[test]
    fn subagent_step_without_tool_details() {
        let mut d = start();
        let step = json!({"event":"step_update","step_update":{"step_type":"subagent",
            "step_index":7,"state":"DONE","text_delta":"private",
            "subagent_info":{"subagents":[{"role":"Reviewer"}]}}});
        assert_eq!(
            d.push(&step),
            [
                json!({"type":"item","item":{"id":"activity-7","role":"activity",
            "text":"Tasks · 1 subagent","worker":"Reviewer","status":"completed"}})
            ]
        );
    }

    #[test]
    fn errors_close_pending_activity_once_and_hide_raw_diagnostics() {
        for error in [
            json!({"event":"error","error":"private"}),
            json!({"event":"error","error":{"message":"quota exceeded for private"}}),
            json!({"event":"error","message":"private"}),
            json!({"event":"error"}),
        ] {
            let mut d = start();
            let row = json!({"event":"step_update","step_update":{"step_index":7,
                "step_type":"tool","state":"ACTIVE","tool_name":"run_command(private)"}});
            assert_eq!(d.push(&row)[0]["item"]["text"], "Tool");
            let events = d.push(&error);
            assert_eq!(events.len(), 2);
            assert_eq!(events[0]["item"]["status"], "failed");
            assert_eq!(events[1]["type"], "done");
            assert_eq!(events[1]["status"], "failed");
            assert!(!events[1]["message"].as_str().unwrap().contains("private"));
            assert!(d.push(&result("late")).is_empty());
        }
    }

    #[test]
    fn failed_results_still_report_the_session_before_done() {
        for status in [
            "ERROR",
            "CANCELED",
            "INTERRUPTED",
            "INVALID",
            "WAITING",
            "RUNNING",
            "",
        ] {
            let row = json!({"event":"result","result":{"status":status,"conversation_id":"c",
                "response":"private","error":"/model is unavailable with --input-format stream-json"}});
            let events = Decoder::default().push(&row);
            assert_eq!(events.len(), 2);
            assert_eq!(events[0], json!({"type":"session","id":"c"}));
            assert_eq!(events[1]["type"], "done");
            assert_eq!(events[1]["status"], "failed");
            assert!(events[1]["message"].is_string());
        }
    }

    #[test]
    fn ignores_other_steps_and_malformed_rows() {
        let mut d = Decoder::default();
        for row in [
            Value::Null,
            json!([]),
            json!({"event":"init","conversation_id":" "}),
            json!({"event":"step_update"}),
            reply(3, "unknown", "private"),
            json!({"event":"step_update","step_update":{"state":"DONE","step_type":"agent_response","text_delta":"private"}}),
            json!({"event":"unknown","message":"private"}),
        ] {
            assert!(d.push(&row).is_empty());
        }
        for kind in [
            "user_input",
            "checkpoint",
            "thinking",
            "reasoning",
            "unknown",
        ] {
            let mut row = reply(1, "DONE", "private");
            row["step_update"]["step_type"] = kind.into();
            assert!(d.push(&row).is_empty());
        }
        assert_eq!(d.push(&reply(1, "DONE", "ok")), [delta(1, "ok")]);
        assert_eq!(d.push(&json!({"event":"result"}))[0]["status"], "failed");
    }
}
