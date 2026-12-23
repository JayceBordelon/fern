//! Follow one run on the local daemon for the chat's live layer: who works on what and
//! in which state, and the protocol v1 messages between them.
use futures_util::TryStreamExt;
use reqwest::{Client, StatusCode, redirect};
use serde_json::{Value, json};
use std::{ffi::OsString, io, time::Duration};
use tokio::{io::AsyncRead, sync::Mutex, task::JoinHandle, time};
use tokio_util::{
    codec::{FramedRead, LinesCodec},
    io::StreamReader,
};

fn daemon() -> &'static str {
    fern::daemon_url()
}
const TIMEOUT: Duration = Duration::from_secs(5);
// The CLI bounds the whole JSON record, including the message, at 8 MiB.
pub(crate) const MAX_ROW: usize = 8 * 1024 * 1024;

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

pub(crate) fn attachment(
    args: impl Iterator<Item = OsString>,
    fallback: Option<OsString>,
) -> Option<String> {
    args.skip_while(|arg| arg != "--attach")
        .nth(1)
        .or(fallback)
        .and_then(|id| id.into_string().ok())
        .filter(|id| valid_run(id))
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

/// Messages for the lead after `after`. Returns the last sequence number delivered.
async fn mailbox(
    run: &str,
    mut after: i64,
    request: impl Future<Output = reqwest::Result<reqwest::Response>>,
    emit: impl Fn(&str, Value),
) -> i64 {
    if let Some(mut lines) = open(request).await {
        let live = || emit("live-mail", json!({"run":run,"status":"live"}));
        while let Some((line, replay)) = lines.next(&live).await {
            let Some(msg) = parse_msg(&line, run) else {
                continue;
            };
            // A reconnect replays from `after`, but never repeats what already arrived.
            let seq = msg["seq"].as_i64().unwrap_or_default();
            if seq <= after {
                continue;
            }
            after = seq;
            emit("live-mail", json!({"run":run,"replay":replay,"msg":msg}));
        }
    }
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
            let people = async {
                let mut after = 0;
                loop {
                    let url = format!("{}/stream?run={run}&after={after}&snapshot=1", daemon());
                    after = roster(&run, after, http.get(&url).send(), &emit).await;
                    time::sleep(Duration::from_secs(2)).await;
                }
            };
            let mail = async {
                let mut after = 0;
                loop {
                    let url = format!(
                        "{}/stream?run={run}&to=lead&after={after}&snapshot=1",
                        daemon()
                    );
                    after = mailbox(&run, after, http.get(&url).send(), &emit).await;
                    time::sleep(Duration::from_secs(2)).await;
                }
            };
            tokio::join!(people, mail);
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
    fn chat_attachment_is_a_plain_validated_string() {
        use std::os::unix::ffi::OsStringExt;
        let arg = |id: OsString| attachment(["--attach".into(), id].into_iter(), None);
        assert_eq!(json!(arg("run-7".into())), "run-7");
        assert!(arg("a/b".into()).is_none());
        assert!(arg(OsString::from_vec(vec![255])).is_none());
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
    fn messages_follow_protocol_v1_and_never_cross_runs() {
        let (run, lines) = fixture();
        let msgs: Vec<Value> = lines.iter().filter_map(|l| parse_msg(l, &run)).collect();
        let summary: Vec<_> = msgs
            .iter()
            .map(|m| {
                format!(
                    "{} {}>{} {}",
                    m["seq"],
                    m["from"].as_str().unwrap(),
                    m["to"].as_str().unwrap(),
                    m["kind"].as_str().unwrap()
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                "8 w1>lead note",
                "9 w2>lead question",
                "10 lead>w2 answer",
                "11 lead>* note",
                "13 w3>lead done",
                "14 w1>lead done",
                "23 w5>lead question",
                "24 w4>lead note"
            ]
        );
        assert_eq!(msgs[2]["re"], 9);
        assert_eq!(msgs[3]["recipients"], json!(["w1", "w2", "w3"]));
        assert_eq!(msgs[4]["status"], "failed");
        assert_eq!(msgs[5]["status"], "idle");
        assert!(
            msgs[5]["text"]
                .as_str()
                .unwrap()
                .contains("\nBoth are safe")
        );
        // A bell and a direction override never reach the webview.
        assert_eq!(msgs[7]["text"], "Empty state drafted   in two sizes.");
        for m in &msgs {
            let mut keys: Vec<_> = m.as_object().unwrap().keys().map(String::as_str).collect();
            if m["to"] == "*" {
                keys.retain(|key| *key != "recipients");
            }
            keys.sort();
            assert_eq!(
                keys,
                ["from", "kind", "re", "seq", "status", "text", "to", "ts_ms"]
            );
        }
        // Rows and messages never mix, and the daemon's own rows stay rows.
        assert!(
            lines
                .iter()
                .all(|l| parse_msg(l, &run).is_none() || parse_row(l, &run, &mut 0).is_none())
        );
        assert!(parse_msg(&lines[11], "another").is_none());
        let long = json!({"msg":{"v":1,"seq":1,"run":"r","from":"w1","to":"lead","kind":"done",
            "status":"idle","text":"é".repeat(65536)}});
        let text = parse_msg(&long.to_string(), "r").unwrap()["text"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(text.len(), 131072);
    }

    #[test]
    fn peer_copy_and_escalation_keep_their_original_sequence() {
        let lines = body(&[
            r#"{"snapshot":"begin"}"#,
            r#"{"msg":{"v":1,"seq":8,"run":"r","from":"w2","to":"w1","kind":"question","text":"Ready?"}}"#,
            r#"{"msg":{"v":1,"seq":9,"run":"r","from":"w2","to":"lead","kind":"note","text":"[question to w1, #8] Ready?","copy_of":8,"recipient":"w1"}}"#,
            r#"{"snapshot":"end"}"#,
            r#"{"msg":{"v":1,"seq":10,"run":"r","from":"w2","to":"lead","kind":"question","text":"No answer","escalated_from":8}}"#,
        ]);
        let messages = RefCell::new(Vec::new());
        block_on(roster("r", 0, future::ready(Ok(lines)), |name, data| {
            if name == "live-msg" {
                messages.borrow_mut().push(data["msg"].clone());
            }
        }));
        let messages = messages.into_inner();
        assert_eq!(messages[0]["to"], "w1");
        assert_eq!(messages[1]["copy_of"], 8);
        assert_eq!(messages[1]["recipient"], "w1");
        assert_eq!(messages[2]["escalated_from"], 8);
    }

    #[test]
    fn roster_forwards_corrections_without_rewinding_or_replaying() {
        let mut question = json!({"msg":{"v":1,"seq":2,"run":"r","from":"w1","to":"lead",
            "kind":"question","text":"Go?","escalated_from":1}});
        let mut answer = json!({"msg":{"v":1,"seq":3,"run":"r","from":"lead","to":"w1",
            "kind":"answer","re":2,"asked":1,"text":"Yes","was_referred":true}});
        let snapshot = [question.to_string(), answer.to_string()];
        answer["msg"]["rejected"] = json!(["w1", 3, "*", "lead", "w2?"]);
        question["msg"]["referred"] = true.into();
        let restored = question.to_string();
        question["msg"].as_object_mut().unwrap().remove("referred");
        question["msg"]["closed"] = true.into();
        let lines = body(&[
            r#"{"snapshot":"begin"}"#,
            &snapshot[0],
            &snapshot[1],
            r#"{"snapshot":"end"}"#,
            &answer.to_string(),
            &restored,
            &question.to_string(),
        ]);
        let messages = RefCell::new(Vec::new());
        let after = block_on(roster("r", 0, future::ready(Ok(lines)), |name, data| {
            if name == "live-msg" && data["replay"] == false {
                messages.borrow_mut().push(data["msg"].clone());
            }
        }));
        let messages = messages.into_inner();
        assert_eq!(after, 3);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["rejected"], json!(["w1"]));
        assert_eq!(messages[0]["re"], 2);
        assert_eq!(messages[0]["asked"], 1);
        assert!(messages[0].get("was_referred").is_none());
        assert_eq!(messages[1]["referred"], true);
        assert_eq!(messages[2]["closed"], true);
        assert!(messages[2].get("referred").is_none());
    }

    #[test]
    fn a_result_keeps_what_it_replies_to_and_nothing_else() {
        let parse = |replies_to: Value, task: &str| {
            let row = json!({"msg":{"v":1,"seq":9,"run":"r","from":"w1","to":"lead","kind":"done",
                "status":"idle","text":"Done.","replies_to":replies_to,"task":task}});
            parse_msg(&row.to_string(), "r").unwrap()
        };
        let msg = parse(json!([4, 7]), "t12");
        assert_eq!(msg["replies_to"], json!([4, 7]));
        assert_eq!(msg["task"], "t12");
        let odd = parse(json!([4, "7", 9, 0, -1]), "t1\nx");
        assert_eq!(odd["replies_to"], json!([4]));
        assert!(odd.get("task").is_none());
    }

    #[test]
    fn broadcast_recipients_survive_snapshot_and_live_delivery() {
        let broadcast = |seq: i64, recipients: Value| {
            json!({"msg":{"v":1,"seq":seq,"run":"r","from":"lead","to":"*",
                "kind":"note","text":"Update","recipients":recipients}})
            .to_string()
        };
        let lines = body(&[
            r#"{"snapshot":"begin"}"#,
            &broadcast(1, json!(["w3", "w1"])),
            r#"{"snapshot":"end"}"#,
            &broadcast(2, json!(["w2"])),
            &broadcast(3, json!([])),
        ]);
        let messages = RefCell::new(Vec::new());
        block_on(roster("r", 0, future::ready(Ok(lines)), |name, data| {
            if name == "live-msg" {
                messages
                    .borrow_mut()
                    .push(json!([data["replay"], data["msg"]["recipients"]]));
            }
        }));
        assert_eq!(
            Value::Array(messages.into_inner()),
            json!([[true, ["w3", "w1"]], [false, ["w2"]], [false, []]])
        );
    }

    #[test]
    fn senders_and_recipients_are_the_lead_a_worker_or_everyone() {
        for id in ["lead", "*", "w1", "w10", "w123456789"] {
            assert!(party(id), "{id}");
        }
        for id in [
            "",
            "w",
            "w0x",
            "w1234567890",
            "main",
            "W1",
            "w-1",
            " w1",
            "lead ",
        ] {
            assert!(!party(id), "{id}");
        }
        let msg = |from: &str, to: &str| {
            json!({"msg":{"v":1,"seq":1,"run":"r","from":from,"to":to,"kind":"note","text":"x"}})
                .to_string()
        };
        assert!(parse_msg(&msg("lead", "*"), "r").is_some());
        assert!(parse_msg(&msg("*", "lead"), "r").is_none());
        assert!(parse_msg(&msg("w1", "w1"), "r").is_none());
    }

    #[tokio::test]
    async fn a_slow_snapshot_stays_replay_until_the_marker() {
        let chunks = futures_util::stream::once(async {
            time::sleep(Duration::from_millis(120)).await;
            Ok::<_, io::Error>("{\"snapshot\":\"begin\"}\nhistory\n{\"snapshot\":\"end\"}\nnew\n")
        });
        let response = tauri::http::Response::new(reqwest::Body::wrap_stream(chunks));
        let mut lines = open(future::ready(Ok(response.into()))).await.unwrap();
        let live = std::cell::Cell::new(false);
        let mark = || live.set(true);
        assert_eq!(lines.next(&mark).await, Some(("history".into(), true)));
        assert!(!live.get());
        assert_eq!(lines.next(&mark).await, Some(("new".into(), false)));
        assert!(live.get());
    }

    #[test]
    fn questions_keep_every_character_up_to_the_stream_limit() {
        let text = format!("{} end", "🌿".repeat(50000));
        let row = json!({"msg":{"v":1,"seq":1,"run":"r","from":"w1","to":"lead",
            "kind":"question","text":text}});
        let msg = parse_msg(&row.to_string(), "r").unwrap();
        assert!(msg["text"].as_str().unwrap().ends_with(" end"));
    }

    #[test]
    fn roster_resumes_after_events_files_and_messages_even_if_filtered() {
        let read = |after, line: &str| {
            block_on(roster(
                "r",
                after,
                future::ready(Ok(body(&[line]))),
                |_, _| {},
            ))
        };
        let after = read(
            0,
            r#"{"msg":{"v":1,"run":"r","seq":8,"from":"w2","to":"lead","kind":"note","text":"Hi"}}"#,
        );
        assert_eq!(after, 8);
        let after = read(after, r#"{"file":{"run_id":"r","seq":10,"path":"a"}}"#);
        assert_eq!(after, 10);
        let after = read(
            after,
            r#"{"event":{"run_id":"r","seq":11,"kind":"tool_start","agent_id":"main"}}"#,
        );
        assert_eq!(after, 11);
        assert_eq!(read(after, r#"{"event":{"run_id":"other","seq":50}}"#), 11);
        assert_eq!(read(after, r#"{"agent":{"run_id":"r","seq":51}}"#), 11);
    }

    #[test]
    fn snapshot_only_goes_live_after_replay() {
        let events = RefCell::new(Vec::new());
        block_on(roster(
            "r",
            0,
            future::ready(Ok(body(&[
                "{\"snapshot\":\"begin\"}",
                "{\"agent\":{\"run_id\":\"r\"}}",
                "{\"snapshot\":\"end\"}",
            ]))),
            |name, data| {
                events
                    .borrow_mut()
                    .push(data["status"].as_str().unwrap_or(name).to_owned());
            },
        ));
        assert_eq!(
            events.into_inner(),
            ["connecting", "live-row", "live", "disconnected"]
        );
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

    #[test]
    fn the_whole_fixture_replays_then_streams_rows_and_messages_in_order() {
        let (run, lines) = fixture();
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let events = RefCell::new(Vec::new());
        block_on(roster(
            &run,
            0,
            future::ready(Ok(body(&lines))),
            |name, data| {
                let label = match name {
                    "live-msg" => format!("msg {} {}", data["msg"]["seq"], data["replay"]),
                    "live-row" => data.as_object().unwrap().keys().next().unwrap().clone(),
                    _ => data["status"].as_str().unwrap().to_owned(),
                };
                events.borrow_mut().push(label);
            },
        ));
        let events = events.into_inner();
        // Three agents and three starts replay. The driver's own start never shows.
        assert_eq!(
            events[..8],
            [
                "connecting",
                "agent",
                "agent",
                "agent",
                "event",
                "event",
                "event",
                "live"
            ]
        );
        assert_eq!(events.iter().filter(|e| e.starts_with("msg")).count(), 8);
        assert!(
            events
                .iter()
                .filter(|e| e.starts_with("msg"))
                .all(|e| e.ends_with("false"))
        );
        assert_eq!(events.iter().filter(|e| *e == "agent").count(), 10);
        assert_eq!(events.last().unwrap(), "disconnected");
    }

    #[test]
    fn roster_forwards_referrals_and_clears_without_rewinding_the_cursor() {
        let mut question = json!({"msg":{"v":1,"run":"r","from":"w1","to":"lead","kind":"question",
            "text":"Which file?","re":null,"ts_ms":0,"seq":4}});
        let plain = question.to_string();
        question["msg"]["referred"] = true.into();
        let referred = question.to_string();
        let lines = [
            r#"{"snapshot":"begin"}"#,
            &plain,
            r#"{"snapshot":"end"}"#,
            r#"{"file":{"run_id":"r","seq":7,"path":"a"}}"#,
            &referred,
            &plain,
        ];
        let messages = RefCell::new(Vec::new());
        let after = block_on(roster(
            "r",
            0,
            future::ready(Ok(body(&lines))),
            |name, data| {
                if name == "live-msg" {
                    let msg = &data["msg"];
                    messages.borrow_mut().push((
                        msg["seq"].clone(),
                        data["replay"].clone(),
                        msg.get("referred").cloned(),
                    ));
                }
            },
        ));
        assert_eq!(after, 7);
        assert_eq!(
            messages.into_inner(),
            [
                (json!(4), json!(true), None),
                (json!(4), json!(false), Some(json!(true))),
                (json!(4), json!(false), None),
            ]
        );
    }

    #[test]
    fn the_mailbox_marks_its_replay_and_resumes_after_the_last_message() {
        let msg = |seq: i64, kind: &str| {
            json!({"msg":{"v":1,"seq":seq,"run":"r","from":"w2","to":"lead","kind":kind,"text":"t","status":"idle"}})
                .to_string()
        };
        let lines = [
            "{\"snapshot\":\"begin\"}".to_owned(),
            msg(4, "note"),
            msg(6, "question"),
            "{\"snapshot\":\"end\"}".to_owned(),
            msg(6, "question"),
            msg(5, "note"),
            msg(9, "done"),
        ];
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let events = RefCell::new(Vec::new());
        let last = block_on(mailbox(
            "r",
            3,
            future::ready(Ok(body(&lines))),
            |name, data| {
                events.borrow_mut().push(match name {
                    "live-mail" if data["msg"].is_object() => {
                        format!("{} {}", data["msg"]["seq"], data["replay"])
                    }
                    _ => data["status"].as_str().unwrap().to_owned(),
                });
            },
        ));
        assert_eq!(last, 9);
        assert_eq!(events.into_inner(), ["4 true", "6 true", "live", "9 false"]);
        // A failed handshake keeps the place for the next connection.
        let refused = tauri::http::Response::builder()
            .status(503)
            .body(reqwest::Body::from(""))
            .unwrap();
        assert_eq!(
            block_on(mailbox(
                "r",
                9,
                future::ready(Ok(refused.into())),
                |_, _| {}
            )),
            9
        );
    }

    #[test]
    fn an_answer_the_user_gave_in_an_old_run_keeps_its_author() {
        let echo = json!({"msg":{"run":"r1","v":1,"from":"lead","to":"w2","kind":"answer",
            "text":"Keep it.","seq":10,"re":9,"by":"user"}});
        assert_eq!(parse_msg(&echo.to_string(), "r1").unwrap()["by"], "user");
    }
}
