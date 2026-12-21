use super::*;
use std::{fs, os::unix::fs::PermissionsExt};

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Client {
    _dir: Fixture,
    tx: mpsc::Sender<Action>,
    events: mpsc::UnboundedReceiver<Value>,
    model: String,
}

impl Client {
    async fn start(driver: &str) -> Self {
        let dir = Fixture(env::temp_dir().join(format!("fern-chat-{}", Uuid::new_v4())));
        fs::create_dir(&dir.0).unwrap();
        let exe = dir.0.join(driver);
        fs::write(&exe, include_bytes!("../../../tests/stream-fixture.py")).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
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
            _dir: dir,
            tx,
            events,
            model,
        };
        client.event("ready").await;
        if driver == "codex" {
            assert_eq!(client.event("tools").await["computer"], true);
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
        self.tx
            .send(Action::Send {
                text: text.into(),
                model: self.model.clone(),
                effort: "xhigh".into(),
            })
            .await
            .unwrap();
    }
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
    client.tx.send(Action::Stop).await.unwrap();
    assert_eq!(client.event("done").await["status"], "interrupted");
    client.send("fail").await;
    client.event("sent").await;
    assert_eq!(client.event("done").await["status"], "failed");
    client.send("malformed").await;
    assert_eq!(
        client.event("closed").await["message"],
        "Invalid Codex response."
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
        let mut plan = Value::Null;
        let mut usage = Value::Null;
        let mut chunks = 0;
        loop {
            let event = client.events.recv().await.unwrap();
            match event["type"].as_str() {
                Some("session") => {}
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
            assert_eq!(plan["steps"][1]["status"], "completed");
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
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    assert_eq!(client.event("item").await["item"]["status"], "declined");
    assert_eq!(client.event("progress").await["phase"], "writing");
    client.event("delta").await;
}

#[test]
fn trace_includes_only_reported_display_fields() {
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
