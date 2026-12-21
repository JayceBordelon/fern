//! Decode one Claude Code stream-json turn into desktop presentation events.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Decoder {
    session: String,
    seen: HashSet<String>,
    message: String,
    first: usize,
    // Maps this message's stream indexes to turn-wide text ids. None hides a block.
    blocks: HashMap<u64, Option<usize>>,
    texts: Vec<Text>,
    tools: HashMap<String, (usize, String)>,
    after_tool: usize,
    done: bool,
}

#[derive(Default)]
struct Text {
    body: String,
    complete: bool,
}

impl Decoder {
    pub(super) fn push(&mut self, row: &Value) -> Vec<Value> {
        let mut out = Vec::new();
        if self.done || !row["parent_tool_use_id"].is_null() || !row["agent_id"].is_null() {
            return out;
        }
        let kind = row["type"].as_str().unwrap_or_default();
        if (kind == "result" || kind == "system" && row["subtype"] == "init")
            && let Some(id) = row["session_id"].as_str()
            && !id.trim().is_empty()
            && id != self.session
        {
            id.clone_into(&mut self.session);
            out.push(json!({"type":"session","id":id}));
        }
        if matches!(kind, "stream_event" | "assistant" | "user") {
            if let Some(id) = row["session_id"].as_str()
                && !self.session.is_empty()
                && self.session != id
            {
                return out;
            }
            if let Some(uuid) = row["uuid"].as_str()
                && !uuid.is_empty()
                && !self.seen.insert(uuid.into())
            {
                return out;
            }
        }
        let event = &row["event"];
        let failed = row["is_error"] == true || !row["error"].is_null() && row["error"] != false;
        match kind {
            "error" => self.fail(&row["error"]["type"], &mut out),
            "system" if row["subtype"] == "error" => self.fail(&row["error"], &mut out),
            "stream_event" if event["type"] == "error" => {
                self.fail(&event["error"]["type"], &mut out)
            }
            "stream_event" => self.stream(event, &mut out),
            "assistant" if failed || row["isApiErrorMessage"] == true => {
                self.fail(&row["error"], &mut out)
            }
            "assistant" => self.assistant(row, &mut out),
            "user" => {
                for block in row["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"] == "tool_result"
                        && let Some(id) = block["tool_use_id"].as_str()
                        && let Some((n, name)) = self.tools.get(id)
                    {
                        let status = if block["is_error"] == true {
                            "failed"
                        } else {
                            "completed"
                        };
                        out.push(activity(*n, name, status));
                    }
                }
            }
            "result" => {
                if failed
                    || row["subtype"].as_str().is_some_and(|s| s != "success")
                    || row["api_error_status"].as_u64().is_some_and(|s| s >= 400)
                    || row["errors"]
                        .as_array()
                        .is_some_and(|errors| !errors.is_empty())
                {
                    self.fail(&row["subtype"], &mut out);
                    return out;
                }
                if let Some(text) = row["result"].as_str().filter(|s| !s.trim().is_empty()) {
                    self.result(text, &mut out);
                }
                let empty = self.texts.iter().all(|t| t.body.trim().is_empty());
                self.finish(empty.then_some("Claude returned no response."), &mut out);
            }
            _ => {}
        }
        out
    }

    fn fail(&mut self, reason: &Value, out: &mut Vec<Value>) {
        // Diagnostics can contain request bodies, commands and credentials.
        let message = match reason.as_str().unwrap_or_default() {
            "authentication_failed" | "authentication_error" => "Claude authentication failed.",
            "rate_limit" | "rate_limit_error" => "Claude reached its rate limit.",
            "error_max_turns" => "Claude reached the turn limit.",
            "error_max_budget_usd" => "Claude reached the budget limit.",
            _ => "Claude could not complete the turn.",
        };
        self.finish(Some(message), out);
    }

    fn finish(&mut self, message: Option<&str>, out: &mut Vec<Value>) {
        self.done = true;
        let status = if message.is_some() {
            "failed"
        } else {
            "completed"
        };
        out.push(json!({"type":"done","status":status,"message":message}));
    }

    fn begin(&mut self, id: &str) {
        id.clone_into(&mut self.message);
        self.first = self.texts.len();
        self.blocks.clear();
    }

    fn stream(&mut self, event: &Value, out: &mut Vec<Value>) {
        let index = event["index"].as_u64().unwrap_or_default();
        let block = &event["content_block"];
        let delta = &event["delta"];
        let text = match event["type"].as_str() {
            Some("message_start") => {
                self.begin(event["message"]["id"].as_str().unwrap_or_default());
                return;
            }
            Some("content_block_stop") => {
                self.blocks.insert(index, None);
                return;
            }
            Some("content_block_start") if self.blocks.contains_key(&index) => return,
            Some("content_block_start") if block["type"] == "text" => block["text"].as_str(),
            Some("content_block_start") => {
                self.blocks.insert(index, None);
                self.tool(block, out);
                return;
            }
            Some("content_block_delta") if delta["type"] == "text_delta" => delta["text"].as_str(),
            _ => return,
        };
        let Some(text) = text.filter(|s| !s.is_empty()) else {
            return;
        };
        let Some(n) = *self.blocks.entry(index).or_insert_with(|| {
            self.texts.push(Text::default());
            Some(self.texts.len() - 1)
        }) else {
            return;
        };
        let part = &mut self.texts[n];
        if !part.complete {
            part.body.push_str(text);
            out.push(json!({"type":"delta","id":format!("text-{n}"),"text":text}));
        }
    }

    fn assistant(&mut self, row: &Value, out: &mut Vec<Value>) {
        let message = &row["message"];
        let Some(content) = message["content"].as_array() else {
            return;
        };
        if let Some(id) = message["id"].as_str() {
            if !self.message.is_empty() && self.message != id {
                self.begin(id);
            } else {
                id.clone_into(&mut self.message);
            }
        }
        // Claude sends a row per nonempty block, often before content_block_stop.
        // They share a message id. A full snapshot can also contain several blocks.
        let snapshot = content.iter().filter(|b| b["type"] == "text").count() > 1;
        let mut n = self.first;
        for block in content {
            if block["type"] != "text" {
                self.tool(block, out);
                continue;
            }
            let Some(mut text) = block["text"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if !snapshot {
                let parts = &self.texts[self.first..];
                let pending = parts
                    .iter()
                    .position(|t| !t.complete && text.starts_with(&t.body))
                    .or_else(|| parts.iter().position(|t| !t.complete));
                if pending.is_some()
                    && let Some(tail) = joined_tail(parts, text)
                {
                    text = tail;
                    n = self.texts.len() - 1;
                    for part in &mut self.texts[self.first..n] {
                        part.complete = true;
                    }
                } else if let Some(i) = pending {
                    n += i;
                } else if row["uuid"].is_null() && parts.last().is_some_and(|t| t.body == text) {
                    continue;
                } else {
                    n = self.texts.len();
                }
            }
            self.replace(n, text, out);
            n += 1;
        }
    }

    fn replace(&mut self, n: usize, text: &str, out: &mut Vec<Value>) {
        if n == self.texts.len() {
            self.texts.push(Text::default());
        }
        let part = &mut self.texts[n];
        part.complete = true;
        if part.body != text {
            text.clone_into(&mut part.body);
            out.push(json!({"type":"item","item":{"id":format!("text-{n}"),"role":"assistant","text":text}}));
        }
    }

    fn result(&mut self, text: &str, out: &mut Vec<Value>) {
        // The result may echo just the last block or join several blocks.
        let mut n = self.texts.len();
        let current = &self.texts[self.first..];
        if current.iter().any(|t| t.body.trim() == text.trim()) {
            return;
        }
        let tail = joined_tail(current, text)
            .or_else(|| joined_tail(&self.texts, text))
            .unwrap_or(text);
        if let Some(last) = self.texts.last() {
            if tail.trim() == last.body.trim() {
                return;
            }
            if n > self.after_tool && (!last.complete || tail.starts_with(&last.body)) {
                n -= 1;
            }
        }
        self.replace(n, tail, out);
    }

    fn tool(&mut self, block: &Value, out: &mut Vec<Value>) {
        if !matches!(
            block["type"].as_str(),
            Some("tool_use" | "server_tool_use" | "mcp_tool_use")
        ) {
            return;
        }
        let Some(id) = block["id"].as_str() else {
            return;
        };
        let name = block["name"]
            .as_str()
            .filter(|s| {
                (1..=96).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
            .unwrap_or("Tool");
        let target = super::file_target(name, &block["input"]);
        let n = if let Some((n, original)) = self.tools.get(id) {
            // The first stream block often precedes the file name.
            if target.is_none() || original != name {
                return;
            }
            *n
        } else {
            let n = self.tools.len();
            self.after_tool = self.texts.len();
            self.tools.insert(id.into(), (n, name.into()));
            n
        };
        let mut row = activity(n, name, "inProgress");
        if let Some(path) = target {
            row["item"]["target"] = path.into();
        }
        out.push(row);
    }
}

// Strip a replay only when it also includes the last block. An earlier block
// can happen to be the first word of an unrelated reply.
fn joined_tail<'a>(parts: &[Text], text: &'a str) -> Option<&'a str> {
    let (last, earlier) = parts.split_last()?;
    if earlier.is_empty() || last.body == text {
        return None;
    }
    let mut tail = text;
    for part in earlier {
        tail = tail
            .strip_prefix(&part.body)
            .or_else(|| tail.trim_start().strip_prefix(part.body.trim()))?;
    }
    if !tail.starts_with(&last.body) {
        tail = tail.trim_start();
    }
    (tail.len() < text.len() && tail.starts_with(&last.body)).then_some(tail)
}

