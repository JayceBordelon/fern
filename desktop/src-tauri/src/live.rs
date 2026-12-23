//! Follow one run on the local daemon for the live part of the session: who works on what and
//! in which state, and the protocol v1 messages between them.
use fern::lead::MAX_ROW;
use futures_util::TryStreamExt;
use reqwest::{Client, StatusCode, redirect};
use serde_json::{Value, json};
use std::{io, time::Duration};
use tokio::{io::AsyncRead, sync::Mutex, task::JoinHandle, time};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    io::StreamReader,
};

fn daemon() -> &'static str {
    fern::daemon_url()
}
const TIMEOUT: Duration = Duration::from_secs(5);

fn valid_run(run: &str) -> bool {
    run.len() <= 128
        && run
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && run
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

/// `lead`, one worker such as `w2`, or `*` for every worker in the run.
fn party(id: &str) -> bool {
    id == "lead"
        || id == "*"
        || id
            .strip_prefix('w')
            .is_some_and(|n| (1..=9).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

fn task_id(id: &str) -> bool {
    id.strip_prefix('t')
        .is_some_and(|n| (1..=9).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Keep line breaks and tabs. Other controls and direction overrides become spaces.
fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        let hidden = c.is_control() && !matches!(c, '\n' | '\t')
            || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
        out.push(if hidden { ' ' } else { c });
    }
    out
}

/// One message of this run, with only the fields the layer shows.
fn parse_msg(line: &str, run: &str) -> Option<Value> {
    let row: Value = serde_json::from_str(line).ok()?;
    let m = row
        .as_object()
        .filter(|o| o.len() == 1)?
        .get("msg")?
        .as_object()?;
    let field = |key: &str| m.get(key).and_then(Value::as_str);
    let kind = field("kind")?;
    let status = match (kind, field("status")) {
        ("done", Some(s @ ("idle" | "failed" | "stopped"))) => Some(s),
        ("note" | "question" | "answer", _) => None,
        _ => return None,
    };
    let (from, to) = (field("from")?, field("to")?);
    let seq = m.get("seq")?.as_i64().filter(|n| *n >= 0)?;
    let re = match m.get("re") {
        None | Some(Value::Null) => None,
        Some(re) => Some(re.as_i64().filter(|n| *n >= 0)?),
    };
    let text = clean(field("text").unwrap_or_default());
    let valid = m.get("v")? == 1
        && field("run")? == run
        && party(from)
        && party(to)
        && from != "*"
        && from != to
        && (kind == "done" || !text.trim().is_empty());
    valid.then(|| {
        let mut msg = json!({"seq":seq,"from":from,"to":to,"kind":kind,"text":text,"re":re,"status":status,
               "ts_ms":m.get("ts_ms").and_then(Value::as_i64)});
        if to == "*" && let Some(recipients @ Value::Array(_)) = m.get("recipients") {
            msg["recipients"] = recipients.clone();
        }
        if let Some(rejected) = m.get("rejected").and_then(Value::as_array) {
            msg["rejected"] = rejected
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| id.starts_with('w') && party(id))
                .collect();
        }
        if kind == "question" {
            for key in ["referred", "closed"] {
                if let Some(value) = m.get(key).and_then(Value::as_bool) {
                    msg[key] = value.into();
                }
            }
        }
        let original = |key: &str| m.get(key)?.as_i64().filter(|n| (1..seq).contains(n));
        if kind == "answer" && let Some(asked) = original("asked") {
            msg["asked"] = asked.into();
        }
        if to == "lead" {
            if kind == "note"
                && let Some(copy) = original("copy_of")
                && let Some(id) = field("recipient").filter(|id| party(id) && id.starts_with('w'))
            {
                msg["copy_of"] = copy.into();
                msg["recipient"] = id.into();
            }
            if kind == "question" && let Some(q) = original("escalated_from") {
                msg["escalated_from"] = q.into();
            }
        }
        // What a result replies to: earlier messages, and its task the first time.
        if let Some(seqs) = m.get("replies_to").and_then(Value::as_array) {
            let seqs = seqs.iter().filter_map(Value::as_i64);
            msg["replies_to"] = seqs.filter(|n| (1..seq).contains(n)).collect();
        }
        if let Some(task) = field("task").filter(|id| task_id(id)) {
            msg["task"] = task.into();
        }
        if from == "lead" && kind == "answer" && m.get("by").is_some_and(|by| by == "user") {
            msg["by"] = "user".into();
        }
        msg
    })
}

fn parse_row(line: &str, run: &str, after: &mut i64) -> Option<Value> {
    let mut row: Value = serde_json::from_str(line).ok()?;
    let items = row.as_object()?;
    if items.len() != 1 || items.values().next()?["run_id"] != run {
        return None;
    }
    // Only events, files and messages share the replay sequence. Count events
    // before filtering so a busy run doesn't keep replaying hidden tool calls.
    if let Some(seq) = row["event"]["seq"]
        .as_i64()
        .or_else(|| row["file"]["seq"].as_i64())
    {
        *after = (*after).max(seq);
    }
    if let Some(event) = row.get_mut("event").and_then(Value::as_object_mut) {
        if !matches!(
            event.get("kind")?.as_str()?,
            "agent_start" | "agent_end" | "usage"
        ) || event.get("agent_id")? == "main"
        {
            return None;
        }
        event.retain(|field, _| {
            matches!(
                field.as_str(),
                "run_id" | "agent_id" | "kind" | "ok" | "seq" | "ts_ms" | "estimated_usd"
            )
        });
    }
    Some(row)
}

/// One open `/stream` response. Lines before the snapshot's end are its replay.
struct Lines<R> {
    lines: FramedRead<R, LinesCodec>,
    marked: bool,
    catching_up: bool,
}

async fn open(
    request: impl Future<Output = reqwest::Result<reqwest::Response>>,
) -> Option<Lines<impl AsyncRead + Unpin>> {
    // Only time out the handshake. A healthy idle run can be silent indefinitely.
    let response = time::timeout(TIMEOUT, request).await.ok()?.ok()?;
    (response.status() == StatusCode::OK).then(|| Lines {
        lines: FramedRead::new(
            StreamReader::new(response.bytes_stream().map_err(io::Error::other)),
            LinesCodec::new_with_max_length(MAX_ROW),
        ),
        marked: false,
        catching_up: true,
    })
}

impl<R: AsyncRead + Unpin> Lines<R> {
    /// The next line and whether it is still part of the replay. `live` runs once,
    /// when the replay ends.
    async fn next(&mut self, live: &impl Fn()) -> Option<(String, bool)> {
        loop {
            let line = self.lines.try_next().await.ok()??;
            if line == r#"{"snapshot":"begin"}"# {
                self.marked = true;
                continue;
            }
            if self.marked && self.catching_up && line == r#"{"snapshot":"end"}"# {
                live();
                self.catching_up = false;
                continue;
            }
            return Some((line, self.catching_up));
        }
    }
}

