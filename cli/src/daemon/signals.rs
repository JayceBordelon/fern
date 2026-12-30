//! Live participant status and waiting state for a running worker.
//! Both go straight to the viewers. Speech is never stored, logged, synced or replayed.
//! The latest state stays in memory so a viewer that connects mid-turn still sees it.
use super::*;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Speech is measured in user-perceived characters. JSON Schema counts Unicode scalars,
/// so its ceiling is the viewer's separate wire limit, including combining marks.
const SPEECH_MAX: usize = 44;
const WIRE_MAX: usize = 256;
/// The longest reason a worker can give for waiting, in characters.
const REASON_MAX: usize = 120;

/// How a worker's current turn stands as far as signals go.
pub(super) enum Turn {
    /// The state it last reported, for viewers that connect later.
    State(Value),
    /// The turn ended, so nothing more is accepted until the worker starts again.
    Over,
}

impl Turn {
    pub(super) fn state(&self) -> Option<&Value> {
        match self {
            Turn::State(message) => Some(message),
            Turn::Over => None,
        }
    }
}

impl Log {
    /// Starting or ending a turn drops whatever the worker last reported.
    pub(super) fn turn(&mut self, event: &Value) {
        let id = |key: &str| event[key].as_str().unwrap_or_default().to_owned();
        let worker = (id("run_id"), id("agent_id"));
        match event["kind"].as_str() {
            Some("agent_start") => {
                self.turns.remove(&worker);
                self.milestones.remove(&worker);
            }
            Some("agent_end") => {
                self.turns.insert(worker, Turn::Over);
            }
            _ => {}
        }
    }
}

