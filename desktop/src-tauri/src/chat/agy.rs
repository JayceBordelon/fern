//! One Antigravity stream-json turn. Only agent_response steps carry chat text.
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

#[derive(Default, PartialEq)]
struct Activity {
    name: String,
    agents: usize,
    status: &'static str,
}

impl Activity {
    fn item(&self, index: u64, status: &str) -> Value {
        let text = match self.agents {
            0 => self.name.clone(),
            1 => format!("{} · 1 subagent", self.name),
            n => format!("{} · {n} subagents", self.name),
        };
        json!({"type":"item","item":{"id":format!("activity-{index}"),"role":"activity","text":text,"status":status}})
    }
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
        let done = match step["state"].as_str() {
            Some("ACTIVE") => false,
            Some("DONE") => true,
            _ => return,
        };
        if step["step_type"] == "tool"
            || step["step_type"] == "subagent"
            || step["subagent_info"].is_object()
        {
            self.activity(index, step, done, events);
            return;
        }
        if step["step_type"] != "agent_response" {
            return;
        }
        let reply = self.replies.entry(index).or_default();
        if reply.done {
            return;
        }
        reply.done = done;
        let mut text = step["text_delta"].as_str().unwrap_or_default();
        // DONE can carry a final fragment (even just a newline) or replay the step.
        // ACTIVE fragments can legitimately repeat.
        if done {
            text = text.strip_prefix(&reply.text).unwrap_or(text);
        }
        if !text.is_empty() {
            reply.text.push_str(text);
            events.push(delta(index, text));
        }
    }

    fn activity(&mut self, index: u64, step: &Value, done: bool, events: &mut Vec<Value>) {
        let tool = &step["tool_info"];
        let agents = &step["subagent_info"];
        let status = if !tool["error"].is_null() || !agents["error"].is_null() {
            "failed"
        } else if done {
            "completed"
        } else {
            "inProgress"
        };
        // Parameters, output, tool errors and subagent roles can contain private input.
        let name = [step["tool_name"].as_str(), tool["name"].as_str()]
            .into_iter()
            .flatten()
            .find(|s| {
                (1..=96).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            });
        let activity = self.activities.entry(index).or_default();
        if matches!(activity.status, "completed" | "failed") {
            return;
        }
        let count = agents["subagents"]
            .as_array()
            .map_or(activity.agents, Vec::len);
        let label = match name {
            Some(name) => name,
            None if !activity.name.is_empty() => &activity.name,
            None if count > 0 => "Tasks",
            None if step["step_type"] == "tool" => "Tool",
            None => "Subagent",
        };
        let next = Activity {
            name: label.into(),
            agents: count,
            status,
        };
        if *activity != next {
            *activity = next;
            events.push(activity.item(index, status));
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
        for (&index, activity) in &self.activities {
            if activity.status == "inProgress" {
                events.push(activity.item(index, status));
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
        _ if reason.contains("authentication required") => "Antigravity requires sign-in.",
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
        for text in ["aapple", "🌱🌱🌱\n", "hehello", "  x\n  x\n", "abcabcabc"] {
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
    fn tools_update_one_activity_without_exposing_input_output_or_errors() {
        let mut d = start();
        let mut tool = json!({"event":"step_update","step_update":{
            "step_index":5,"step_type":"tool","state":"ACTIVE","text_delta":"private",
            "tool_info":{"name":"mcp__garden__task_list","parameters":{"run":"private"},"output":"private"}
        }});
        let item = |status: &str| {
            json!({"type":"item","item":{"id":"activity-5",
            "role":"activity","text":"mcp__garden__task_list","status":status}})
        };
        assert_eq!(d.push(&tool), [item("inProgress")]);
        assert!(d.push(&tool).is_empty());
        tool["step_update"]["state"] = "DONE".into();
        tool["step_update"]["tool_info"]["error"] = json!({"type":"denied","message":"private"});
        assert_eq!(d.push(&tool), [item("failed")]);
        assert!(d.push(&tool).is_empty());
        d.push(&reply(6, "DONE", "ok"));
        assert_eq!(d.push(&result("ok")), [done()]);
    }

    #[test]
    fn tasks_count_subagents_without_exposing_their_roles_or_conversations() {
        let mut d = start();
        let mut tasks = json!({"event":"step_update","step_update":{
            "step_index":0,"step_type":"tool","state":"ACTIVE","tool_name":"tasks",
            "subagent_info":{"subagents":[{"role":"private","conversation_id":"child"},
                {"type_name":"private","log_uri":"private","workspace_uris":["private"]}]}
        }});
        let item = |status: &str| {
            json!({"type":"item","item":{"id":"activity-0",
            "role":"activity","text":"tasks · 2 subagents","status":status}})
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
            "subagent_info":{"subagents":[{"role":"private"}]}}});
        assert_eq!(
            d.push(&step),
            [json!({"type":"item","item":{"id":"activity-7",
            "role":"activity","text":"Tasks · 1 subagent","status":"completed"}})]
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