/// The run's roster: agents, their lifecycle, milestones, status lines and states.
async fn roster(
    run: &str,
    mut after: i64,
    request: impl Future<Output = reqwest::Result<reqwest::Response>>,
    emit: impl Fn(&str, Value),
) -> i64 {
    let connection = |status: &str| emit("live-connection", json!({"run":run,"status":status}));
    connection("connecting");
    if let Some(mut lines) = open(request).await {
        #[cfg(feature = "preview-ledger")]
        let mut prices = crate::prices::Prices::default();
        while let Some((line, replay)) = lines.next(&|| connection("live")).await {
            if let Some(row) = parse_row(&line, run, &mut after) {
                #[cfg(feature = "preview-ledger")]
                let row = {
                    let mut row = row;
                    prices.annotate(run, &mut row).await;
                    row
                };
                emit("live-row", row);
            } else if let Some(msg) = parse_msg(&line, run) {
                // Delivery and question updates repeat the original sequence.
                // Keep the replay cursor monotonic and deliver every update.
                after = after.max(msg["seq"].as_i64().unwrap_or_default());
                emit("live-msg", json!({"run":run,"replay":replay,"msg":msg}));
            }
        }
    }
    connection("disconnected");
    after
}

pub struct Live {
    http: Client,
    current: Mutex<Option<(String, JoinHandle<()>)>>,
}