/// One line of plain text with its whitespace collapsed.
fn line(value: &Value, field: &str, max: usize) -> Result<String> {
    let text = value
        .as_str()
        .with_context(|| format!("Set {field} to a string."))?;
    ensure!(
        !text.chars().any(|c| c.is_control() || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')),
        "Use one line of plain text in {field}."
    );
    ensure!(
        text.chars().count() <= max,
        "Keep {field} to {max} characters or fewer."
    );
    Ok(text.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// Look for text after sentence punctuation. A final stop is optional. Periods inside
/// filenames, version numbers and common abbreviations are part of the current sentence.
fn one_sentence(text: &str) -> bool {
    for (i, mark) in text.match_indices(['.', '?', '!', '。', '？', '！', '؟']) {
        let rest = &text[i + mark.len()..];
        if mark == "." {
            if rest.starts_with(char::is_alphanumeric) {
                continue;
            }
            let word = text[..i].split_whitespace().next_back().unwrap_or_default();
            if matches!(
                word.to_ascii_lowercase().as_str(),
                "e.g" | "i.e" | "vs" | "dr" | "mr" | "ms" | "mrs" | "prof"
            ) {
                continue;
            }
        }
        if !rest
            .trim_start_matches([
                '.', '?', '!', '。', '？', '！', '؟', '"', '\'', '”', '’', ')', ']',
            ])
            .is_empty()
        {
            return false;
        }
    }
    true
}

/// The arguments themselves once they hold nothing but `names`, so none can aim at another worker.
pub(super) fn only<'a>(args: &'a Value, names: &[&str]) -> Result<&'a Value> {
    let object = args
        .as_object()
        .context("Supply the arguments as an object.")?;
    ensure!(
        object.keys().all(|key| names.contains(&key.as_str())),
        "Supply only {}. Heldout already knows which worker you are.",
        names.join(" and ")
    );
    Ok(args)
}

/// The key a message travels under and its body, before the worker and time are stamped on.
fn parse(name: &str, args: &Value) -> Result<(&'static str, Value)> {
    if name == "say" {
        let args = only(args, &["text"])?;
        let text = line(&args["text"], "text", WIRE_MAX)?;
        ensure!(text.width() > 0, "Say something in text.");
        ensure!(
            text.graphemes(true).count() <= SPEECH_MAX,
            "Keep text to {SPEECH_MAX} characters or fewer."
        );
        ensure!(one_sentence(&text), "Say just one sentence.");
        return Ok(("speech", json!({"text":text})));
    }
    let args = only(args, &["state", "reason"])?;
    let state = match args["state"].as_str() {
        Some(state @ ("waiting" | "working")) => state,
        _ => anyhow::bail!("Set state to waiting or working."),
    };
    let reason = match &args["reason"] {
        Value::Null => None,
        reason => Some(line(reason, "reason", REASON_MAX)?).filter(|s| !s.is_empty()),
    };
    Ok(("worker_state", json!({"state":state,"reason":reason})))
}

impl Daemon {
    /// Shows an agent as waiting after its process ended to wait for child tasks.
    pub(crate) async fn show_waiting(&self, run: &str, who: &str, reason: &str) {
        let message = json!({"worker_state":{"run_id":run,"agent_id":who,"state":"waiting",
            "reason":reason,"ts_ms":now_ms()}});
        let mut log = self.log.lock().await;
        log.turns
            .insert((run.into(), who.into()), Turn::State(message.clone()));
        let _ = self.publish.send(Arc::new(message));
    }

    /// Publishes what a running worker said or reported. Its run and id come from its connection,
    /// so no argument can name another worker.
    pub(crate) async fn signal(
        &self,
        run: &str,
        who: &str,
        name: &str,
        args: &Value,
    ) -> Result<Value> {
        let (kind, mut body) = parse(name, args)?;
        body["run_id"] = run.into();
        body["agent_id"] = who.into();
        let worker = (run.to_owned(), who.to_owned());
        // Checking and publishing under the log lock keeps a message from outliving its turn.
        let mut log = self.log.lock().await;
        ensure!(
            self.workers.running(run, who) && !matches!(log.turns.get(&worker), Some(Turn::Over)),
            "Only a running worker can {}.",
            if kind == "speech" {
                "speak"
            } else {
                "report its state"
            }
        );
        body["ts_ms"] = now_ms().into();
        let outcome = body["state"].as_str().unwrap_or("said").to_owned();
        let message = json!({kind:body});
        if kind == "worker_state" {
            log.turns.insert(worker, Turn::State(message.clone()));
        }
        let _ = self.publish.send(Arc::new(message));
        Ok(format!("{who}: {outcome}").into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};
    use futures_util::StreamExt;

    async fn app() -> App {
        Daemon::new(
            Store::open(":memory:".as_ref()).await.unwrap(),
            HashMap::new(),
            None,
        )
    }
    fn worker(run: &str, id: &str) -> Value {
        json!({"run_id":run,"agent_id":id,"role":"implementer","title":"Task","family":"anthropic","model":"claude-sonnet-5-5","effort":"low","access":null,"first_ms":1})
    }
    fn state(run: &str, id: &str, state: &str) -> Value {
        json!({"worker_state":{"run_id":run,"agent_id":id,"state":state,"reason":null,"ts_ms":2}})
    }
    fn speech(run: &str, id: &str, text: &str) -> Value {
        json!({"speech":{"run_id":run,"agent_id":id,"text":text,"ts_ms":2}})
    }
    /// Opens a viewer, publishes `live` after it subscribed and returns every line it is sent up to
    /// a marker published last. The marker ends the list, so no timing is involved.
    async fn viewed(app: &App, run: Option<&str>, live: Vec<Value>) -> Vec<Value> {
        let query = run.map(|r| HashMap::from([("run".to_owned(), r.to_owned())]));
        let response = stream(State(app.clone()), Query(query.unwrap_or_default()))
            .await
            .unwrap();
        let marker = json!({"milestone":{"run_id":run.unwrap_or("any"),"agent_id":"marker","done":0,"total":1,"label":"marker"}});
        for message in live.into_iter().chain([marker.clone()]) {
            app.publish.send(Arc::new(message)).unwrap();
        }
        let mut body = response.into_body().into_data_stream();
        let mut lines = Vec::new();
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(1), body.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if chunk.as_ref() == b"\n" {
                continue;
            }
            let row: Value = serde_json::from_slice(&chunk).unwrap();
            if row == marker {
                return lines;
            }
            lines.push(row);
        }
    }
    /// The worker states a viewer is sent, as (worker, state) pairs.
    fn states(rows: &[Value]) -> Vec<(String, String)> {
        rows.iter()
            .filter_map(|r| r.get("worker_state"))
            .map(|s| {
                (
                    s["agent_id"].as_str().unwrap().to_owned(),
                    s["state"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }
    async fn listed(app: &App, headers: &[(&str, &str)]) -> Vec<String> {
        let mut map = HeaderMap::new();
        for (key, value) in headers {
            map.insert(
                HeaderName::from_bytes(key.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        let msg = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let response = dispatch(app.clone(), map, msg).await;
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let reply: Value = serde_json::from_slice(&bytes).unwrap();
        reply["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn limits_and_choices_match_the_tool_schemas() {
        let catalog: Value =
            serde_json::from_str(include_str!("../../../prompts/tools.json")).unwrap();
        let schema = |name: &str| {
            catalog
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["name"] == name)
                .unwrap()["inputSchema"]
                .clone()
        };
        let (say, report) = (schema("say"), schema("worker_state"));
        assert_eq!(say["properties"]["text"]["maxLength"], json!(WIRE_MAX));
        assert_eq!(
            report["properties"]["reason"]["maxLength"],
            json!(REASON_MAX)
        );
        assert_eq!(
            report["properties"]["state"]["enum"],
            json!(["waiting", "working"])
        );
        // Neither tool takes a target, and the schema says so.
        assert_eq!(say["additionalProperties"], false);
        assert_eq!(report["additionalProperties"], false);
        assert_eq!(say["required"], json!(["text"]));
        assert_eq!(report["required"], json!(["state"]));
        // What the worker is told to expect is what the daemon enforces.
        let note = include_str!("../../../prompts/worker.txt");
        assert!(note.contains(&format!("at most {SPEECH_MAX} characters")));
    }

    #[test]
    fn lines_are_collapsed_and_states_are_the_two_choices() {
        let ok = |name: &str, args: Value| parse(name, &args).unwrap();
        assert_eq!(
            ok("say", json!({"text":"  Reading   the   tests  "})),
            ("speech", json!({"text":"Reading the tests"}))
        );
        // The limit counts characters, not bytes.
        assert!(parse("say", &json!({"text":"é".repeat(SPEECH_MAX)})).is_ok());
        assert_eq!(
            ok(
                "worker_state",
                json!({"state":"waiting","reason":"  the   build "})
            ),
            (
                "worker_state",
                json!({"state":"waiting","reason":"the build"})
            )
        );
        for args in [
            json!({"state":"working"}),
            json!({"state":"working","reason":null}),
            json!({"state":"working","reason":""}),
            json!({"state":"working","reason":"   "}),
        ] {
            assert_eq!(
                ok("worker_state", args),
                ("worker_state", json!({"state":"working","reason":null}))
            );
        }
    }

    #[test]
    fn statuses_accept_one_printable_sentence_in_graphemes() {
        let speech = |text: &str| parse("say", &json!({"text":text})).is_ok();
        for msg in [
            "Reading v1.2 now.",
            "Checking e.g. Cargo.toml",
            "Fixed it?!",
            "已完成。",
            "👩‍💻",
        ] {
            assert!(speech(msg), "{msg}");
        }
        for glyph in ["e\u{301}", "👩‍💻", "界"] {
            assert!(speech(&glyph.repeat(SPEECH_MAX)));
            assert!(!speech(&glyph.repeat(SPEECH_MAX + 1)));
        }
        for msg in [
            "Done. Next.",
            "Look! next",
            "已完成。下一步",
            "a\nb",
            "a\rb",
            "a\tb",
            "\u{2028}",
            "a\u{202e}b",
            "\u{2067}text",
            "\u{200b}",
        ] {
            assert!(!speech(msg), "{msg:?}");
        }
    }

    #[test]
    fn bad_arguments_and_anything_naming_a_target_are_errors() {
        let long = "x".repeat(SPEECH_MAX + 1);
        let say = [
            json!(null),
            json!([]),
            json!({}),
            json!({"text":null}),
            json!({"text":7}),
            json!({"text":""}),
            json!({"text":" \n\t "}),
            json!({"text":"red \u{1b}[31m"}),
            json!({"text":"nul \u{0}"}),
            json!({"text":"del \u{7f}"}),
            json!({"text":long}),
        ];
        let report = [
            json!(null),
            json!({}),
            json!({"reason":"no state"}),
            json!({"state":null}),
            json!({"state":7}),
            json!({"state":"Waiting"}),
            json!({"state":"idle"}),
            json!({"state":"waiting","reason":7}),
            json!({"state":"waiting","reason":"x".repeat(REASON_MAX + 1)}),
            json!({"state":"waiting","reason":"bell \u{7}"}),
        ];
        for (name, args) in say
            .iter()
            .map(|a| ("say", a))
            .chain(report.iter().map(|a| ("worker_state", a)))
        {
            assert!(parse(name, args).is_err(), "{name} {args}");
        }
        for target in ["agent", "worker", "run", "run_id", "agent_id", "ts_ms"] {
            let mut said = json!({"text":"hi"});
            said[target] = "w2".into();
            let mut reported = json!({"state":"waiting"});
            reported[target] = "w2".into();
            let error = parse("say", &said).unwrap_err().to_string();
            assert!(error.contains("Supply only text"), "{target} {error}");
            let error = parse("worker_state", &reported).unwrap_err().to_string();
            assert!(error.contains("Supply only state and reason"), "{target}");
        }
    }

    #[tokio::test]
    async fn only_a_running_worker_can_signal_and_a_refusal_publishes_nothing() {
        let app = app().await;
        let mut live = app.publish.subscribe();
        let valid = [
            ("say", json!({"text":"hello"})),
            ("worker_state", json!({"state":"waiting"})),
        ];
        for (name, args) in &valid {
            // The driver is not a worker.
            assert!(call(&app, Some("r1"), None, name, args).await.is_err());
            // Nothing runs without a run or without a started worker.
            assert!(call(&app, None, Some("w1"), name, args).await.is_err());
            assert!(
                call(&app, Some("r1"), Some("w1"), name, args)
                    .await
                    .is_err()
            );
            assert!(app.signal("r1", "w1", name, args).await.is_err());
        }
        // A worker the log knows about is still not a running worker.
        app.record(|i| Ok(i.worker_start(worker("r1", "w1"), "claude-code", 1)))
            .await
            .unwrap();
        for (name, args) in &valid {
            assert!(app.signal("r1", "w1", name, args).await.is_err());
        }
        assert!(app.log.lock().await.turns.is_empty());
        // Only the lifecycle records of that start went out.
        while let Ok(sent) = live.try_recv() {
            assert!(sent.get("speech").is_none() && sent.get("worker_state").is_none());
        }
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn the_latest_state_stays_for_late_viewers_of_its_run_until_the_turn_ends_or_resumes() {
        let app = app().await;
        for (run, id, current) in [("r1", "w1", "waiting"), ("r2", "w2", "working")] {
            app.record(|i| Ok(i.worker_start(worker(run, id), "claude-code", 1)))
                .await
                .unwrap();
            app.log.lock().await.turns.insert(
                (run.into(), id.into()),
                Turn::State(state(run, id, current)),
            );
        }
        let want = |id: &str, state: &str| vec![(id.to_owned(), state.to_owned())];
        let seen = |run: Option<&'static str>| {
            let app = app.clone();
            async move { states(&viewed(&app, run, vec![]).await) }
        };
        assert_eq!(seen(Some("r1")).await, want("w1", "waiting"));
        assert_eq!(seen(Some("r2")).await, want("w2", "working"));
        assert_eq!(seen(None).await.len(), 2);
        assert!(seen(Some("r3")).await.is_empty());

        // The end of a turn drops the state and shuts the door on late calls.
        app.record(|i| Ok(i.worker_end("r1", "w1", "claude-code", None, 3)))
            .await
            .unwrap();
        assert!(seen(Some("r1")).await.is_empty());
        assert_eq!(seen(Some("r2")).await, want("w2", "working"));
        let key = ("r1".to_owned(), "w1".to_owned());
        assert!(matches!(
            app.log.lock().await.turns.get(&key),
            Some(Turn::Over)
        ));

        // Starting again opens a fresh turn with no state.
        app.record(|i| Ok(i.worker_start(worker("r1", "w1"), "claude-code", 4)))
            .await
            .unwrap();
        assert!(!app.log.lock().await.turns.contains_key(&key));
        assert!(seen(Some("r1")).await.is_empty());

        // Runs that expire take their turns with them.
        app.sweep().await.unwrap();
        assert!(app.log.lock().await.turns.is_empty());
        assert!(seen(None).await.is_empty());
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn live_signals_follow_the_run_filter_and_are_not_kept_for_the_next_viewer() {
        let app = app().await;
        let live = vec![
            speech("r2", "w2", "other"),
            state("r2", "w2", "waiting"),
            speech("r1", "w1", "mine"),
            state("r1", "w1", "working"),
        ];
        assert_eq!(
            viewed(&app, Some("r1"), live.clone()).await,
            [speech("r1", "w1", "mine"), state("r1", "w1", "working")]
        );
        assert_eq!(viewed(&app, Some("r2"), live.clone()).await.len(), 2);
        assert_eq!(viewed(&app, None, live).await.len(), 4);
        // Publishing alone remembers nothing, so a viewer arriving later gets none of it.
        assert!(viewed(&app, None, vec![]).await.is_empty());
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn signal_tools_are_listed_only_to_a_worker_with_a_run() {
        let app = app().await;
        for (headers, shown) in [
            (
                vec![("x-heldout-run", "r1"), ("x-heldout-agent", "w1")],
                true,
            ),
            (vec![("x-heldout-run", "r1")], false),
            (vec![("x-heldout-agent", "w1")], false),
            (vec![], false),
        ] {
            let names = listed(&app, &headers).await;
            let lead = headers.contains(&("x-heldout-run", "r1"))
                && !headers.contains(&("x-heldout-agent", "w1"));
            assert_eq!(names.iter().any(|n| n == "worker_wait"), lead);
            for tool in ["say", "worker_state", "tell_parent", "tell_worker"] {
                assert_eq!(names.iter().any(|n| n == tool), shown, "{tool} {headers:?}");
            }
        }
        app.store.close().await.unwrap();
    }
}
