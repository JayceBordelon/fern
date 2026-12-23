use super::*;
use crate::paths::fixtures;
use std::{fs, os::unix::fs::symlink};

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Client {
    dir: Fixture,
    tx: mpsc::Sender<Action>,
    events: mpsc::UnboundedReceiver<Value>,
    model: String,
}

impl Client {
    async fn start(driver: &str) -> Self {
        let dir = Fixture(env::temp_dir().join(format!("fern-chat-{}", Uuid::new_v4())));
        fs::create_dir(&dir.0).unwrap();
        symlink(fixtures::CURRENT, dir.0.join(driver)).unwrap();
        Self::open(driver, dir).await
    }
    /// Open a chat in the folder that an earlier one left behind.
    async fn open(driver: &str, dir: Fixture) -> Self {
        let exe = dir.0.join(driver);
        let tools = Tools {
            codex: Some(exe.clone()),
            claude: Some(exe.clone()),
            agy: Some(exe),
            fern: dir.0.join("fern"),
            path: "/usr/bin:/bin".into(),
        };
        let model = match driver {
            "claude" => "claude-opus-5-5",
            "agy" => "gemini-4-neon",
            _ => "gpt-6.3-astra",
        }
        .to_owned();
        let mut opts = Open {
            driver: driver.into(),
            key: 1,
            model: model.clone(),
            workspace: dir.0.clone(),
            run: None,
            thread: None,
        };
        let run = opts.prepare().unwrap();
        let (tx, rx) = mpsc::channel(5);
        let (out, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let emit = |value| {
                let _ = out.send(value);
            };
            if let Err(e) = run_driver(tools, &opts, &run, rx, &emit).await {
                emit(json!({"type":"closed","message":e}));
            }
        });
        let mut client = Self {
            dir,
            tx,
            events,
            model,
        };
        client.event("ready").await;
        if driver == "codex" {
            // The fixture splits its servers over two pages.
            let tools = client.event("tools").await;
            assert_eq!(tools["computer"], true);
            assert_eq!(tools["servers"]["servers"].as_array().unwrap().len(), 2);
        }
        client
    }
    async fn event(&mut self, kind: &str) -> Value {
        let v = time::timeout(Duration::from_secs(10), self.events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(v["type"], kind, "{v}");
        v
    }
    async fn send(&mut self, text: &str) {
        self.submit(text, Vec::new()).await;
    }
    /// The next event of this kind, with the kinds that came before it.
    async fn until(&mut self, kind: &str) -> (Value, Vec<String>) {
        let mut before = Vec::new();
        loop {
            let v = time::timeout(Duration::from_secs(10), self.events.recv())
                .await
                .unwrap_or_else(|_| panic!("no {kind} after {before:?}"))
                .unwrap();
            if v["type"] == kind {
                return (v, before);
            }
            before.push(v["type"].as_str().unwrap_or_default().to_owned());
        }
    }
    fn compactions(&self) -> String {
        fs::read_to_string(self.dir.0.join("compactions")).unwrap_or_default()
    }
    async fn submit(&mut self, text: &str, images: Vec<String>) {
        self.tx
            .send(Action::Send {
                text: text.into(),
                images,
                model: self.model.clone(),
                effort: "xhigh".into(),
            })
            .await
            .unwrap();
    }
}

fn steer(text: &str, turn: &str, id: &str) -> Action {
    Action::Steer {
        text: text.into(),
        images: Vec::new(),
        turn: turn.into(),
        id: id.into(),
    }
}