impl Live {
    pub fn new() -> Self {
        let http = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .build()
            .expect("failed to create the daemon client");
        Self {
            http,
            current: Mutex::new(None),
        }
    }

    pub async fn follow(
        &self,
        run: String,
        emit: impl Fn(&str, Value) + Send + Sync + 'static,
    ) -> Result<(), &'static str> {
        if !valid_run(&run) {
            return Err("Invalid run ID");
        }
        let http = self.http.clone();
        let followed = run.clone();
        self.replace(Some(followed), async move {
            let mut after = 0;
            loop {
                let url = format!("{}/stream?run={run}&after={after}&snapshot=1", daemon());
                after = roster(&run, after, http.get(&url).send(), &emit).await;
                time::sleep(Duration::from_secs(2)).await;
            }
        })
        .await;
        Ok(())
    }

    pub async fn detach(&self) {
        self.replace(None, async {}).await;
    }

    async fn replace(&self, run: Option<String>, next: impl Future<Output = ()> + Send + 'static) {
        // Wait for the last emission and drop both sockets before starting again.
        let mut current = self.current.lock().await;
        if let Some((_, previous)) = current.take() {
            previous.abort();
            let _ = previous.await;
        }
        *current = run.map(|run| (run, tokio::spawn(next)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, future, sync::Arc};
    use tauri::async_runtime::block_on;

    fn fixture() -> (String, Vec<String>) {
        let data: Value =
            serde_json::from_str(include_str!("../../tests/live-fixture.json")).unwrap();
        let lines = data["stream"].as_array().unwrap();
        let lines = lines.iter().map(|l| l.as_str().unwrap().to_owned());
        (data["run"].as_str().unwrap().to_owned(), lines.collect())
    }

    fn body(lines: &[&str]) -> reqwest::Response {
        let text = lines.iter().map(|l| format!("{l}\n")).collect::<String>();
        tauri::http::Response::new(reqwest::Body::from(text)).into()
    }

    #[test]
    fn invalid_ids_leave_the_current_stream_alone_and_switching_drops_it() {
        block_on(async {
            let live = Live::new();
            let active = Arc::new(());
            let old = Arc::downgrade(&active);
            live.replace(Some("r1".into()), async move {
                let _held = active;
                future::pending().await
            })
            .await;
            for id in ["", "a/b", "r&after=1", "--attach", "r\n", &"a".repeat(129)] {
                assert!(live.follow(id.into(), |_, _| {}).await.is_err());
            }
            assert!(old.upgrade().is_some());
            live.detach().await;
            assert!(old.upgrade().is_none());
            assert!(live.current.lock().await.is_none());
        });
    }

    #[test]
    fn filter_irrelevant_activity_and_counts() {
        let usage = json!({"event":{"agent_id":"w1","run_id":"r","kind":"usage","tok_in":42,"tok_out":1,"estimated_usd":0.5}});
        assert_eq!(
            parse_row(&usage.to_string(), "r", &mut 0),
            Some(
                json!({"event":{"agent_id":"w1","run_id":"r","kind":"usage","estimated_usd":0.5}})
            )
        );
        for kind in ["tool_start", "message", "tool_end"] {
            assert!(
                parse_row(
                    &json!({"event":{"agent_id":"w1","run_id":"r","kind":kind}}).to_string(),
                    "r",
                    &mut 0
                )
                .is_none()
            );
        }
    }

    #[test]
    fn snapshot_preserves_split_rows_and_excludes_other_runs() {
        let chunks = [
            "\ninvalid\n{\"event\":{\"run_id\":\"other\"}}\n{\"agent\":",
            "{\"run_id\":\"r1\",\"title\":\"One\"}}\r\n{\"speech\":{\"run_id\":\"r1\"}}",
        ];
        let body =
            reqwest::Body::wrap_stream(futures_util::stream::iter(chunks.map(Ok::<_, io::Error>)));
        let response = tauri::http::Response::new(body);
        let events = RefCell::new(Vec::new());
        block_on(roster(
            "r1",
            0,
            future::ready(Ok(response.into())),
            |name, data| {
                events.borrow_mut().push(json!([name, data]));
            },
        ));
        assert_eq!(
            Value::Array(events.into_inner()),
            json!([
                ["live-connection", {"run":"r1","status":"connecting"}],
                ["live-row", {"agent":{"run_id":"r1","title":"One"}}],
                ["live-row", {"speech":{"run_id":"r1"}}],
                ["live-connection", {"run":"r1","status":"disconnected"}]
            ])
        );
    }

    /// Follows one response and returns the replay cursor with every event of the page.
    fn follow(run: &str, after: i64, lines: &[&str]) -> (i64, Vec<(String, Value)>) {
        let events = RefCell::new(Vec::new());
        let response = future::ready(Ok(body(lines)));
        let after = block_on(roster(run, after, response, |name, data| {
            events.borrow_mut().push((name.to_owned(), data));
        }));
        (after, events.into_inner())
    }

    /// `msg 8 w1>lead note replay`, the kind of a row or the state of the connection.
    fn label(name: &str, data: &Value) -> String {
        let word = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        match name {
            "live-msg" => {
                let msg = &data["msg"];
                let (from, to, kind) = (word(&msg["from"]), word(&msg["to"]), word(&msg["kind"]));
                let when = if data["replay"] == true {
                    " replay"
                } else {
                    ""
                };
                format!("msg {} {from}>{to} {kind}{when}", msg["seq"])
            }
            "live-row" => data.as_object().unwrap().keys().next().unwrap().clone(),
            _ => word(&data["status"]),
        }
    }

    #[test]
    fn a_message_reaches_the_page_with_only_the_fields_it_shows() {
        let with = |mut base: Value, more: &Value| {
            let more = more.as_object().unwrap().clone();
            base.as_object_mut().unwrap().extend(more);
            base
        };
        let long = "é🌿".repeat(50_000) + " end";
        // Each row changes the note `x` from w1 to the lead. `None` drops the message, and an
        // object names what the page gets besides the plain note.
        let rows = [
            ("a time", json!({"ts_ms":5}), Some(json!({"ts_ms":5}))),
            ("a private field", json!({"cwd":"/x"}), Some(json!({}))),
            (
                "controls and direction overrides",
                json!({"text":"a\u{7}b\u{202e}c\u{2066}d\te\nf"}),
                Some(json!({"text":"a b c d\te\nf"})),
            ),
            (
                "a long text",
                json!({"text":long}),
                Some(json!({"text":long})),
            ),
            ("a note without text", json!({"text":" \n"}), None),
            ("another run", json!({"run":"r2"}), None),
            ("another version", json!({"v":2}), None),
            ("an unknown kind", json!({"kind":"shout"}), None),
            ("a negative sequence", json!({"seq":-1}), None),
            ("a reply to a word", json!({"re":"8"}), None),
            ("a note from everyone", json!({"from":"*"}), None),
            ("a note to its sender", json!({"to":"w1"}), None),
            ("an unknown sender", json!({"from":"../w1"}), None),
            ("an unknown recipient", json!({"to":"main"}), None),
            (
                "a broadcast",
                json!({"from":"lead","to":"*","recipients":["w3","w1"]}),
                Some(json!({"from":"lead","to":"*","recipients":["w3","w1"]})),
            ),
            (
                "a broadcast to nobody",
                json!({"from":"lead","to":"*","recipients":[]}),
                Some(json!({"from":"lead","to":"*","recipients":[]})),
            ),
            (
                "a broadcast with a broken list",
                json!({"from":"lead","to":"*","recipients":"w1"}),
                Some(json!({"from":"lead","to":"*"})),
            ),
            (
                "recipients of a note to one",
                json!({"recipients":["w3"]}),
                Some(json!({})),
            ),
            (
                "a referred question",
                json!({"kind":"question","referred":true}),
                Some(json!({"kind":"question","referred":true})),
            ),
            (
                "a closed question",
                json!({"kind":"question","closed":true}),
                Some(json!({"kind":"question","closed":true})),
            ),
            (
                "a referred note",
                json!({"referred":true,"closed":true}),
                Some(json!({})),
            ),
            (
                "a question passed on to the lead",
                json!({"kind":"question","escalated_from":8}),
                Some(json!({"kind":"question","escalated_from":8})),
            ),
            (
                "a question passed on from itself",
                json!({"kind":"question","escalated_from":9}),
                Some(json!({"kind":"question"})),
            ),
            (
                "the lead's copy of a question between workers",
                json!({"copy_of":8,"recipient":"w2"}),
                Some(json!({"copy_of":8,"recipient":"w2"})),
            ),
            (
                "a copy that names no worker",
                json!({"copy_of":8,"recipient":"lead"}),
                Some(json!({})),
            ),
            (
                "a copy for a worker",
                json!({"to":"w2","copy_of":8,"recipient":"w3"}),
                Some(json!({"to":"w2"})),
            ),
            (
                "an answer of the user in an old run",
                json!({"from":"lead","to":"w1","kind":"answer","re":2,"asked":1,"by":"user"}),
                Some(json!({"from":"lead","to":"w1","kind":"answer","re":2,"asked":1,"by":"user"})),
            ),
            (
                "an answer of a worker in the user's name",
                json!({"kind":"answer","re":2,"by":"user"}),
                Some(json!({"kind":"answer","re":2})),
            ),
            (
                "an answer that some workers rejected",
                json!({"kind":"answer","re":2,"rejected":["w1",3,"*","lead","w2?"]}),
                Some(json!({"kind":"answer","re":2,"rejected":["w1"]})),
            ),
            (
                "a result",
                json!({"kind":"done","status":"idle","replies_to":[4,7],"task":"t12"}),
                Some(json!({"kind":"done","status":"idle","replies_to":[4,7],"task":"t12"})),
            ),
            (
                "a result with odd references",
                json!({"kind":"done","status":"stopped","replies_to":[4,"7",9,0,-1],"task":"t1\nx"}),
                Some(json!({"kind":"done","status":"stopped","replies_to":[4]})),
            ),
            (
                "a failure without text",
                json!({"kind":"done","status":"failed","text":""}),
                Some(json!({"kind":"done","status":"failed","text":""})),
            ),
            (
                "a result with an unknown status",
                json!({"kind":"done","status":"exploded"}),
                None,
            ),
        ];
        let sent =
            json!({"v":1,"seq":9,"run":"r","from":"w1","to":"lead","kind":"note","text":"x"});
        let shown = json!({"seq":9,"from":"w1","to":"lead","kind":"note","text":"x",
            "re":null,"status":null,"ts_ms":null});
        let mut wrong = Vec::new();
        for (name, change, page) in rows {
            let got = parse_msg(&json!({"msg":with(sent.clone(), &change)}).to_string(), "r");
            if got != page.map(|more| with(shown.clone(), &more)) {
                let got = got.map(|msg| msg.to_string().chars().take(300).collect::<String>());
                wrong.push(format!("{name}: {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn senders_and_recipients_are_the_lead_a_worker_or_everyone() {
        for id in ["lead", "*", "w1", "w10", "w123456789"] {
            assert!(party(id), "{id}");
        }
        let odd = "w w0x w1234567890 main W1 w-1".split(' ');
        for id in odd.chain(["", " w1", "lead "]) {
            assert!(!party(id), "{id}");
        }
    }

    #[test]
    fn an_updated_message_keeps_its_sequence_and_never_rewinds_the_cursor() {
        let question = |more: &str| {
            format!(
                r#"{{"msg":{{"v":1,"run":"r","seq":4,"from":"w1","to":"lead","kind":"question","text":"Go?"{more}}}}}"#
            )
        };
        let (after, events) = follow(
            "r",
            0,
            &[
                r#"{"snapshot":"begin"}"#,
                &question(""),
                r#"{"snapshot":"end"}"#,
                r#"{"file":{"run_id":"r","seq":7,"path":"a"}}"#,
                &question(r#","referred":true"#),
                &question(""),
            ],
        );
        assert_eq!(after, 7);
        let messages = events.iter().filter(|(name, _)| name == "live-msg");
        let messages: Vec<_> = messages
            .map(|(_, data)| (data["replay"] == true, data["msg"]["referred"] == true))
            .collect();
        assert_eq!(messages, [(true, false), (false, true), (false, false)]);
    }

    #[test]
    fn a_new_stream_resumes_after_everything_the_last_one_sent_even_if_hidden() {
        let mut after = 0;
        for (line, next) in [
            (
                r#"{"msg":{"v":1,"run":"r","seq":8,"from":"w2","to":"lead","kind":"note","text":"Hi"}}"#,
                8,
            ),
            (r#"{"file":{"run_id":"r","seq":10,"path":"a"}}"#, 10),
            (
                r#"{"event":{"run_id":"r","seq":11,"kind":"tool_start","agent_id":"main"}}"#,
                11,
            ),
            (r#"{"event":{"run_id":"other","seq":50}}"#, 11),
            (r#"{"agent":{"run_id":"r","seq":51}}"#, 11),
        ] {
            after = follow("r", after, &[line]).0;
            assert_eq!(after, next, "{line}");
        }
    }

    /// The clock is paused, so the hour passes at once.
    #[tokio::test(start_paused = true)]
    async fn only_the_marker_ends_the_replay_however_long_it_takes() {
        let note = |seq: u8| {
            format!(
                r#"{{"msg":{{"v":1,"run":"r","seq":{seq},"from":"w1","to":"lead","kind":"note","text":"x"}}}}"#
            )
        };
        let (begin, end) = (r#"{"snapshot":"begin"}"#, r#"{"snapshot":"end"}"#);
        let text = format!("{begin}\n{}\n{end}\n{}\n", note(1), note(2));
        let chunks = futures_util::stream::once(async move {
            time::sleep(Duration::from_secs(3600)).await;
            Ok::<_, io::Error>(text)
        });
        let response = tauri::http::Response::new(reqwest::Body::wrap_stream(chunks));
        let events = RefCell::new(Vec::new());
        roster("r", 0, future::ready(Ok(response.into())), |name, data| {
            events.borrow_mut().push(label(name, &data));
        })
        .await;
        assert_eq!(
            events.into_inner(),
            [
                "connecting",
                "msg 1 w1>lead note replay",
                "live",
                "msg 2 w1>lead note",
                "disconnected"
            ]
        );
    }

    #[test]
    fn the_whole_fixture_replays_then_streams_rows_and_messages_in_order() {
        let (run, lines) = fixture();
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let (_, events) = follow(&run, 0, &lines);
        let events: Vec<_> = events
            .iter()
            .map(|(name, data)| label(name, data))
            .collect();
        // Three agents and three starts replay. The driver's own start never shows, and neither
        // do the messages of another run, another version or an unknown sender.
        let expected = "connecting agent*3 event*3 live milestone speech \
            msg:8:w1>lead:note msg:9:w2>lead:question msg:10:lead>w2:answer msg:11:lead>*:note \
            worker_state event msg:13:w3>lead:done msg:14:w1>lead:done event agent*7 event*7 \
            msg:23:w5>lead:question msg:24:w4>lead:note disconnected";
        let expected: Vec<_> = expected
            .split_whitespace()
            .flat_map(|word| {
                let (word, times) = match word.rsplit_once('*') {
                    Some((word, times)) if times.parse::<usize>().is_ok() => {
                        (word, times.parse().unwrap())
                    }
                    _ => (word, 1),
                };
                vec![word.replace(':', " "); times]
            })
            .collect();
        assert_eq!(events, expected);
    }
}
