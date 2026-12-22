//! Decode one Claude Code stream-json turn into desktop presentation events.
use super::activity;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Default)]
pub(super) struct Decoder {
    session: String,
    seen: HashSet<String>,
    message: String,
    model: Option<String>,
    first: usize,
    // Maps this message's stream indexes to turn-wide text ids. None hides a block.
    blocks: HashMap<u64, Option<usize>>,
    texts: Vec<Text>,
    tools: BTreeMap<String, Tool>,
    after_tool: usize,
    failure: Option<String>,
    done: bool,
}

// Every update sends the whole row, so repeated and late reports are harmless.
struct Tool {
    item: Value,
    // The stream opens a call before its arguments are complete.
    whole: bool,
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
        if matches!(
            kind,
            "stream_event" | "assistant" | "user" | "tool_progress"
        ) {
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
            // Error rows can precede the result with the final usage. Keep reading.
            "error" => self.failed(&row["error"], &row["message"]),
            "system" if row["subtype"] == "error" => self.failed(&row["error"], &row["message"]),
            "stream_event" if event["type"] == "error" => {
                self.failed(&event["error"], &Value::Null)
            }
            "stream_event" => self.stream(event, &mut out),
            "assistant" if failed || row["isApiErrorMessage"] == true => {
                self.failed(&row["error"], &row["message"]["content"][0]["text"])
            }
            "assistant" => self.assistant(row, &mut out),
            "tool_progress" => {
                if let Some(id) = row["tool_use_id"].as_str()
                    && let Some(tool) = self.tools.get(id)
                    && tool.item["status"] == "inProgress"
                    && let Some(seconds) = row["elapsed_time_seconds"].as_f64().filter(|s| *s >= 0.)
                {
                    out.push(json!({"type":"progress","id":tool.item["id"],
                        "detail":format!("{}s",seconds as u64)}));
                }
            }
            "user" => {
                let content = &row["message"]["content"];
                // --replay-user-messages echoes stdin in order. Never forward the content.
                if row["isReplay"] == true
                    && (content.is_string()
                        || content.as_array().is_some_and(|parts| {
                            !parts.is_empty()
                                && parts
                                    .iter()
                                    .all(|p| matches!(p["type"].as_str(), Some("text" | "image")))
                        }))
                {
                    out.push(json!({"type":"echo"}));
                }
                let results = content.as_array().into_iter().flatten();
                let results: Vec<_> = results.filter(|b| b["type"] == "tool_result").collect();
                // The structured result names no call, so only trust it beside a single one.
                let detail = (results.len() == 1).then_some(&row["tool_use_result"]);
                for block in results {
                    self.returned(block, detail, &mut out);
                }
            }
            "result" => {
                let failed = failed
                    || row["subtype"].as_str().is_some_and(|s| s != "success")
                    || row["api_error_status"].as_u64().is_some_and(|s| s >= 400)
                    || row["errors"]
                        .as_array()
                        .is_some_and(|errors| !errors.is_empty());
                if failed {
                    let detail = row["errors"]
                        .as_array()
                        .and_then(|errors| errors.first())
                        .unwrap_or(&row["result"]);
                    let cause = if row["error"].is_null() {
                        &row["subtype"]
                    } else {
                        &row["error"]
                    };
                    self.failed(cause, detail);
                }
                if let Some(message) = self.failure.take() {
                    self.finish(Some(&message), &mut out);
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

    pub(super) fn finished(&self) -> bool {
        self.done
    }

    pub(super) fn failure(&self) -> Option<&str> {
        self.failure.as_deref()
    }

    fn failed(&mut self, reason: &Value, detail: &Value) {
        // Only show the error message. Diagnostics can contain request bodies and credentials.
        let kind = reason["type"].as_str().or_else(|| reason.as_str());
        let message = match kind.unwrap_or_default() {
            "authentication_failed" | "authentication_error" => "Claude authentication failed.",
            "rate_limit" | "rate_limit_error" => "Claude reached its rate limit.",
            "error_max_turns" => "Claude reached the turn limit.",
            "error_max_budget_usd" => "Claude reached the budget limit.",
            _ => "Claude could not complete the turn.",
        };
        let public = |value: &Value| {
            let text = value.as_str()?;
            match text.split_once("[ede_diagnostic]") {
                Some((message, _)) => activity::line(&json!(message), 640),
                None => activity::line(value, 640),
            }
        };
        let detail = [&reason["message"], &detail["message"], detail]
            .into_iter()
            .find_map(public)
            .or_else(|| public(reason).filter(|s| s.contains(' ')));
        if detail.is_some() || self.failure.is_none() {
            self.failure = Some(detail.unwrap_or_else(|| message.to_owned()));
        }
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

    fn begin(&mut self, id: &str, out: &mut Vec<Value>) {
        id.clone_into(&mut self.message);
        self.first = self.texts.len();
        self.blocks.clear();
        // A retried response abandons any call it had only started to stream.
        for tool in self.tools.values_mut() {
            if !tool.whole && tool.item["status"] == "inProgress" {
                tool.item["status"] = "unknown".into();
                out.push(json!({"type":"item","item":tool.item}));
            }
        }
    }

    fn stream(&mut self, event: &Value, out: &mut Vec<Value>) {
        let index = event["index"].as_u64().unwrap_or_default();
        let block = &event["content_block"];
        let delta = &event["delta"];
        let text = match event["type"].as_str() {
            Some("message_start") => {
                let message = &event["message"];
                self.begin(message["id"].as_str().unwrap_or_default(), out);
                self.model = activity::model(&message["model"]);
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
                self.tool(block, false, out);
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
                self.begin(id, out);
            } else {
                id.clone_into(&mut self.message);
            }
        }
        if let Some(model) = activity::model(&message["model"]) {
            self.model = Some(model);
        }
        // Claude sends a row per nonempty block, often before content_block_stop.
        // They share a message id. A full snapshot can also contain several blocks.
        let snapshot = content.iter().filter(|b| b["type"] == "text").count() > 1;
        let mut n = self.first;
        for block in content {
            if block["type"] != "text" {
                self.tool(block, true, out);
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

    fn row(&mut self, id: &str) -> &mut Tool {
        let n = self.tools.len();
        self.tools.entry(id.into()).or_insert_with(|| Tool {
            item: json!({"id":format!("tool-{n}"),"role":"activity"}),
            whole: false,
        })
    }

    fn tool(&mut self, block: &Value, whole: bool, out: &mut Vec<Value>) {
        let kind = block["type"].as_str().unwrap_or_default();
        // The API runs some tools itself and returns their results in the reply.
        if kind.ends_with("_tool_result") {
            self.returned(block, Some(&block["content"]), out);
            return;
        }
        if !matches!(kind, "tool_use" | "server_tool_use" | "mcp_tool_use") {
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
        let known = self.tools.get(id);
        if known.is_none_or(|tool| tool.item["text"].is_null()) {
            self.after_tool = self.texts.len();
        }
        // A retry calls the tool again under a new id. Keep using its row.
        let abandoned = self.tools.iter().find(|(_, tool)| {
            !tool.whole && tool.item["status"] == "unknown" && tool.item["text"] == name
        });
        let abandoned = abandoned.map(|(id, _)| id.clone());
        if !self.tools.contains_key(id)
            && let Some(old) = abandoned
            && let Some(tool) = self.tools.remove(&old)
        {
            self.tools.insert(id.into(), tool);
        }
        let model = self.model.clone();
        let tool = self.row(id);
        if !tool.item["text"].is_null() && tool.item["text"] != name {
            return;
        }
        let mut next = tool.item.clone();
        next["text"] = name.into();
        if matches!(next["status"].as_str(), None | Some("unknown")) {
            next["status"] = "inProgress".into();
        }
        // Workers report a model of their own.
        if !matches!(name, "Agent" | "Task") && !name.starts_with(activity::FERN) {
            activity::merge(&mut next, json!({"model":model}));
        }
        // The first stream block often precedes the arguments.
        activity::merge(&mut next, activity::arguments(name, &block["input"]));
        tool.whole |= whole;
        if tool.item != next {
            tool.item = next;
            out.push(json!({"type":"item","item":tool.item}));
        }
    }

    fn returned(&mut self, block: &Value, detail: Option<&Value>, out: &mut Vec<Value>) {
        let Some(id) = block["tool_use_id"].as_str() else {
            return;
        };
        let tool = self.row(id);
        // The first result settles a call, even one that has yet to arrive.
        let status = tool.item["status"].as_str();
        if !matches!(status, None | Some("inProgress" | "unknown")) {
            return;
        }
        tool.item["status"] = "completed".into();
        if let Some(detail) = detail {
            activity::merge(&mut tool.item, reported(detail));
        }
        let content = &block["content"];
        let text = content.as_str().or_else(|| content[0]["text"].as_str());
        let code = content["error_code"].as_str();
        let fern = tool.item["text"]
            .as_str()
            .is_some_and(|name| name.starts_with(activity::FERN));
        if code.is_some() || block["is_error"] == true {
            let message = code.or(text).unwrap_or_default();
            activity::merge(&mut tool.item, activity::failure(message));
        } else if fern {
            activity::merge(&mut tool.item, activity::fern_reply(content));
        }
        if !tool.item["text"].is_null() {
            out.push(json!({"type":"item","item":tool.item}));
        }
    }
}

// Counts, sources and timing from a structured result. Its text stays behind.
fn reported(detail: &Value) -> Value {
    let n = |key: &str| detail[key].as_u64();
    let file = &detail["file"];
    let status = detail["status"].as_str().unwrap_or_default();
    let background = status.ends_with("_launched") || detail["backgroundTaskId"].is_string();
    let report = if let Some(shown) = file["numLines"].as_u64() {
        let total = file["totalLines"].as_u64().unwrap_or(shown);
        let lines = activity::count(total, "line");
        Some(if shown < total {
            format!("{shown} of {lines}")
        } else {
            lines
        })
    } else if let Some(hunks) = detail["structuredPatch"].as_array() {
        let rows = hunks.iter().filter_map(|hunk| hunk["lines"].as_array());
        let (added, removed) = activity::patch(rows.flatten().filter_map(Value::as_str));
        // A new file has contents instead of a patch.
        let contents = detail["content"].as_str();
        let contents = contents.filter(|_| detail["type"] == "create");
        let created = contents.map_or(0, |text| text.lines().count());
        activity::lines(added + created, removed)
    } else if let Some(code) = n("code").filter(|_| detail["codeText"].is_string()) {
        Some(format!("HTTP {code}"))
    } else if background {
        Some("Running in the background".into())
    } else {
        [
            ("numMatches", "match"),
            ("numLines", "line"),
            ("numFiles", "file"),
            ("totalToolUseCount", "tool call"),
        ]
        .into_iter()
        .find_map(|(key, noun)| n(key).map(|n| activity::count(n, noun)))
    };
    let seconds = detail["durationSeconds"].as_f64();
    let ms = n("durationMs").or(n("totalDurationMs"));
    let mut fields = json!({
        "status":(detail["interrupted"] == true).then_some("interrupted"),
        "durationMs":ms.or(seconds.map(|s| (s * 1000.0) as u64)),
        "worker":activity::line(&detail["agentType"], 48),
        "model":activity::model(&detail["resolvedModel"])
    });
    activity::merge(&mut fields, activity::sources(detail));
    activity::merge(&mut fields, json!({"report":report}));
    fields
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
                {"type":"tool_use","id":"b","name":"Bash","input":{"command":"API_KEY=PRIVATE make"}}
            ]),
        ));
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["item"]["target"], "src/example.rs");
        assert_eq!(events[1]["item"]["target"], "API_KEY=[hidden] make");
        let status = d.push(&json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"b","content":"Exit code 2\nPRIVATE","is_error":true}
        ]}}));
        let mut failed = events[1].clone();
        failed["item"]["status"] = "failed".into();
        failed["item"]["exitCode"] = 2.into();
        assert_eq!(status, [failed]);
        assert!(!format!("{events:?}{status:?}").contains("PRIVATE"));
        assert_eq!(d.push(&result("Recovered")).last(), Some(&done()));
    }

    fn call(id: &str, name: &str, input: Value) -> Value {
        json!({"type":"tool_use","id":id,"name":name,"input":input})
    }

    fn returned(ids: &[&str], detail: Value) -> Value {
        let results: Vec<_> = ids
            .iter()
            .map(|id| json!({"type":"tool_result","tool_use_id":id,"content":"PRIVATE"}))
            .collect();
        json!({"type":"user","message":{"content":results},"tool_use_result":detail})
    }

    #[test]
    fn a_streamed_call_waits_for_its_whole_arguments_and_ignores_replays() {
        let mut d = Decoder::default();
        d.push(&stream(
            json!({"type":"message_start","message":{"id":"m","model":"claude-opus-5-5"}}),
        ));
        assert_eq!(
            d.push(&block(0, call("a", "WebSearch", json!({})))),
            [
                json!({"type":"item","item":{"id":"tool-0","role":"activity",
                "text":"WebSearch","status":"inProgress","model":"Opus 5.5"}})
            ]
        );
        // Half an argument could hide what it is, so wait for all of it.
        let partial = json!({"type":"input_json_delta","partial_json":"{\"query\":\"PRIVATE"});
        let partial = json!({"type":"content_block_delta","index":0,"delta":partial});
        assert!(d.push(&stream(partial)).is_empty());
        let input = json!({"query":"rust async","allowed_domains":["docs.rs"]});
        let whole = assistant("m", json!([call("a", "WebSearch", input)]));
        let item = d.push(&whole)[0]["item"].clone();
        assert_eq!(item["target"], "rust async");
        assert_eq!(
            item["args"],
            json!([["Query", "rust async"], ["Allowed domains", "docs.rs"]])
        );
        assert!(d.push(&whole).is_empty());
        let page = json!({"title":"Async book","url":"https://example.org/async"});
        let mut hit = page.clone();
        hit["snippet"] = "PRIVATE".into();
        let end = returned(
            &["a"],
            json!({"query":"PRIVATE","durationSeconds":1.5,"results":[{"content":[hit]},"PRIVATE"]}),
        );
        let mut settled = item;
        activity::merge(
            &mut settled,
            json!({"status":"completed","durationMs":1500,"report":"1 result","sources":[page]}),
        );
        assert_eq!(d.push(&end), [json!({"type":"item","item":settled})]);
        assert!(d.push(&end).is_empty() && d.push(&whole).is_empty());
    }

    #[test]
    fn parallel_results_settle_their_own_calls_in_any_order() {
        let mut d = Decoder::default();
        let read = |id: &str| call(id, "Read", json!({"file_path":format!("{id}.rs")}));
        let detail = json!({"file":{"numLines":3,"totalLines":3,"content":"PRIVATE"}});
        d.push(&assistant("m", json!([read("a"), read("b")])));
        // Two results share this row, so neither can claim its structured one.
        let events = d.push(&returned(&["b", "a"], detail.clone()));
        assert_eq!(events.len(), 2);
        for (event, target) in events.iter().zip(["b.rs", "a.rs"]) {
            assert_eq!(event["item"]["target"], target);
            assert_eq!(event["item"]["status"], "completed");
            assert!(event["item"]["report"].is_null());
        }
        // A result can arrive before its call.
        assert!(d.push(&returned(&["c"], detail)).is_empty());
        let late = d.push(&assistant("m", json!([read("c")])));
        assert_eq!(late.len(), 1);
        assert_eq!(late[0]["item"]["target"], "c.rs");
        assert_eq!(late[0]["item"]["status"], "completed");
        assert_eq!(late[0]["item"]["report"], "3 lines");
    }

    #[test]
    fn a_retried_response_takes_over_the_row_it_abandoned() {
        let mut d = Decoder::default();
        let grep = |id: &str, input: Value| call(id, "Grep", input);
        d.push(&start("one"));
        d.push(&block(0, grep("a", json!({}))));
        let lost = d.push(&start("two"));
        assert_eq!(lost.len(), 1);
        assert_eq!(lost[0]["item"]["status"], "unknown");
        let again = d.push(&block(0, grep("b", json!({}))));
        assert_eq!(again[0]["item"]["id"], lost[0]["item"]["id"]);
        assert_eq!(again[0]["item"]["status"], "inProgress");
        let input = json!({"pattern":"fn main"});
        let whole = d.push(&assistant("two", json!([grep("b", input)])));
        assert_eq!(whole[0]["item"]["target"], "fn main");
        // A whole call keeps running, and the next one gets a row of its own.
        assert!(d.push(&start("three")).is_empty());
        let next = d.push(&block(0, grep("c", json!({}))));
        assert_ne!(next[0]["item"]["id"], whole[0]["item"]["id"]);
    }

    #[test]
    fn delegated_calls_name_their_worker_and_its_own_model() {
        let mut d = Decoder::default();
        d.push(&stream(
            json!({"type":"message_start","message":{"id":"m","model":"claude-opus-5-5"}}),
        ));
        let agent = json!({"description":"Audit login","subagent_type":"Explore"});
        let links = json!({"title":"Check links"});
        let start = "mcp__fern__worker_start";
        let events = d.push(&assistant(
            "m",
            json!([call("a", "Agent", agent), call("b", start, links)]),
        ));
        assert_eq!(events[0]["item"]["worker"], "Explore");
        assert!(events.iter().all(|e| e["item"]["model"].is_null()));
        let detail = json!({"status":"completed","agentType":"Explore","content":"PRIVATE",
            "resolvedModel":"claude-sonnet-5-5","totalToolUseCount":14,"totalDurationMs":900});
        let item = &d.push(&returned(&["a"], detail))[0]["item"];
        assert_eq!(item["model"], "Sonnet 5.5");
        assert_eq!(item["report"], "14 tool calls");
        assert_eq!(item["durationMs"], 900);
        let reply = r#"{"worker":"w3","model":"gpt-6.3-astra","status":"working"}"#;
        let mut row = returned(&["b"], Value::Null);
        row["message"]["content"][0]["content"] = json!([{"type":"text","text":reply}]);
        let item = &d.push(&row)[0]["item"];
        assert_eq!(item["worker"], "w3");
        assert_eq!(item["model"], "Astra 6.3");
        assert_eq!(item["target"], "Check links");
    }

    #[test]
    fn structured_results_only_report_counts_status_and_timing() {
        for (detail, expected) in [
            (
                json!({"file":{"filePath":"PRIVATE","content":"PRIVATE","numLines":40,"totalLines":512}}),
                json!({"report":"40 of 512 lines"}),
            ),
            (
                json!({"mode":"content","numFiles":0,"content":"PRIVATE","numLines":7}),
                json!({"report":"7 lines"}),
            ),
            (
                json!({"mode":"count","numFiles":2,"filenames":["PRIVATE"],"numMatches":1}),
                json!({"report":"1 match"}),
            ),
            (
                json!({"numFiles":1,"filenames":["PRIVATE"],"durationMs":12}),
                json!({"report":"1 file","durationMs":12}),
            ),
            (
                json!({"type":"update","content":"PRIVATE",
                    "structuredPatch":[{"lines":[" PRIVATE","-PRIVATE","+PRIVATE","+PRIVATE"]}]}),
                json!({"report":"+2 -1 lines"}),
            ),
            (
                json!({"type":"create","content":"PRIVATE\nPRIVATE","structuredPatch":[]}),
                json!({"report":"+2 -0 lines"}),
            ),
            (
                json!({"code":200,"codeText":"OK","result":"PRIVATE","url":"https://example.org/a"}),
                json!({"report":"HTTP 200","sources":[{"title":null,"url":"https://example.org/a"}]}),
            ),
            (
                json!({"stdout":"PRIVATE","interrupted":true}),
                json!({"status":"interrupted"}),
            ),
            (
                json!({"stdout":"PRIVATE","interrupted":false,"backgroundTaskId":"PRIVATE"}),
                json!({"report":"Running in the background"}),
            ),
            // An unknown tool can use the same names for something else.
            (json!({"code":7,"status":"PRIVATE"}), json!({})),
            (json!("Error: PRIVATE"), json!({})),
            (json!([{"type":"text","text":"PRIVATE"}]), json!({})),
        ] {
            let mut fields = json!({});
            activity::merge(&mut fields, reported(&detail));
            assert_eq!(fields, expected);
        }
    }

    #[test]
    fn tools_the_api_runs_settle_from_the_reply_itself() {
        let mut d = Decoder::default();
        let search = |id: &str| json!({"type":"server_tool_use","id":id,"name":"web_search","input":{"query":"fern"}});
        let found = json!({"type":"web_search_tool_result","tool_use_id":"a","content":[
            {"type":"web_search_result","title":"Fern","url":"https://example.org","encrypted_content":"PRIVATE"}]});
        let limit = json!({"type":"web_search_tool_result","tool_use_id":"b","content":
            {"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}});
        let events = d.push(&assistant(
            "m",
            json!([search("a"), search("b"), limit, found]),
        ));
        assert_eq!(events.len(), 4);
        assert_eq!(events[2]["item"]["status"], "failed");
        assert_eq!(events[2]["item"]["error"], "Limit reached");
        assert_eq!(events[3]["item"]["status"], "completed");
        assert_eq!(events[3]["item"]["sources"][0]["title"], "Fern");
        assert!(!format!("{events:?}").contains("PRIVATE"));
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
            json!({"type":"user","agent_id":"agent","message":{"content":[text("PRIVATE")]}}),
        ] {
            assert!(d.push(&row).is_empty());
        }
        assert_eq!(d.push(&delta(1, "answer"))[0]["text"], "answer");
    }

    #[test]
    fn only_top_level_input_echoes_confirm_a_message() {
        let mut d = Decoder::default();
        for content in [
            json!("PRIVATE"),
            json!([text("PRIVATE")]),
            json!([{"type":"image"}]),
        ] {
            let mut row = json!({"type":"user","message":{"content":content}});
            assert!(d.push(&row).is_empty());
            row["isReplay"] = false.into();
            assert!(d.push(&row).is_empty());
            row["isReplay"] = true.into();
            row["parent_tool_use_id"] = "child".into();
            assert!(d.push(&row).is_empty());
            row["parent_tool_use_id"] = Value::Null;
            assert_eq!(d.push(&row), [json!({"type":"echo"})]);
        }
        let row = json!({"type":"user","isReplay":true,"uuid":"u","message":{"content":"PRIVATE"}});
        assert_eq!(d.push(&row), [json!({"type":"echo"})]);
        assert!(d.push(&row).is_empty());
        assert!(d.push(&json!({"type":"user","message":{"content":[{"type":"tool_result","content":"PRIVATE"}]}})).is_empty());
    }

    #[test]
    fn claude_diagnostics_never_reach_the_error_message() {
        for (detail, expected) in [
            ("Try again.\n[ede_diagnostic] PRIVATE", "Try again."),
            (
                "[ede_diagnostic] PRIVATE",
                "Claude could not complete the turn.",
            ),
        ] {
            let mut d = Decoder::default();
            let events = d.push(&json!({"type":"result","is_error":true,"errors":[detail]}));
            assert_eq!(events[0]["message"], expected);
        }
    }

    #[test]
    fn api_errors_keep_the_reason_and_redact_credentials_before_display() {
        for row in [
            json!({"type":"error","error":{"message":"Invalid model API_KEY=PRIVATE","body":"PRIVATE"}}),
            json!({"type":"error","error":"Invalid model API_KEY=PRIVATE"}),
            stream(
                json!({"type":"error","error":{"type":"rate_limit_error","message":"Invalid model API_KEY=PRIVATE"}}),
            ),
            json!({"type":"assistant","error":"authentication_failed","message":{"content":[text("Invalid model API_KEY=PRIVATE")]}}),
            json!({"type":"result","subtype":"success","is_error":true,"result":"Invalid model API_KEY=PRIVATE"}),
            json!({"type":"result","api_error_status":401,"result":"Invalid model API_KEY=PRIVATE"}),
            json!({"type":"result","subtype":"error_max_turns","is_error":false,"errors":["Invalid model API_KEY=PRIVATE"]}),
        ] {
            let mut d = Decoder::default();
            let mut events = d.push(&row);
            if row["type"] != "result" {
                assert!(events.is_empty());
                events = d.push(&json!({"type":"result","is_error":true}));
            }
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["type"], "done");
            assert_eq!(events[0]["status"], "failed");
            assert!(
                events[0]["message"]
                    .as_str()
                    .unwrap()
                    .contains("Invalid model")
            );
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