pub(super) async fn gone(pid: libc::pid_t) {
    time::timeout(Duration::from_secs(10), async {
        // SAFETY: signal 0 only asks whether the process still exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the process is still running");
}

/// A Codex conversation with the test on the server's side of the wire.
struct Wire {
    server: tokio::io::DuplexStream,
    lines: FramedRead<tokio::io::DuplexStream, LinesCodec>,
    tx: mpsc::Sender<Action>,
    events: mpsc::UnboundedReceiver<Value>,
}

impl Wire {
    async fn open() -> Self {
        let (server, input) = tokio::io::duplex(8192);
        let (out, replies) = tokio::io::duplex(8192);
        let (tx, rx) = mpsc::channel(5);
        let (views, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let opts = Open {
                key: 1,
                driver: "codex".into(),
                model: "gpt-6.3-astra".into(),
                workspace: "/work".into(),
                thread: None,
                run: None,
            };
            let emit = |row| {
                let _ = views.send(row);
            };
            let result = conversation(out, input, &opts, "run", rx, &emit).await;
            emit(json!({"type":"closed","message":format!("{result:?}")}));
        });
        let mut wire = Self {
            server,
            lines: FramedRead::new(replies, LinesCodec::new()),
            tx,
            events,
        };
        assert_eq!(wire.recv().await["method"], "initialize");
        wire.send(json!({"id":1,"result":{}})).await;
        assert_eq!(wire.recv().await["method"], "initialized");
        assert_eq!(wire.recv().await["method"], "thread/start");
        wire.send(json!({"id":2,"result":{"thread":{"id":"t"}}}))
            .await;
        assert_eq!(wire.event().await["type"], "ready");
        assert_eq!(wire.recv().await["method"], "mcpServerStatus/list");
        wire
    }
    async fn send(&mut self, msg: Value) {
        write(&mut self.server, msg).await.unwrap();
    }
    async fn recv(&mut self) -> Value {
        let line = time::timeout(Duration::from_secs(5), self.lines.try_next()).await;
        serde_json::from_str(&line.unwrap().unwrap().unwrap()).unwrap()
    }
    async fn event(&mut self) -> Value {
        let row = time::timeout(Duration::from_secs(5), self.events.recv()).await;
        row.unwrap().unwrap()
    }
    async fn act(&mut self, action: Action) {
        self.tx.send(action).await.unwrap();
    }
    /// Start a turn for the prompt "go".
    async fn turn(&mut self, id: &str) {
        self.act(Action::Send {
            text: "go".into(),
            images: Vec::new(),
            model: "gpt-6.3-astra".into(),
            effort: "xhigh".into(),
        })
        .await;
        let request = self.recv().await;
        assert_eq!(request["method"], "turn/start");
        self.send(json!({"id":request["id"],"result":{"turn":{"id":id}}}))
            .await;
        assert_eq!(self.event().await, json!({"type":"sent","turn":id}));
    }
    async fn finish(&mut self, id: &str, status: &str) {
        self.send(json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":id,"status":status}}}))
            .await;
        assert_eq!(self.event().await["status"], status);
    }
}

#[tokio::test]
async fn concurrent_cua_prompts_keep_their_own_wire_ids() {
    let mut client = Client::start("codex").await;
    client.send("burst").await;
    client.event("sent").await;
    let mut requests = HashSet::new();
    let mut marks = HashSet::new();
    for _ in 0..10 {
        let review = client.event("approval").await;
        requests.insert(review["request"].as_u64().unwrap());
        marks.insert(review["batch"].as_str().unwrap().to_owned());
    }
    assert_eq!(marks.len(), 1);
    assert_eq!(requests.len(), 10);
    for request in requests {
        client
            .tx
            .send(Action::Decide {
                request,
                allow: true,
                choice: Some("once".into()),
                answers: HashMap::new(),
            })
            .await
            .unwrap();
    }
    let mut received = false;
    loop {
        let event = time::timeout(Duration::from_secs(5), client.events.recv())
            .await
            .unwrap()
            .unwrap();
        match event["type"].as_str() {
            Some("item") => received = event["item"]["text"] == "All ten requests answered once.",
            Some("done") => {
                assert_eq!(event["status"], "completed");
                break;
            }
            Some("progress") => (),
            _ => panic!("unexpected response {event}"),
        }
    }
    assert!(received);
}

#[tokio::test]
async fn codex_scoped_approval_interrupt_provider_error_and_malformed_wire() {
    let mut client = Client::start("codex").await;
    for allow in [true, false] {
        client.send("approve").await;
        client.event("sent").await;
        assert_eq!(client.event("progress").await["phase"], "writing");
        let delta = client.event("delta").await;
        assert_eq!(delta["text"], "Checking 🌿");
        let request = client.event("approval").await["request"].as_u64().unwrap();
        for _ in 0..2 {
            client
                .tx
                .send(Action::Decide {
                    request,
                    allow,
                    choice: None,
                    answers: HashMap::new(),
                })
                .await
                .unwrap();
        }
        let item = client.event("item").await;
        assert_eq!(item["item"]["id"], delta["id"]);
        assert_eq!(
            item["item"]["text"],
            if allow {
                "**Fixture accept** 🌿"
            } else {
                "**Fixture decline** 🌿"
            }
        );
        assert_eq!(client.event("done").await["status"], "completed");
    }
    client.send("hold").await;
    client.event("sent").await;
    assert_eq!(client.event("progress").await["phase"], "writing");
    client.event("delta").await;
    client.tx.send(Action::Interrupt).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
    client.send("fail").await;
    client.event("sent").await;
    assert_eq!(client.event("done").await["status"], "failed");
    client.send("malformed").await;
    assert_eq!(
        client.event("closed").await["message"],
        "Invalid Codex response. Orchestrator exit code 0."
    );
}

#[tokio::test]
async fn codex_file_approvals_follow_only_the_live_turn_and_item() {
    let opts = Open {
        key: 1,
        driver: "codex".into(),
        model: "gpt-6.3-astra".into(),
        workspace: "/work".into(),
        thread: None,
        run: None,
    };
    let (tx, rx) = mpsc::channel(5);
    let (views, mut prompts) = mpsc::unbounded_channel();
    let emit = |row: Value| match row["type"].as_str() {
        Some("ready" | "done") => tx
            .try_send(Action::Send {
                text: "edit".into(),
                images: Vec::new(),
                model: opts.model.clone(),
                effort: "xhigh".into(),
            })
            .unwrap(),
        Some("approval" | "resolved") => views.send(row).unwrap(),
        _ => {}
    };
    let (mut server, input) = tokio::io::duplex(8192);
    let (out, replies) = tokio::io::duplex(8192);
    let mut lines = FramedRead::new(replies, LinesCodec::new());
    let mut send = async |msg: Value| write(&mut server, msg).await.unwrap();
    let mut recv = async || -> Value {
        serde_json::from_str(&lines.try_next().await.unwrap().unwrap()).unwrap()
    };
    let start = |id: &str| {
        json!({"method":"item/started","params":{
        "threadId":"t","turnId":"one","item":{"type":"fileChange","status":"inProgress",
        "id":id,"changes":[{"path":id,"kind":{"type":"add"},"diff":"hidden"}]}}})
    };
    let approval = |id: u64, item: &str| {
        json!({"id":id,"method":permissions::EDIT,
        "params":{"threadId":"t","turnId":"one","itemId":item}})
    };
    let script = async {
        send(json!({"id":1,"result":{}})).await;
        send(json!({"id":2,"result":{"thread":{"id":"t"}}})).await;
        for method in [
            "initialize",
            "initialized",
            "thread/start",
            "mcpServerStatus/list",
        ] {
            assert_eq!(recv().await["method"], method);
        }
        let turn = recv().await;
        send(json!({"id":turn["id"],"result":{"turn":{"id":"one"}}})).await;
        for id in ["a", "b", "carry", "duplicate", "duplicate"] {
            send(start(id)).await;
        }
        for (key, value) in [
            ("threadId", json!("other")),
            ("turnId", json!("past")),
            ("turnId", Value::Null),
        ] {
            let mut foreign = start("foreign");
            foreign["params"][key] = value.clone();
            send(foreign).await;
            let mut wrong = approval(1, "a");
            wrong["params"][key] = value;
            send(wrong).await;
            assert_eq!(recv().await["result"]["decision"], "decline");
        }
        let mut conflicting = start("conflict");
        conflicting["params"]["itemId"] = "other".into();
        send(conflicting).await;
        for id in ["foreign", "duplicate", "missing", "conflict"] {
            send(approval(2, id)).await;
            assert_eq!(recv().await["result"]["decision"], "decline");
        }
        send(json!({"method":"item/fileChange/patchUpdated","params":{"threadId":"t",
            "turnId":"one","itemId":"b","changes":[{"path":"b","kind":{"type":"update","movePath":"c"}}]}})).await;
        send(approval(3, "a")).await;
        send(approval(4, "b")).await;
        let a = prompts.recv().await.unwrap();
        let b = prompts.recv().await.unwrap();
        assert_eq!(a["command"], "add a");
        assert_eq!(b["command"], "update b\nmove to c");
        // Completion must withdraw the prompt even without a renderable item.
        send(json!({"method":"item/completed","params":{
            "threadId":"t","turnId":"one","item":{"id":"a"}}}))
        .await;
        assert_eq!(
            prompts.recv().await.unwrap(),
            json!({"type":"resolved","request":a["request"]})
        );
        assert_eq!(
            recv().await,
            json!({"id":3,"result":{"decision":"decline"}})
        );
        for view in [a, b] {
            tx.try_send(Action::Decide {
                request: view["request"].as_u64().unwrap(),
                allow: true,
                choice: None,
                answers: HashMap::new(),
            })
            .unwrap();
        }
        assert_eq!(recv().await, json!({"id":4,"result":{"decision":"accept"}}));
        send(start("a")).await;
        for id in ["a", "b"] {
            send(approval(5, id)).await;
            assert_eq!(recv().await["result"]["decision"], "decline");
        }
        send(start("first")).await;
        send(start("second")).await;
        send(approval(6, "first")).await;
        let first = prompts.recv().await.unwrap();
        send(approval(6, "second")).await;
        assert_eq!(recv().await["result"]["decision"], "decline");
        assert_eq!(
            prompts.recv().await.unwrap(),
            json!({"type":"resolved","request":first["request"]})
        );
        send(json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"one","status":"completed"}}})).await;
        let turn = recv().await;
        assert_eq!(turn["method"], "turn/start");
        send(json!({"id":turn["id"],"result":{"turn":{"id":"two"}}})).await;
        let mut stale = approval(7, "carry");
        stale["params"]["turnId"] = "two".into();
        send(stale).await;
        assert_eq!(recv().await["result"]["decision"], "decline");
    };
    time::timeout(Duration::from_secs(3), async {
        tokio::select! {
            result = conversation(out, input, &opts, "run", rx, &emit) => panic!("{result:?}"),
            () = script => {}
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn an_old_explicit_claude_reports_the_requirement_before_launch() {
    let mut client = Client::start("claude").await;
    let exe = client.dir.0.join("claude");
    fs::remove_file(&exe).unwrap();
    symlink(fixtures::OLD, &exe).unwrap();
    client.model = "claude-opus-5-6".into();
    client.send("start").await;
    let error = client.event("error").await;
    let message = error["message"].as_str().unwrap();
    assert!(!message.starts_with("fern:"), "{message}");
    assert!(message.contains("needs Claude Code 2.1.354 or later"));
    assert!(message.contains("2.1.353"), "{message}");
    assert!(!client.dir.0.join("launched").exists());

    fs::remove_file(&exe).unwrap();
    symlink(fixtures::CURRENT, &exe).unwrap();
    client.send("leave").await;
    client.event("sent").await;
    client.event("session").await;
    client.event("item").await;
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn claude_keeps_the_lead_and_its_background_work_until_chat_close() {
    let mut client = Client::start("claude").await;
    client.send("background").await;
    let first = client.event("sent").await;
    let session = client.event("session").await;
    let row = client.event("item").await;
    let pids = row["item"]["text"].as_str().unwrap();
    assert_eq!(client.event("done").await["status"], "completed");
    client
        .send("<fern source=\"workers\">\nQuestion\n</fern>")
        .await;
    assert_ne!(client.event("sent").await["turn"], first["turn"]);
    assert_eq!(client.event("session").await, session);
    let next = client.event("item").await;
    assert_eq!(next["item"]["text"], pids);
    assert_ne!(next["item"]["id"], row["item"]["id"]);
    assert_eq!(client.event("done").await["status"], "completed");
    drop(client);
    for pid in pids.split_whitespace() {
        gone(pid.parse().unwrap()).await;
    }
}

#[tokio::test]
async fn claude_background_turn_accepts_tools_permissions_and_a_follow_up() {
    let mut client = Client::start("claude").await;
    client.send("notify").await;
    let first = client.event("sent").await;
    let session = client.event("session").await;
    client.event("item").await;
    client.event("done").await;
    let task = client.event("background").await;
    let turn = task["turn"].as_str().unwrap();
    assert_ne!(turn, first["turn"]);
    assert_eq!(client.event("session").await, session);
    let call = client.event("item").await;
    assert_eq!(call["item"]["text"], "mcp__fern__roles_list");
    assert_eq!(client.event("item").await["item"]["status"], "completed");
    let approval = client.event("approval").await;
    client
        .tx
        .send(Action::Decide {
            request: approval["request"].as_u64().unwrap(),
            allow: false,
            choice: None,
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    client.tx.send(steer("more", turn, "s")).await.unwrap();
    assert_eq!(client.event("steered").await, steered("s", turn, true));
    assert_eq!(
        client.event("item").await["item"]["text"],
        "Background answer"
    );
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn stop_during_background_work_never_sends_the_waiting_message() {
    let mut client = Client::start("claude").await;
    client.send("notify").await;
    for event in ["sent", "session", "item", "done"] {
        client.event(event).await;
    }
    client.event("background").await;
    client.send("later").await;
    client.tx.send(Action::Stop).await.unwrap();
    loop {
        let event = time::timeout(Duration::from_secs(5), client.events.recv());
        let event = event.await.unwrap().unwrap();
        if event["type"] == "done" {
            assert_eq!(event["status"], "interrupted");
            assert_eq!(event["continuing"], Value::Null);
            break;
        }
    }
    let quiet = time::timeout(Duration::from_millis(500), client.events.recv()).await;
    assert!(quiet.is_err(), "{quiet:?}");
}

#[tokio::test]
async fn claude_background_output_before_a_user_echo_has_its_own_turn() {
    let mut client = Client::start("claude").await;
    client.send("background").await;
    for event in ["sent", "session", "item", "done"] {
        client.event(event).await;
    }
    client.send("behind").await;
    client.event("session").await;
    let task = client.event("background").await;
    let output = client.event("item").await;
    assert_eq!(output["item"]["text"], "Background answer");
    assert_eq!(client.event("done").await["continuing"], true);
    assert_ne!(client.event("sent").await["turn"], task["turn"]);
    client.event("session").await;
    let answer = client.event("item").await;
    assert_eq!(answer["item"]["text"], "User answer");
    assert_ne!(answer["item"]["id"], output["item"]["id"]);
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn claude_reports_compaction_before_it_confirms_the_message() {
    let mut client = Client::start("claude").await;
    client.send("compact").await;
    client.event("session").await;
    assert_eq!(client.event("progress").await["phase"], "compacting");
    assert_eq!(client.event("progress").await["phase"], "");
    client.event("sent").await;
    assert_eq!(client.event("item").await["item"]["text"], "compact");
    assert_eq!(client.event("done").await["status"], "completed");
    client.send("compact-stop").await;
    assert_eq!(client.event("session").await["type"], "session");
    assert_eq!(client.event("progress").await["phase"], "compacting");
    client.tx.send(Action::Stop).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
}

#[tokio::test]
async fn claude_retries_name_their_reason_after_the_message_is_taken() {
    let mut client = Client::start("claude").await;
    client.send("overload").await;
    client.event("session").await;
    // The model has not answered yet, but Claude has the message.
    client.event("sent").await;
    for attempt in 1..=2 {
        let retry = client.event("progress").await;
        assert_eq!(retry["phase"], "retrying");
        assert_eq!(
            retry["detail"],
            format!("Claude is overloaded. Attempt {attempt} of 10.")
        );
    }
    assert_eq!(client.event("item").await["item"]["text"], "Late answer");
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn a_leftover_task_notice_never_answers_the_message() {
    let mut client = Client::start("claude").await;
    // Once in a new process, once in one that is already running.
    for _ in 0..2 {
        client.send("leftover").await;
        client.event("session").await;
        client.event("session").await;
        client.event("sent").await;
        assert_eq!(client.event("item").await["item"]["text"], "Real answer");
        assert_eq!(client.event("done").await["status"], "completed");
    }
}

#[tokio::test]
async fn claude_commands_that_never_echo_still_finish() {
    let mut client = Client::start("claude").await;
    for _ in 0..2 {
        client.send("/context").await;
        client.event("session").await;
        client.event("sent").await;
        client.event("usage").await;
        assert_eq!(client.event("item").await["item"]["text"], "Context usage");
        assert_eq!(client.event("done").await["status"], "completed");
        client.send("/compact").await;
        assert_eq!(client.event("progress").await["phase"], "compacting");
        assert_eq!(client.event("progress").await["phase"], "");
        client.event("session").await;
        client.event("sent").await;
        client.event("usage").await;
        assert_eq!(client.event("done").await["status"], "completed");
    }
    client.send("/clear").await;
    let session = client.event("session").await;
    assert_eq!(session["id"], "00000000-0000-4000-a000-000000000004");
    client.event("sent").await;
    client.event("usage").await;
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn a_replayed_notice_never_confirms_a_steer() {
    let mut client = Client::start("claude").await;
    client.send("replays").await;
    let turn = client.event("sent").await["turn"].clone();
    let turn = turn.as_str().unwrap();
    client.tx.send(steer("more", turn, "s")).await.unwrap();
    assert_eq!(client.event("item").await["item"]["text"], "First answer");
    client.event("session").await;
    assert_eq!(client.event("done").await["continuing"], true);
    assert_eq!(client.event("sent").await["steer"], "s");
    client.event("session").await;
    assert_eq!(client.event("item").await["item"]["text"], "Second answer");
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn stop_works_while_a_client_never_pauses() {
    let mut client = Client::start("claude").await;
    client.send("flood").await;
    client.event("sent").await;
    client.tx.send(Action::Stop).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
}

// The freeze of 2026-12-22: a long chat compacts for a minute before it answers.
#[tokio::test]
async fn a_long_compaction_is_named_at_once_and_takes_what_arrives() {
    let mut client = Client::start("claude").await;
    client.send("packed chat").await;
    let (sent, before) = client.until("sent").await;
    assert!(before.is_empty(), "{before:?}");
    let turn = sent["turn"].as_str().unwrap().to_owned();
    let (phase, before) = client.until("progress").await;
    assert_eq!(phase["phase"], "compacting");
    assert_eq!(before, ["session"]);
    // A follow-up and a worker relay take the same path into the running turn.
    client
        .tx
        .send(steer("and this", &turn, "follow"))
        .await
        .unwrap();
    let (steered, _) = client.until("steered").await;
    assert_eq!(steered["ok"], true);
    let (item, _) = client.until("item").await;
    assert_eq!(item["item"]["text"], "Answered packed chat + and this");
    assert_eq!(client.until("done").await.0["status"], "completed");
    assert_eq!(client.compactions(), "started\nfinished\n");
}

#[tokio::test]
async fn stop_waits_for_a_compaction_and_a_second_stop_ends_it() {
    let mut client = Client::start("claude").await;
    fs::write(client.dir.0.join("slow"), "").unwrap();
    client.send("packed chat").await;
    assert_eq!(client.until("progress").await.0["phase"], "compacting");
    client.tx.send(Action::Stop).await.unwrap();
    assert_eq!(client.event("stopping").await["after"], "compaction");
    let (done, _) = client.until("done").await;
    assert_eq!(done["status"], "interrupted");
    assert_eq!(client.compactions(), "started\nfinished\n");
    // The same client answers the next message without compacting again.
    client.send("packed again").await;
    assert_eq!(client.until("done").await.0["status"], "completed");
    assert_eq!(client.compactions(), "started\nfinished\n");

    let mut client = Client::start("claude").await;
    fs::write(client.dir.0.join("slow"), "").unwrap();
    client.send("packed chat").await;
    assert_eq!(client.until("progress").await.0["phase"], "compacting");
    let began = time::Instant::now();
    for _ in 0..2 {
        client.tx.send(Action::Stop).await.unwrap();
    }
    client.event("stopping").await;
    assert_eq!(client.event("done").await["status"], "interrupted");
    assert!(began.elapsed() < Duration::from_secs(3));
    // Only then does the next message compact again, and it says so.
    client.send("packed chat").await;
    assert_eq!(client.until("progress").await.0["phase"], "compacting");
    assert_eq!(client.compactions(), "started\nstarted\n");
}

#[tokio::test]
async fn a_full_chat_compacts_between_turns() {
    let mut client = Client::start("claude").await;
    client.send("fill").await;
    assert_eq!(client.until("done").await.0["status"], "completed");
    assert_eq!(client.event("compaction").await["state"], "started");
    assert_eq!(client.event("compaction").await["state"], "done");
    client.send("packed after").await;
    let (done, before) = client.until("done").await;
    assert_eq!(done["status"], "completed");
    assert!(!before.contains(&"compaction".to_owned()), "{before:?}");
    // The chat is small again, so nothing more happens between turns.
    assert!(
        time::timeout(Duration::from_millis(300), client.events.recv())
            .await
            .is_err()
    );
    assert_eq!(client.compactions(), "started\nfinished\n");
}

#[tokio::test]
async fn a_message_waits_behind_a_compaction_between_turns_or_comes_back() {
    let mut client = Client::start("claude").await;
    fs::write(client.dir.0.join("slow"), "").unwrap();
    client.send("fill").await;
    client.until("done").await;
    assert_eq!(client.event("compaction").await["state"], "started");
    // Stop takes the message back and leaves the compaction alone.
    client.send("never mind").await;
    assert_eq!(client.event("progress").await["phase"], "compacting");
    client.tx.send(Action::Stop).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
    client.send("next").await;
    assert_eq!(client.event("progress").await["phase"], "compacting");
    let (sent, before) = client.until("sent").await;
    assert!(!before.contains(&"done".to_owned()), "{before:?}");
    assert!(sent["turn"].is_string());
    let (item, _) = client.until("item").await;
    assert_eq!(item["item"]["text"], "Answered next");
    assert_eq!(client.until("done").await.0["status"], "completed");
    assert_eq!(client.compactions(), "started\nfinished\n");
}

#[tokio::test]
async fn closing_a_chat_ends_its_compaction_and_the_next_one_shows() {
    let mut client = Client::start("claude").await;
    fs::write(client.dir.0.join("slow"), "").unwrap();
    client.send("packed chat").await;
    assert_eq!(client.until("progress").await.0["phase"], "compacting");
    // Closing the chat in the middle leaves no client compacting unseen.
    let ended = |dir: &Fixture| {
        let pid = fs::read_to_string(dir.0.join("pid")).unwrap();
        gone(pid.parse().unwrap())
    };
    let Client { dir, tx, .. } = client;
    drop(tx);
    ended(&dir).await;
    let mut client = Client::open("claude", dir).await;
    fs::remove_file(client.dir.0.join("slow")).unwrap();
    client.send("packed chat").await;
    let (sent, _) = client.until("sent").await;
    assert!(sent["turn"].is_string());
    assert_eq!(client.until("progress").await.0["phase"], "compacting");
    let (item, _) = client.until("item").await;
    assert_eq!(item["item"]["text"], "Answered packed chat");
    assert_eq!(client.until("done").await.0["status"], "completed");
    assert_eq!(client.compactions(), "started\nstarted\nfinished\n");

    // The same holds for the compaction that Fern starts between turns.
    fs::write(client.dir.0.join("slow"), "").unwrap();
    client.send("fill").await;
    client.until("done").await;
    assert_eq!(client.event("compaction").await["state"], "started");
    while client.compactions().matches("started").count() < 3 {
        time::sleep(Duration::from_millis(10)).await;
    }
    let Client { dir, tx, .. } = client;
    drop(tx);
    ended(&dir).await;
    let mut client = Client::open("claude", dir).await;
    fs::remove_file(client.dir.0.join("slow")).unwrap();
    client.send("packed later").await;
    assert_eq!(client.until("progress").await.0["phase"], "compacting");
    assert_eq!(client.until("done").await.0["status"], "completed");
    assert_eq!(
        client.compactions(),
        "started\nstarted\nfinished\nstarted\nstarted\nfinished\n"
    );
}

#[tokio::test]
async fn claude_resumes_the_same_session_on_exit_or_route_change() {
    let mut client = Client::start("claude").await;
    let mut last = None;
    for (text, model, effort) in [
        ("leave", "claude-opus-5-6", "medium"),
        ("resumed", "claude-opus-5-6", "medium"),
        ("resumed", "claude-opus-5-6", "high"),
        ("resumed", "claude-sonnet-5-6", "high"),
    ] {
        client
            .tx
            .send(Action::Send {
                text: text.into(),
                model: model.into(),
                effort: effort.into(),
                images: vec![],
            })
            .await
            .unwrap();
        client.event("sent").await;
        client.event("session").await;
        let row = client.event("item").await;
        let pid = row["item"]["text"].as_str().unwrap().parse().unwrap();
        assert_eq!(client.event("done").await["status"], "completed");
        if let Some(old) = last {
            assert_ne!(old, pid);
            gone(old).await;
        }
        last = Some(pid);
    }
    client.tx.send(Action::Stop).await.unwrap();
    gone(last.unwrap()).await;
}

#[tokio::test]
async fn streamed_harnesses_preserve_turns_and_multibyte_text() {
    for (driver, name) in [("claude", "Claude"), ("agy", "Antigravity")] {
        let mut client = Client::start(driver).await;
        let mut rows = HashMap::<String, String>::new();
        for n in 1..=2 {
            client.send("hello 🌿").await;
            client.event("sent").await;
            client.event("session").await;
            loop {
                let event = time::timeout(Duration::from_secs(10), client.events.recv())
                    .await
                    .unwrap()
                    .unwrap();
                match event["type"].as_str() {
                    Some("progress") => assert_eq!(event["phase"], "writing"),
                    Some("delta") => rows
                        .entry(event["id"].to_string())
                        .or_default()
                        .push_str(event["text"].as_str().unwrap()),
                    Some("item") => {
                        rows.insert(
                            event["item"]["id"].to_string(),
                            event["item"]["text"].as_str().unwrap().to_owned(),
                        );
                    }
                    Some("done") => {
                        assert_eq!(event["status"], "completed");
                        break;
                    }
                    _ => panic!("{event}"),
                }
            }
            assert_eq!(rows.len(), n);
            assert!(
                rows.values()
                    .all(|s| s == &format!("{name} **fixture** 🌿"))
            );
        }
    }
}

// A long lead turn shows its words and calls as they arrive, and stops claiming to think
// while it waits inside the turn.
#[tokio::test]
async fn a_long_claude_turn_shows_text_and_calls_before_it_ends() {
    let mut client = Client::start("claude").await;
    client.send("long").await;
    client.event("sent").await;
    let mut seen = Vec::new();
    loop {
        let event = time::timeout(Duration::from_secs(10), client.events.recv())
            .await
            .unwrap()
            .unwrap();
        let text = |v: &Value| v.as_str().unwrap_or_default().to_owned();
        let label = match event["type"].as_str().unwrap() {
            "delta" => format!("delta {}", text(&event["text"])),
            "item" => format!(
                "item {} {}",
                text(&event["item"]["text"]),
                text(&event["item"]["status"])
            ),
            "progress" => format!("phase {}", text(&event["phase"])),
            other => other.to_owned(),
        };
        let done = event["type"] == "done";
        seen.push((label, time::Instant::now()));
        if done {
            break;
        }
    }
    let end = seen.last().unwrap().1;
    let before = |part: &str| {
        let (_, at) = seen
            .iter()
            .find(|(label, _)| label.contains(part))
            .expect(part);
        end - *at
    };
    // The fixture waits 1.2 s inside the turn. What came before the wait showed before it.
    for part in [
        "phase thinking",
        "delta Starting a worker.",
        "__worker_start inProgress",
        "__worker_start completed",
    ] {
        assert!(
            before(part) >= Duration::from_millis(900),
            "{part} {seen:?}"
        );
    }
    let labels: Vec<_> = seen.iter().map(|(label, _)| label.as_str()).collect();
    let waiting = labels
        .iter()
        .position(|l| *l == "phase ")
        .expect("a finished response clears its phase");
    assert!(
        waiting
            > labels
                .iter()
                .position(|l| l.contains("inProgress"))
                .unwrap()
    );
    assert!(end - seen[waiting].1 >= Duration::from_millis(900));
    assert!(before("delta The worker finished.") < Duration::from_millis(900));
    assert!(!format!("{labels:?}").contains("PRIVATE"));
}

#[test]
fn raw_protocol_and_hidden_reasoning_do_not_cross_the_bridge() {
    assert!(serde_json::from_value::<Action>(json!({"type":"rpc","method":"shell"})).is_err());
    let items = transcript(
        &json!({"turns":[{"items":[{"id":"r","type":"reasoning","text":"hidden"},{"id":"a","type":"agentMessage","text":"safe"}]}]}),
    );
    assert_eq!(
        items,
        vec![json!({"role":"assistant","text":"safe","id":"a"})]
    );
}

#[tokio::test]
async fn demo_from_all_three_clients_reaches_one_final_answer() {
    async fn demo(driver: &str) {
        let mut client = Client::start(driver).await;
        client.send("demo").await;
        client.event("sent").await;
        let mut text = HashMap::<String, String>::new();
        let mut tools = HashMap::<String, String>::new();
        let mut phases = Vec::new();
        let mut details = Vec::new();
        let mut plan = Value::Null;
        let mut usage = Value::Null;
        let mut chunks = 0;
        loop {
            let event = client.events.recv().await.unwrap();
            match event["type"].as_str() {
                Some("session") => {}
                Some("progress") if event["detail"].is_string() => {
                    assert_eq!(tools[&event["id"].to_string()], "inProgress");
                    details.push(event["detail"].clone());
                }
                Some("progress") => phases.push(event["phase"].clone()),
                Some("usage") => usage = event,
                Some("plan") => plan = event,
                Some("delta") => {
                    chunks += 1;
                    text.entry(event["id"].to_string())
                        .or_default()
                        .push_str(event["text"].as_str().unwrap());
                }
                Some("item") => {
                    let item = &event["item"];
                    if item["role"] == "activity" {
                        tools.insert(
                            item["id"].to_string(),
                            item["status"].as_str().unwrap().into(),
                        );
                    } else {
                        text.insert(
                            item["id"].to_string(),
                            item["text"].as_str().unwrap().into(),
                        );
                    }
                }
                Some("done") => {
                    assert_eq!(event["status"], "completed", "{driver}");
                    break;
                }
                _ => panic!("{driver} {event}"),
            }
        }
        assert!(chunks > 10, "{driver}");
        assert_eq!(tools.len(), 2, "{driver}");
        assert!(tools.values().all(|status| status == "completed"));
        assert_eq!(text.len(), 2, "{driver} {text:?}");
        assert_eq!(
            text.values()
                .filter(|s| s.contains("Slug tests passed 🌿") && s.ends_with("No files changed."))
                .count(),
            1
        );
        assert!(phases.contains(&json!("writing")));
        if driver != "agy" {
            assert_eq!(phases[0], "thinking");
        }
        if driver == "codex" {
            assert_eq!(phases[1], "");
            assert_eq!(details, [json!("Reading src/slug.py")]);
            assert_eq!(plan["steps"][1]["status"], "completed");
        } else if driver == "claude" {
            assert_eq!(details, [json!("1s")]);
        }
        assert_eq!(
            usage["input"],
            if driver == "claude" { 1024 } else { 1536 },
            "{driver}"
        );
        assert_eq!(usage["output"], 256, "{driver}");
    }
    time::timeout(Duration::from_secs(25), async {
        tokio::join!(demo("codex"), demo("claude"), demo("agy"));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn retry_exhaustion_does_not_poison_the_next_turn() {
    let mut client = Client::start("codex").await;
    client.send("retry").await;
    client.event("sent").await;
    assert_eq!(client.event("progress").await["phase"], "retrying");
    assert_eq!(client.event("done").await["status"], "failed");
    client.send("review").await;
    client.event("sent").await;
    assert_eq!(
        client.event("item").await["item"]["kind"],
        "commandExecution"
    );
    let request = client.event("approval").await["request"].as_u64().unwrap();
    client
        .tx
        .send(Action::Decide {
            request,
            allow: false,
            choice: None,
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    assert_eq!(client.event("item").await["item"]["status"], "declined");
    assert_eq!(client.event("progress").await["phase"], "writing");
    client.event("delta").await;
}

#[tokio::test]
async fn codex_takes_a_steer_into_the_running_turn() {
    let mut client = Client::start("codex").await;
    client.send("hold").await;
    let turn = client.event("sent").await["turn"].clone();
    let turn = turn.as_str().unwrap();
    client.event("progress").await;
    client.event("delta").await;
    client.tx.send(steer("hold", turn, "s")).await.unwrap();
    assert_eq!(client.event("steered").await, steered("s", turn, true));
    assert_eq!(
        client.event("included").await,
        json!({"type":"included","id":"s","turn":turn})
    );
    client.tx.send(Action::Stop).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
    client.tx.send(steer("hold", turn, "late")).await.unwrap();
    assert_eq!(client.event("steered").await, steered("late", turn, false));
}

#[tokio::test]
async fn codex_echoes_image_only_and_mixed_steers() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    for (id, text) in [("only", ""), ("mixed", "look")] {
        wire.act(Action::Steer {
            text: text.into(),
            turn: "one".into(),
            id: id.into(),
            images: vec!["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==".into()],
        })
        .await;
        let request = wire.recv().await;
        wire.send(json!({"id":request["id"],"result":{"turnId":"one"}}))
            .await;
        assert_eq!(wire.event().await, steered(id, "one", true));
        wire.send(json!({"method":"item/completed","params":{"threadId":"t","turnId":"one",
            "item":{"type":"userMessage","id":id,"clientId":id,"content":request["params"]["input"]}}})).await;
        assert_eq!(
            wire.event().await,
            json!({"type":"included","id":id,"turn":"one"})
        );
    }
}

#[tokio::test]
async fn a_steer_needs_a_matching_acknowledgement_and_never_changes_the_turn() {
    let mut wire = Wire::open().await;
    wire.act(steer("go", "one", "early")).await;
    assert_eq!(wire.event().await, steered("early", "one", false));
    wire.turn("one").await;
    for (text, turn, id) in [("go", "past", "a"), (" ", "one", "b"), ("go", "one", "c d")] {
        wire.act(steer(text, turn, id)).await;
        assert_eq!(wire.event().await, steered(id, turn, false));
    }
    for (mut reply, ok) in [
        (json!({"error":{"code":-32600,"message":"PRIVATE"}}), false),
        (json!({"result":{"turnId":"other"}}), false),
        (json!({"result":{}}), false),
        (json!({"result":{"turnId":"one"}}), true),
    ] {
        wire.act(steer("go", "one", "s")).await;
        let request = wire.recv().await;
        assert_eq!(request["method"], "turn/steer");
        assert_eq!(
            request["params"],
            json!({"threadId":"t","expectedTurnId":"one","clientUserMessageId":"s","input":images::codex("go", &[]).unwrap()})
        );
        // Sending is not an acknowledgement, and the next steer waits for one.
        wire.act(steer("go", "one", "next")).await;
        assert_eq!(wire.event().await, steered("next", "one", false));
        reply["id"] = request["id"].clone();
        wire.send(reply).await;
        assert_eq!(wire.event().await, steered("s", "one", ok));
    }

    let echo = |id: &str| {
        json!({"method":"item/completed","params":{"threadId":"t","turnId":"one","item":{
            "type":"userMessage","id":id,"content":[{"type":"text","text":"go"}]}}})
    };
    // The first echo is the prompt that started the turn, so the same words still wait.
    wire.send(echo("prompt")).await;
    wire.send(
        json!({"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"one",
        "itemId":"m","delta":"x"}}),
    )
    .await;
    assert_eq!(wire.event().await["type"], "progress");
    assert_eq!(wire.event().await["type"], "delta");
    wire.send(echo("steer")).await;
    wire.send(echo("steer")).await;
    assert_eq!(
        wire.event().await,
        json!({"type":"included","id":"s","turn":"one"})
    );
    wire.finish("one", "completed").await;

    // An acknowledgement can trail the turn that accepted the message.
    wire.turn("two").await;
    wire.act(steer("go", "two", "s")).await;
    let request = wire.recv().await;
    wire.finish("two", "completed").await;
    wire.send(json!({"id":request["id"],"result":{"turnId":"two"}}))
        .await;
    assert_eq!(wire.event().await, steered("s", "two", true));
    wire.turn("three").await;
}

#[tokio::test]
async fn an_open_prompt_or_stop_blocks_a_steer() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    wire.send(
        json!({"id":"ask","method":"item/commandExecution/requestApproval","params":{
        "threadId":"t","turnId":"one","itemId":"c","command":"ls"}}),
    )
    .await;
    let request = wire.event().await["request"].as_u64().unwrap();
    wire.act(steer("go", "one", "asked")).await;
    assert_eq!(wire.event().await, steered("asked", "one", false));
    wire.act(Action::Decide {
        request,
        allow: true,
        choice: Some("once".into()),
        answers: HashMap::new(),
    })
    .await;
    // The decision is the next line on the wire, so the refused steer was never sent.
    assert_eq!(
        wire.recv().await,
        json!({"id":"ask","result":{"decision":"accept"}})
    );

    wire.act(steer("go", "one", "late")).await;
    let late = wire.recv().await;
    wire.act(Action::Stop).await;
    assert_eq!(wire.recv().await["method"], "turn/interrupt");
    wire.act(steer("go", "one", "stopped")).await;
    assert_eq!(wire.event().await, steered("stopped", "one", false));
    // This rejection belongs to the steer. It does not mean the interrupt failed.
    wire.send(json!({"id":late["id"],"error":{"code":-32600,"message":"PRIVATE"}}))
        .await;
    assert_eq!(wire.event().await, steered("late", "one", false));
    wire.finish("one", "interrupted").await;
}

#[tokio::test]
async fn open_prompts_have_a_limit_until_one_is_answered_or_a_turn_ends() {
    let mut wire = Wire::open().await;
    // No turn is running, so these stay open until something answers them.
    let prompt = |id: usize| {
        json!({"id":id,"method":"mcpServer/elicitation/request","params":{"threadId":"t",
        "turnId":null,"serverName":"files","mode":"form","message":"Open a window?",
        "requestedSchema":{"type":"object","properties":{}}}})
    };
    let mut requests = Vec::new();
    for id in 0..OPEN_PROMPTS {
        wire.send(prompt(id)).await;
        let view = wire.event().await;
        assert_eq!(view["type"], "approval");
        requests.push(view["request"].as_u64().unwrap());
    }
    wire.send(prompt(OPEN_PROMPTS)).await;
    assert_eq!(wire.event().await["type"], "notice");
    assert_eq!(
        wire.recv().await,
        json!({"id":OPEN_PROMPTS,"result":{"action":"decline","content":null,"_meta":null}})
    );
    wire.send(
        json!({"id":"q","method":"item/tool/requestUserInput","params":{"threadId":"t",
        "questions":[{"id":"a"}]}}),
    )
    .await;
    assert_eq!(wire.recv().await, json!({"id":"q","result":{"answers":{}}}));
    assert_eq!(wire.event().await["type"], "notice");

    // The open prompts keep their own answers, and each answer makes room for one more.
    wire.act(Action::Decide {
        request: requests[0],
        allow: true,
        choice: Some("once".into()),
        answers: HashMap::new(),
    })
    .await;
    assert_eq!(
        wire.recv().await,
        json!({"id":0,"result":{"action":"accept","content":{},"_meta":null}})
    );
    wire.send(prompt(OPEN_PROMPTS)).await;
    assert_eq!(wire.event().await["type"], "approval");

    wire.turn("one").await;
    wire.finish("one", "completed").await;
    wire.send(prompt(OPEN_PROMPTS + 1)).await;
    assert_eq!(wire.event().await["type"], "approval");
}

#[tokio::test]
async fn a_question_fern_cannot_show_is_answered_and_explained() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    for questions in [
        Value::Null,
        json!([]),
        json!([{"id":"a","question":"Password?","isSecret":true}]),
        json!([{"question":"No ID"}]),
    ] {
        wire.send(
            json!({"id":"q","method":"item/tool/requestUserInput","params":{
            "threadId":"t","turnId":"one","questions":questions}}),
        )
        .await;
        assert_eq!(
            wire.recv().await,
            json!({"id":"q","result":{"answers":{}}}),
            "{questions}"
        );
        let notice = wire.event().await;
        assert_eq!(notice["type"], "notice");
        assert_eq!(notice["approval"], true);
        assert!(notice["message"].as_str().unwrap().contains("question"));
    }
    wire.finish("one", "completed").await;
}

#[tokio::test(start_paused = true)]
async fn a_silent_client_is_reported_once_until_it_speaks() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    let started = time::Instant::now();
    let silent = time::timeout(Duration::from_secs(90), wire.events.recv()).await;
    assert_eq!(
        silent.unwrap().unwrap(),
        json!({"type":"quiet","seconds":60})
    );
    assert_eq!(started.elapsed().as_secs(), 60);
    let again = time::timeout(Duration::from_secs(300), wire.events.recv()).await;
    assert!(again.is_err(), "{again:?}");
    wire.send(json!({"method":"noise","params":{}})).await;
    assert_eq!(wire.event().await, json!({"type":"quiet","seconds":0}));
    wire.finish("one", "completed").await;
    // An idle chat is not silent.
    let idle = time::timeout(Duration::from_secs(300), wire.events.recv()).await;
    assert!(idle.is_err(), "{idle:?}");
}

#[test]
fn server_pages_join_until_the_list_ends_repeats_or_runs_too_long() {
    let page = |name: &str, cursor: Value| json!({"result":{"data":[{"name":name,"tools":{"js":{}}}],"nextCursor":cursor}});
    let failed = json!({"error":{"code":-32600,"message":"PRIVATE"}});
    for (pages, names, computer, complete) in [
        (
            vec![page("fern", json!("a")), page("cua_repl", Value::Null)],
            json!(["fern", "cua_repl"]),
            true,
            true,
        ),
        (
            vec![page("fern", json!("a")), page("files", json!("a"))],
            json!(["fern", "files"]),
            false,
            false,
        ),
        (
            vec![page("cua_repl", json!("a")), failed.clone()],
            json!(["cua_repl"]),
            true,
            false,
        ),
        (vec![failed], json!([]), false, false),
    ] {
        let mut servers = Servers::default();
        let (last, earlier) = pages.split_last().unwrap();
        for reply in earlier {
            assert_eq!(servers.page(reply).as_deref(), Some("a"));
        }
        assert!(servers.page(last).is_none());
        let event = servers.event();
        let list = event["servers"]["servers"].as_array().unwrap();
        let listed: Vec<_> = list.iter().map(|s| s["name"].clone()).collect();
        assert_eq!(json!(listed), names);
        assert_eq!(event["type"], "tools");
        assert_eq!(event["computer"], computer, "{names}");
        assert_eq!(event["servers"]["complete"], complete, "{names}");
        assert!(!event.to_string().contains("PRIVATE"));
    }

    let mut endless = Servers::default();
    let count = (1..)
        .take_while(|n| endless.page(&page("a", json!(n.to_string()))).is_some())
        .count();
    assert_eq!(count, SERVER_PAGES - 1);
    let mut wide = Servers::default();
    let rows = vec![json!({"name":"a"}); SERVER_ROWS + 1];
    assert!(
        wide.page(&json!({"result":{"data":rows,"nextCursor":"a"}}))
            .is_none()
    );
    assert_eq!(wide.data.as_array().unwrap().len(), SERVER_ROWS);
    for servers in [endless, wide] {
        assert_eq!(servers.event()["servers"]["complete"], false);
    }
}

#[test]
fn a_session_choice_needs_an_offer_and_a_refusal_always_wins() {
    let message = json!({"id":7,"method":"item/commandExecution/requestApproval","params":{
        "command":"ls","availableDecisions":["accept","acceptForSession","decline"]}});
    for (allow, choice, decision) in [
        (true, None, "accept"),
        (false, None, "decline"),
        (true, Some("once"), "accept"),
        (true, Some("session"), "acceptForSession"),
        (true, Some("deny"), "decline"),
        (true, Some("always"), "decline"),
        (false, Some("session"), "decline"),
    ] {
        let mut pending = HashMap::from([(1, Pending::Approval(message.clone(), None))]);
        let action = Action::Decide {
            request: 1,
            allow,
            choice: choice.map(str::to_owned),
            answers: HashMap::new(),
        };
        assert_eq!(
            answer(action, &mut pending),
            Some(json!({"id":7,"result":{"decision":decision}})),
            "{allow} {choice:?}"
        );
        assert!(pending.is_empty());
    }
}

#[tokio::test]
async fn claude_approvals_hide_raw_arguments_and_allow_a_single_use() {
    let mut client = Client::start("claude").await;
    for (allow, choice, behavior) in [
        (true, None, "allow"),
        (true, Some("once"), "allow"),
        (true, Some("session"), "deny"),
        (false, Some("once"), "deny"),
    ] {
        client.send("approve").await;
        client.event("sent").await;
        client.event("session").await;
        // A hidden argument and a reused request ID are declined without asking.
        client.event("notice").await;
        let reused = client.event("approval").await["request"].clone();
        assert_eq!(client.event("resolved").await["request"], reused);
        client.event("notice").await;
        let prompt = client.event("approval").await;
        assert_eq!(prompt["command"], "python3 -m unittest tests.test_slug");
        assert!(!prompt.to_string().contains("PRIVATE"));
        for request in [&reused, &prompt["request"]] {
            client
                .tx
                .send(Action::Decide {
                    request: request.as_u64().unwrap(),
                    allow,
                    choice: choice.map(str::to_owned),
                    answers: HashMap::new(),
                })
                .await
                .unwrap();
        }
        assert_eq!(
            client.event("item").await["item"]["text"],
            format!("Fixture {behavior}")
        );
        assert_eq!(client.event("done").await["status"], "completed");
    }
}

#[tokio::test]
async fn claude_questions_bind_answers_to_the_original_request_and_question_text() {
    let mut client = Client::start("claude").await;
    client.send("questions").await;
    client.event("sent").await;
    client.event("session").await;
    let first = client.event("questions").await;
    assert_eq!(client.event("resolved").await["request"], first["request"]);
    let view = client.event("questions").await;
    assert_eq!(view["claude"], true);
    assert!(!view.to_string().contains("PRIVATE"));
    assert_eq!(view["questions"][0]["multiSelect"], false);
    assert_eq!(view["questions"][1]["multiSelect"], true);
    assert_eq!(view["questions"][0]["options"][0]["description"], "Stable");
    assert_eq!(view["questions"][0]["header"], "Branch");
    assert_eq!(
        view["questions"][0]["options"][0]["preview"],
        "git switch main"
    );
    let request = view["request"].as_u64().unwrap();
    // A generic approval or a stale answer cannot grant this request.
    client
        .tx
        .send(Action::Decide {
            request,
            allow: true,
            choice: None,
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    for token in [first["request"].as_u64().unwrap(), request, request] {
        client
            .tx
            .send(Action::Respond {
                request: token,
                answers: HashMap::from([
                    ("0".into(), "release".into()),
                    ("1".into(), "Tests, Lint".into()),
                ]),
            })
            .await
            .unwrap();
    }
    let partial = client.event("questions").await;
    client
        .tx
        .send(Action::Respond {
            request: partial["request"].as_u64().unwrap(),
            answers: HashMap::from([("1".into(), "Lint".into())]),
        })
        .await
        .unwrap();
    let skip = client.event("questions").await;
    client
        .tx
        .send(Action::Respond {
            request: skip["request"].as_u64().unwrap(),
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    let fallback = client.event("item").await;
    let text = fallback["item"]["text"].as_str().unwrap();
    assert!(text.contains("Which branch?") && text.contains("Main") && text.contains("Next"));
    assert!(!text.contains("PRIVATE"));
    assert_eq!(client.event("item").await["item"]["text"], "Answered");
    assert_eq!(client.event("done").await["status"], "completed");
}

#[test]
fn diagnostics_ignore_stderr_when_classifying_the_failure() {
    assert_eq!(
        failure_code("Chat disconnected.\nInvalid response timed out"),
        ("transport", "connection_closed")
    );
}

#[tokio::test]
async fn a_running_codex_reports_only_the_failed_turns_stderr() {
    let mut client = Client::start("codex").await;
    client.send("diagnostic").await;
    client.event("sent").await;
    client.event("usage").await;
    let failure = client.event("done").await;
    assert_eq!(failure["accepted"], true);
    let message = failure["message"].as_str().unwrap();
    assert!(message.contains("Model unavailable") && !message.contains("PRIVATE"));
    client.send("fail").await;
    client.event("sent").await;
    assert_eq!(client.event("done").await["message"], "Fixture turn failed");
}

#[tokio::test]
async fn failed_leads_report_exit_code_and_only_a_redacted_stderr_tail() {
    for driver in ["claude", "agy", "codex"] {
        let mut client = Client::start(driver).await;
        client.send("crash").await;
        client.event("sent").await;
        let end = if driver == "codex" {
            client.event("closed").await
        } else {
            client.event("session").await;
            if driver == "claude" {
                let usage = client.event("usage").await;
                assert_eq!(usage["input"], 0);
                assert_eq!(usage["output"], 0);
            }
            let end = client.event("done").await;
            assert_eq!(end["status"], "failed");
            end
        };
        let reason = end["message"].as_str().unwrap();
        assert!(reason.contains("exit code 17") && reason.contains("Sign-in failed"));
        assert!(!reason.contains("PRIVATE") && !reason.contains("old detail"));
        assert!(reason.len() < 4600);
    }
}

#[tokio::test]
async fn a_failed_claude_steer_write_never_confirms_delivery() {
    let mut client = Client::start("claude").await;
    client.send("closed-input").await;
    let sent = client.event("sent").await;
    client.event("session").await;
    client
        .tx
        .send(steer("more", sent["turn"].as_str().unwrap(), "s"))
        .await
        .unwrap();
    let reason = client.event("closed").await;
    assert_eq!(reason["message"], "Claude could not receive the follow-up.");
}

#[tokio::test]
async fn a_claude_interrupt_queued_with_the_prompt_uses_the_control_request() {
    let mut client = Client::start("claude").await;
    client.send("late-interrupt").await;
    client.tx.send(Action::Interrupt).await.unwrap();
    client.event("sent").await;
    client.event("session").await;
    assert_eq!(client.event("item").await["item"]["text"], "Already done");
    client.event("usage").await;
    assert_eq!(client.event("done").await["status"], "completed");
    client.send("instead").await;
    client.event("sent").await;
    assert_eq!(
        client.event("item").await["item"]["text"],
        "Replaced in place"
    );
}

#[tokio::test]
async fn a_rejected_interrupt_keeps_the_claude_turn_and_process_alive() {
    let mut client = Client::start("claude").await;
    client.send("reject-interrupt").await;
    client.event("sent").await;
    client.event("session").await;
    client.tx.send(Action::Interrupt).await.unwrap();
    client.event("interrupt_failed").await;
    let pid = client.event("item").await["item"]["text"].clone();
    assert_eq!(client.event("done").await["status"], "completed");
    client.send("leave").await;
    client.event("sent").await;
    client.event("session").await;
    assert_eq!(client.event("item").await["item"]["text"], pid);
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn claude_echoes_a_steer_and_reads_the_interrupt_result_before_the_next_turn() {
    let mut client = Client::start("claude").await;
    client.send("steer").await;
    let sent = client.event("sent").await;
    let turn = sent["turn"].as_str().unwrap();
    let session = client.event("session").await;
    client.tx.send(steer("more", turn, "s")).await.unwrap();
    assert_eq!(client.event("steered").await, steered("s", turn, true));
    assert_eq!(client.event("item").await["item"]["text"], "Steered");
    client.tx.send(Action::Interrupt).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
    client.send("instead").await;
    assert_ne!(client.event("sent").await["turn"], turn);
    assert_eq!(
        client.event("item").await["item"]["text"],
        "Replaced in place"
    );
    assert_eq!(client.event("session").await, session);
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn a_claude_steer_during_the_final_answer_gets_its_own_turn_and_result() {
    let mut client = Client::start("claude").await;
    client.send("late-steer").await;
    let first = client.event("sent").await;
    let session = client.event("session").await;
    let answer = client.event("item").await;
    assert_eq!(answer["item"]["text"], "First answer");
    client
        .tx
        .send(steer("more", first["turn"].as_str().unwrap(), "s"))
        .await
        .unwrap();
    assert_eq!(client.event("usage").await["input"], 4);
    assert_eq!(client.event("done").await["continuing"], true);
    let next = client.event("sent").await;
    assert_ne!(next["turn"], first["turn"]);
    assert_eq!(next["steer"], "s");
    assert_eq!(client.event("session").await, session);
    let reply = client.event("item").await;
    assert_eq!(reply["item"]["text"], "Second answer");
    assert_ne!(reply["item"]["id"], answer["item"]["id"]);
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn interrupt_drains_a_queued_claude_steer_before_sending_the_replacement() {
    let mut client = Client::start("claude").await;
    client.send("queued-interrupt").await;
    let first = client.event("sent").await;
    client.event("session").await;
    client
        .tx
        .send(steer("more", first["turn"].as_str().unwrap(), "s"))
        .await
        .unwrap();
    client.tx.send(Action::Interrupt).await.unwrap();
    let end = client.event("done").await;
    assert_eq!(end["status"], "interrupted");
    assert_eq!(end["continuing"], true);
    assert_eq!(client.event("sent").await["steer"], "s");
    client.event("session").await;
    // This new turn outlasts the previous interrupt's ten-second deadline.
    let reply = time::timeout(Duration::from_secs(16), client.events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply["item"]["text"], "Queued answer", "{reply}");
    assert_eq!(client.event("done").await["status"], "completed");
    client.send("instead").await;
    assert!(client.event("sent").await["steer"].is_null());
    assert_eq!(
        client.event("item").await["item"]["text"],
        "Replaced in place"
    );
    client.event("session").await;
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn overlapping_send_is_visible_and_does_not_interrupt_a_claude_turn() {
    let mut client = Client::start("claude").await;
    client.send("late-interrupt").await;
    client.event("sent").await;
    client.event("session").await;
    client.send("extra").await;
    let notice = client.event("notice").await;
    assert!(notice["message"].as_str().unwrap().contains("not sent"));
    client.tx.send(Action::Interrupt).await.unwrap();
    client.event("item").await;
    client.event("usage").await;
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn a_late_interrupt_preserves_the_final_answer_and_usage() {
    let mut client = Client::start("claude").await;
    client.send("late-interrupt").await;
    client.event("sent").await;
    client.event("session").await;
    client.tx.send(Action::Interrupt).await.unwrap();
    assert_eq!(client.event("item").await["item"]["text"], "Already done");
    assert_eq!(
        client.event("usage").await,
        json!({"type":"usage","input":11,"output":2})
    );
    assert_eq!(client.event("done").await["status"], "completed");
    client.send("instead").await;
    client.event("sent").await;
    assert_eq!(
        client.event("item").await["item"]["text"],
        "Replaced in place"
    );
    client.event("session").await;
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn claude_reports_the_api_error_with_the_results_usage() {
    let mut client = Client::start("claude").await;
    client.send("api-failure").await;
    client.event("sent").await;
    client.event("session").await;
    assert_eq!(client.event("usage").await["input"], 0);
    let failure = client.event("done").await;
    assert_eq!(failure["status"], "failed");
    let message = failure["message"].as_str().unwrap();
    assert!(message.contains("Model retired.") && !message.contains("PRIVATE"));
}

#[tokio::test]
async fn a_claude_stream_that_closes_on_interrupt_resumes_by_id() {
    let mut client = Client::start("claude").await;
    client.send("interrupt-closed").await;
    client.event("sent").await;
    let session = client.event("session").await;
    client.tx.send(Action::Interrupt).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
    client.send("instead").await;
    client.event("sent").await;
    assert_eq!(client.event("session").await, session);
    assert_eq!(client.event("item").await["item"]["text"], "Resumed");
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn stopping_a_streamed_turn_ends_its_tools_and_keeps_the_session() {
    for driver in ["claude", "agy"] {
        let mut client = Client::start(driver).await;
        client.send("hold").await;
        let turn = client.event("sent").await["turn"].clone();
        let turn = turn.as_str().unwrap();
        let session = client.event("session").await;
        client.event("progress").await;
        let tool = client.event("delta").await["text"].clone();
        client.tx.send(steer("more", "past", "s")).await.unwrap();
        assert_eq!(client.event("steered").await, steered("s", "past", false));
        if driver == "agy" {
            client.tx.send(steer("more", turn, "s")).await.unwrap();
            assert_eq!(client.event("steered").await, steered("s", turn, false));
        }
        client
            .tx
            .send(if driver == "agy" {
                Action::Interrupt
            } else {
                Action::Stop
            })
            .await
            .unwrap();
        assert_eq!(client.event("done").await["status"], "interrupted");
        gone(tool.as_str().unwrap().parse().unwrap()).await;
        client
            .send(if driver == "agy" {
                "instead"
            } else {
                "hello 🌿"
            })
            .await;
        client.event("sent").await;
        assert_eq!(client.event("session").await, session);
    }
}

#[tokio::test]
async fn an_image_can_go_alone_and_never_comes_back() {
    let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==".to_owned();
    for driver in ["codex", "claude"] {
        let mut client = Client::start(driver).await;
        client.submit("", vec![png.clone()]).await;
        let mut seen = String::new();
        while !seen.contains(r#""type":"done""#) {
            let row = time::timeout(Duration::from_secs(10), client.events.recv()).await;
            seen += &row.unwrap().unwrap().to_string();
        }
        assert!(seen.contains("Saw 1 image"), "{seen}");
        assert!(!seen.contains("iVBOR"), "{driver}");
    }
    let mut client = Client::start("agy").await;
    client.submit("look", vec![png]).await;
    let refused = client.event("error").await.to_string();
    assert!(refused.contains("cannot receive images") && !refused.contains("iVBOR"));
    client.send("hello 🌿").await;
    client.event("sent").await;
}

#[test]
fn actions_keep_their_old_shapes_and_never_print_their_contents() {
    for (action, valid) in [
        (
            json!({"type":"send","text":"PRIVATE","model":"m","effort":"low"}),
            true,
        ),
        (
            json!({"type":"send","text":"","images":["data:PRIVATE"],"model":"m","effort":"low"}),
            true,
        ),
        (
            json!({"type":"steer","text":"PRIVATE","turn":"t","id":"s"}),
            true,
        ),
        (json!({"type":"steer","text":"PRIVATE","id":"s"}), false),
        (json!({"type":"decide","request":1,"allow":true}), true),
        (
            json!({"type":"decide","request":1,"allow":true,"choice":"session"}),
            true,
        ),
        (
            json!({"type":"decide","request":1,"allow":true,"scope":"session"}),
            false,
        ),
    ] {
        let parsed = serde_json::from_value::<Action>(action.clone());
        assert_eq!(parsed.is_ok(), valid, "{action}");
        assert!(!format!("{parsed:?}").contains("PRIVATE"));
    }
}

#[test]
fn trace_includes_only_reported_display_fields() {
    let user = display_item(&json!({"type":"userMessage","id":"0","content":[
        {"type":"image","url":"data:PRIVATE"},{"type":"localImage","path":"/PRIVATE"},
        {"type":"text","text":"Compare"}]}))
    .unwrap();
    assert_eq!(user["text"], "[Image]\n[Image]\nCompare");
    let command = display_item(
        &json!({"type":"commandExecution","id":"1","command":"cargo test",
        "aggregatedOutput":"PRIVATE","durationMs":0,"exitCode":-1}),
    )
    .unwrap();
    assert_eq!(command["exitCode"], -1);
    assert_eq!(command["durationMs"], 0);
    assert!(!command.to_string().contains("PRIVATE"));
    let read = display_item(
        &json!({"type":"mcpToolCall","id":"2","server":"workspace","tool":"read_file",
        "arguments":{"path":"src/main.rs","token":"PRIVATE"},"durationMs":-1,"exitCode":42}),
    )
    .unwrap();
    assert_eq!(read["target"], "src/main.rs");
    assert!(read["durationMs"].is_null() && read["exitCode"].is_null());
    assert!(!read.to_string().contains("PRIVATE"));
    assert!(file_target("Bash", &json!({"path":"PRIVATE"})).is_none());
    assert!(file_target("Read", &json!({"path":"src/\nspoof"})).is_none());
}

#[test]
fn sub_agent_activity_displays_path_and_reported_model_only() {
    let row = display_item(
        &json!({"id":"sub","type":"subAgentActivity","kind":"started",
        "agentPath":"/root/test","model":"gpt-6.3-astra","reasoning":"PRIVATE"}),
    )
    .unwrap();
    assert_eq!(row["worker"], "/root/test");
    assert!(row["model"].is_string());
    assert!(!row.to_string().contains("PRIVATE"));
}

#[test]
fn approval_labels_use_available_handoff_models_and_efforts() {
    let labels = handoff_labels();
    for (client, provider, (model, effort)) in [
        ("claude", "Claude", CLAUDE_HANDOFF),
        ("codex", "Codex", CODEX_HANDOFF),
    ] {
        let route = models().into_iter().find(|m| m["id"] == model).unwrap();
        assert_eq!(route["harness"], client);
        let levels = route["efforts"].as_array().unwrap();
        assert!(levels.iter().any(|e| e == effort));
        let name = route["name"].as_str().unwrap();
        assert_eq!(labels[client], format!("{provider} {name} · {effort}"));
    }
}

#[tokio::test]
async fn each_driver_can_propose_a_handoff_but_never_grant_one() {
    for driver in ["codex", "claude", "agy"] {
        let mut chat = Client::start(driver).await;
        let mut desk = fern::handoff::Desk::new(driver);
        chat.send("connector").await;
        let mut seen = 0;
        loop {
            let row = time::timeout(Duration::from_secs(10), chat.events.recv())
                .await
                .unwrap()
                .unwrap();
            match row["type"].as_str().unwrap() {
                "handoff_request" => {
                    let events = desk.observe(&row["source"]);
                    assert_eq!(events.len(), 1, "{driver} {row}");
                    let event = &events[0];
                    assert_eq!(event["state"], "ask");
                    assert_eq!(event["resource"], "abc");
                    let id = event["request"].as_u64().unwrap();
                    assert!(desk.approve(id, driver).is_err());
                    assert_eq!(desk.decline(id).unwrap()["status"], "not_run");
                    assert!(desk.approve(id, "codex").is_err());
                    seen += 1;
                }
                "done" => break,
                "closed" | "error" | "approval" => panic!("{driver} {row}"),
                _ => {}
            }
        }
        assert_eq!(seen, 1, "{driver}");
    }
}

#[tokio::test]
async fn claude_preapproves_only_the_fern_server_for_worker_messages() {
    let mut client = Client::start("claude").await;
    client.send("worker-tools").await;
    client.event("sent").await;
    client.event("session").await;
    assert_eq!(client.event("item").await["item"]["text"], "Sent");
    assert_eq!(client.event("done").await["status"], "completed");
}

#[test]
fn worker_envelopes_never_enter_resumed_prompts() {
    let user = |id: &str, text: &str| json!({"id":id,"type":"userMessage","content":[{"type":"text","text":text}]});
    let items = transcript(&json!({"turns":[{"id":"t","items":[
        user("a", "<fern source=\"workers\">\nQuestion #1\n</fern>"),
        user("b", "Explain <fern source=\"workers\">"),
        {"id":"c","type":"agentMessage","text":"The answer"}
    ]}]}));
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], "b");
    assert_eq!(items[1]["role"], "assistant");
}

#[tokio::test]
async fn agy_cannot_confirm_delivery_before_it_opens_the_session() {
    let mut client = Client::start("agy").await;
    client.send("refused").await;
    assert_eq!(client.event("done").await["status"], "failed");
}

#[test]
fn a_full_question_fits_without_raising_the_user_draft_limit() {
    let text = "🌿".repeat(50000);
    let relay = format!("<fern source=\"workers\">\n{text}\n</fern>");
    assert!(input_fits(&relay, &[]));
    assert!(!input_fits(&text, &[]));
    assert!(!input_fits(&relay, &["picture".into()]));
}

#[tokio::test]
async fn all_drivers_show_a_valid_request_once() {
    for driver in ["codex", "claude", "agy"] {
        let mut chat = Client::start(driver).await;
        chat.send("show").await;
        let mut requests = Vec::new();
        loop {
            let row = time::timeout(Duration::from_secs(10), chat.events.recv())
                .await
                .unwrap()
                .unwrap();
            match row["type"].as_str().unwrap() {
                "view_request" => requests.push(row["request"].clone()),
                "done" => break,
                "closed" | "error" | "approval" => panic!("{driver} {row}"),
                _ => {}
            }
        }
        assert_eq!(
            requests,
            [json!({"agent":"w2","path":"src/main.rs","view":"file","line":5,"endLine":9})],
            "{driver}"
        );
    }
}

#[test]
fn replay_and_subagents_cannot_show_a_file() {
    let item = json!({"id":"old","type":"mcpToolCall","status":"completed","server":"fern","tool":"show","arguments":{"path":"old.md"}});
    let history = transcript(&json!({"turns":[{"id":"t","items":[item]}]}));
    assert!(history.iter().all(|row| row["type"] != "view_request"));
    let mut calls = show::Calls::default();
    let unexpected = |row| panic!("Unexpected request {row}");
    let mut row = json!({"type":"assistant","isReplay":true,"message":{"content":[
        {"id":"old","type":"tool_use","name":fern::view::TOOL,"input":{"path":"old.md"}}]}});
    calls.observe("claude", None, &row, &unexpected);
    row["isReplay"] = false.into();
    row["parent_tool_use_id"] = "agent".into();
    calls.observe("claude", None, &row, &unexpected);
    show::completed(
        &json!({"type":"mcpToolCall","status":"failed","server":"fern","tool":"show","arguments":{"path":"old.md"}}),
        &unexpected,
    );
}

#[tokio::test]
async fn viewer_rejects_foreign_runs_and_stale_chat_keys() {
    let (tx, _rx) = mpsc::channel(1);
    let workspace = env::current_dir().unwrap();
    let chat = Chat(Mutex::new(Some(Session {
        run: "run-a".into(),
        key: 3,
        scope: String::new(),
        desk: std::sync::Arc::new(std::sync::Mutex::new(fern::handoff::Desk::new("codex"))),
        capture: None,
        workspace: workspace.clone(),
        tx,
        task: tokio::spawn(async {}),
    })));
    assert!(chat.workspace("run-b", Some(3)).await.is_err());
    assert!(chat.workspace("run-a", Some(2)).await.is_err());
    assert_eq!(
        chat.workspace("run-a", None).await.unwrap(),
        Some(workspace)
    );
    chat.shutdown().await;
    assert!(chat.workspace("run-a", None).await.is_err());
}