fn activity(n: usize, name: &str, status: &str) -> Value {
    json!({"type":"item","item":{"id":format!("tool-{n}"),"role":"activity","text":name,"status":status}})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(event: Value) -> Value {
        json!({"type":"stream_event","event":event})
    }

    fn start(id: &str) -> Value {
        stream(json!({"type":"message_start","message":{"id":id}}))
    }

    fn block(index: u64, content: Value) -> Value {
        stream(json!({"type":"content_block_start","index":index,"content_block":content}))
    }

    fn delta(index: u64, text: &str) -> Value {
        stream(
            json!({"type":"content_block_delta","index":index,"delta":{"type":"text_delta","text":text}}),
        )
    }

    fn text(s: &str) -> Value {
        json!({"type":"text","text":s})
    }

    fn assistant(id: &str, content: Value) -> Value {
        json!({"type":"assistant","message":{"id":id,"content":content}})
    }

    fn result(s: &str) -> Value {
        json!({"type":"result","subtype":"success","result":s})
    }

    fn done() -> Value {
        json!({"type":"done","status":"completed","message":null})
    }

    // Apply the same append and replace operations as the desktop chat.
    fn transcript(rows: &[Value]) -> Vec<String> {
        let mut decoder = Decoder::default();
        let mut ids = Vec::new();
        let mut bodies = Vec::new();
        for event in rows.iter().flat_map(|r| decoder.push(r)) {
            let item = match event["type"].as_str() {
                Some("delta") => &event,
                Some("item") => &event["item"],
                _ => continue,
            };
            let id = item["id"].as_str().unwrap();
            let n = ids.iter().position(|s| s == id).unwrap_or_else(|| {
                ids.push(id.to_owned());
                bodies.push(String::new());
                ids.len() - 1
            });
            if event["type"] == "item" {
                bodies[n].clear();
            }
            bodies[n].push_str(item["text"].as_str().unwrap());
        }
        bodies
    }

    #[test]
    fn sessions_are_announced_once_and_before_done() {
        let mut d = Decoder::default();
        let init = json!({"type":"system","subtype":"init","session_id":"s"});
        let session = json!({"type":"session","id":"s"});
        assert!(
            d.push(&json!({"type":"system","subtype":"api_retry","session_id":"s"}))
                .is_empty()
        );
        assert_eq!(d.push(&init), std::slice::from_ref(&session));
        assert!(d.push(&init).is_empty());
        assert!(d.push(&json!({"type":"assistant","session_id":"other","message":{"content":[text("PRIVATE")]}})).is_empty());
        let end = json!({"type":"result","session_id":"s","result":"Hi"});
        let item = json!({"type":"item","item":{"id":"text-0","role":"assistant","text":"Hi"}});
        assert_eq!(d.push(&end), [item.clone(), done()]);
        assert!(d.push(&end).is_empty());
        assert!(d.push(&delta(0, "late")).is_empty());
        assert_eq!(Decoder::default().push(&end), [session, item, done()]);
    }

    #[test]
    fn final_blocks_can_arrive_before_stop_and_share_a_message_id() {
        let mut d = Decoder::default();
        d.push(&start("m"));
        assert!(d.push(&block(1, text(""))).is_empty());
        let first = d.push(&delta(1, "🙂"));
        assert_eq!(first, [json!({"type":"delta","id":"text-0","text":"🙂"})]);
        assert!(d.push(&assistant("m", json!([text("🙂")]))).is_empty());
        d.push(&stream(json!({"type":"content_block_stop","index":1})));
        let second = d.push(&block(2, text("draft")));
        assert_ne!(first[0]["id"], second[0]["id"]);
        let corrected = d.push(&assistant("m", json!([text("final")])));
        assert_eq!(corrected[0]["item"]["id"], second[0]["id"]);
        assert_eq!(corrected[0]["item"]["text"], "final");
        assert!(d.push(&delta(2, "late")).is_empty());
        assert_eq!(d.push(&result("🙂\n\nfinal")), [done()]);
    }

    #[test]
    fn repeated_chunks_and_equal_blocks_are_real_but_replayed_rows_are_not() {
        let mut chunk = delta(1, "ha");
        chunk["uuid"] = "event".into();
        let mut last = assistant("m", json!([text("haha")]));
        last["uuid"] = "final".into();
        let rows = [
            start("m"),
            chunk.clone(),
            chunk,
            delta(1, "ha"),
            assistant("m", json!([text("haha")])),
            delta(2, "haha"),
            last.clone(),
            last,
            result("haha"),
        ];
        assert_eq!(transcript(&rows), ["haha", "haha"]);
    }

    #[test]
    fn snapshots_keep_text_and_parallel_tools_in_order() {
        let a = json!({"type":"tool_use","id":"a","name":"Read","input":{"path":"PRIVATE"}});
        let b = json!({"type":"tool_use","id":"b","name":"Read","input":{"path":"PRIVATE"}});
        let full = assistant("m", json!([text("first"), a, b, text("next")]));
        let rows = [
            start("m"),
            delta(0, "fir"),
            block(1, a),
            block(2, b),
            delta(3, "n"),
            full.clone(),
            full,
            result("next"),
        ];
        assert_eq!(transcript(&rows), ["first", "Read", "Read", "next"]);
    }

    #[test]
    fn joined_assistant_and_result_extend_only_the_last_block() {
        let rows = [
            start("m"),
            delta(0, "a"),
            delta(1, "b"),
            assistant("m", json!([text("a\nbc")])),
            result("a\nbcd"),
        ];
        assert_eq!(transcript(&rows), ["a", "bcd"]);
    }

    #[test]
    fn a_tool_keeps_a_partial_comment_separate_from_the_answer() {
        let tool = json!({"type":"tool_use","id":"t","name":"Read"});
        let rows = [
            delta(0, "checking"),
            block(1, tool.clone()),
            assistant("m", json!([tool])),
            result("answer"),
        ];
        assert_eq!(transcript(&rows), ["checking", "Read", "answer"]);
    }

    #[test]
    fn tool_failures_only_update_the_matching_activity() {
        let mut d = Decoder::default();
        let events = d.push(&assistant(
            "m",
            json!([
                {"type":"tool_use","id":"a","name":"Read","input":{"file_path":"src/example.rs","extra":"PRIVATE"}},
                {"type":"tool_use","id":"b","name":"Bash","input":{"command":"PRIVATE"}}
            ]),
        ));
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["item"]["target"], "src/example.rs");
        let status = d.push(&json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"b","content":"PRIVATE","is_error":true}
        ]}}));
        assert_eq!(
            status,
            [json!({"type":"item","item":{"id":events[1]["item"]["id"],
            "role":"activity","text":"Bash","status":"failed"}})]
        );
        assert!(!format!("{events:?}").contains("PRIVATE"));
        assert_eq!(d.push(&result("Recovered")).last(), Some(&done()));
    }

    #[test]
    fn private_blocks_and_nested_agents_never_reach_chat() {
        let mut d = Decoder::default();
        for row in [
            Value::Null,
            json!({"type":"control_request","request":{"input":"PRIVATE"}}),
            block(0, json!({"type":"thinking","thinking":"PRIVATE"})),
            delta(0, "PRIVATE"),
            stream(
                json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"PRIVATE"}}),
            ),
            stream(
                json!({"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"PRIVATE"}}),
            ),
            assistant(
                "m",
                json!([{"type":"redacted_thinking","data":"PRIVATE"},{"type":"thinking","text":"PRIVATE"}]),
            ),
            json!({"type":"assistant","parent_tool_use_id":"agent","message":{"content":[text("PRIVATE")]}}),
            json!({"type":"user","message":{"content":[text("PRIVATE")]}}),
        ] {
            assert!(d.push(&row).is_empty());
        }
        assert_eq!(d.push(&delta(1, "answer"))[0]["text"], "answer");
    }

    #[test]
    fn errors_are_terminal_without_echoing_diagnostics() {
        for row in [
            json!({"type":"error","error":{"message":"PRIVATE"}}),
            stream(json!({"type":"error","error":{"type":"rate_limit_error","message":"PRIVATE"}})),
            json!({"type":"assistant","error":"authentication_failed","message":{"content":[text("PRIVATE")]}}),
            json!({"type":"result","subtype":"success","is_error":true,"result":"PRIVATE"}),
            json!({"type":"result","api_error_status":401,"result":"PRIVATE"}),
            json!({"type":"result","subtype":"error_max_turns","is_error":false,"errors":["PRIVATE"]}),
        ] {
            let mut d = Decoder::default();
            let events = d.push(&row);
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["type"], "done");
            assert_eq!(events[0]["status"], "failed");
            assert!(events[0]["message"].is_string());
            assert!(!events[0].to_string().contains("PRIVATE"));
            assert!(d.push(&result("late")).is_empty());
        }
    }

    #[test]
    fn an_empty_result_needs_visible_text() {
        for row in [result("  "), json!({"type":"result","subtype":"success"})] {
            assert_eq!(Decoder::default().push(&row)[0]["status"], "failed");
            let mut d = Decoder::default();
            d.push(&delta(0, "ok"));
            assert_eq!(d.push(&row), [done()]);
        }
    }

    #[test]
    fn a_result_can_finish_one_block_or_repeat_the_whole_turn() {
        for answer in ["answer", "first\nanswer", "firstanswer"] {
            let rows = [
                start("one"),
                delta(0, "first"),
                assistant("one", json!([text("first")])),
                start("two"),
                delta(0, "ans"),
                result(answer),
            ];
            assert_eq!(transcript(&rows), ["first", "answer"]);
        }
        assert_eq!(
            transcript(&[delta(0, "draft"), result("corrected")]),
            ["corrected"]
        );
        assert_eq!(
            transcript(&[assistant("m", json!([text("comment")])), result("answer")]),
            ["comment", "answer"]
        );
    }

    #[test]
    fn final_only_blocks_preserve_whitespace_and_repeated_text() {
        let reply = assistant("m", json!([text("one "), text("two"), text("two")]));
        for end in ["one ", "two", "one twotwo", "one\n\ntwo\n\ntwo"] {
            assert_eq!(
                transcript(&[reply.clone(), result(end)]),
                ["one ", "two", "two"]
            );
        }
    }
}
