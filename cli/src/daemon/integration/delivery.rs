//! Run the real monitor and tool path with private executables, without ports.
use super::*;
use tokio::time::{sleep, timeout};

pub(super) const QUEUED: &str = r#"#!/bin/sh
case "$1" in
  login) exit 0 ;;
  usage) echo '{"command":{"data":{"groups":[]}}}'; exit ;;
  app-server)
    read -r init
    echo '{"id":1,"result":{}}'
    read -r initialized
    read -r query
    echo '{"id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":20}}}}'
    exit ;;
esac
case "$0" in
  *codex)
    for record; do :; done
    echo '{"type":"thread.started","thread_id":"thread"}'
    ;;
  *)
    IFS= read -r record || exit 2
    echo '{"event":"init","conversation_id":"thread"}'
    ;;
esac
case "$*" in
  *"resume "*"thread"*|*"--conversation thread"*)
    printf '%s\n' "$record" > "$FERN_AGENT.resume"
    reply=resumed ;;
  *)
    while [ ! -f release ]; do /bin/sleep 0.02; done
    reply=initial ;;
esac
case "$0" in
  *codex) echo '{"type":"item.completed","item":{"type":"agent_message","text":"'"$reply"'"}}' ;;
  *) echo '{"event":"result","result":{"status":"SUCCESS","response":"'"$reply"'"}}' ;;
esac
"#;

fn isolated_here(test: &str) -> bool {
    if env::var("FERN_ISOLATED").as_deref() != Ok("1") {
        isolated(&format!("daemon::integration::delivery::{test}"));
        return false;
    }
    assert_eq!(env::var_os("PATH"), env::var_os("FERN_HOME"));
    true
}

async fn fixture() -> App {
    Daemon::new(
        Store::open(":memory:".as_ref()).await.unwrap(),
        HashMap::new(),
        None,
    )
}

async fn tool(app: &App, name: &str, args: Value) -> Value {
    invoke(app, Some("r"), None, name, &args).await.unwrap()
}

async fn start(app: &App, model: &str, prompt: &str) -> String {
    tool(
        app,
        "worker_start",
        json!({"title":prompt,"prompt":prompt,"model":model,"task":"implement"}),
    )
    .await["worker"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn wait(app: &App) -> Vec<Value> {
    let batch = tool(app, "worker_wait", json!({"timeout_s":5})).await;
    assert_ne!(batch, json!([]), "timed out: {:?}", app.workers.list());
    let rows = batch.as_array().unwrap().clone();
    let through = rows.last().unwrap()["seq"].as_i64().unwrap();
    app.store
        .ack_messages("r".into(), through, now_ms())
        .await
        .unwrap();
    rows
}

#[tokio::test]
async fn claude_delivery() {
    if !isolated_here("claude_delivery") {
        return;
    }
    let app = fixture().await;
    let model = "claude-sonnet-5-5";
    let id = start(&app, model, "interactive").await;
    let other = start(&app, model, "interactive two").await;
    let tell = |who, args: Value| {
        let app = app.clone();
        async move { invoke(&app, Some("r"), Some(who), "tell_lead", &args).await }
    };
    for args in [
        json!({"kind":"done","text":"done"}),
        json!({"kind":"note","text":" "}),
        json!({"kind":"note","text":"x","from":"w2"}),
    ] {
        assert!(tell("w1", args).await.is_err());
    }
    tell("w1", json!({"kind":"note","text":"ready"}))
        .await
        .unwrap();
    let question = tell("w1", json!({"kind":"question","text":"choose"}))
        .await
        .unwrap();
    let batch = wait(&app).await;
    assert_eq!(batch.len(), 2);
    assert_eq!(batch[1]["seq"], question["seq"]);
    for invalid in [
        json!({"worker":other,"message":"no","re":question["seq"]}),
        json!({"worker":id,"message":"no","re":-1}),
        json!({"worker":id,"message":"no","re":batch[0]["seq"]}),
    ] {
        assert!(
            invoke(&app, Some("r"), None, "worker_send", &invalid)
                .await
                .is_err()
        );
    }
    let answer = tool(
        &app,
        "worker_send",
        json!({"worker":id,"message":"yes\nnow","re":question["seq"]}),
    )
    .await;
    assert_eq!(answer["delivery"], "sent");
    let line = app
        .store
        .replay_page(
            question["seq"].as_i64().unwrap(),
            answer["seq"].as_i64().unwrap(),
            Some("r".into()),
        )
        .await
        .unwrap();
    let answer = line.last().unwrap();
    assert_eq!(answer["re"], question["seq"]);
    assert_eq!(answer["kind"], "answer");
    tool(
        &app,
        "worker_send",
        json!({"worker":other,"message":"other"}),
    )
    .await;
    let broadcast = tool(&app, "worker_send", json!({"worker":"*","message":"all"})).await;
    assert_eq!(broadcast["workers"].as_array().unwrap().len(), 2);
    let mut done = wait(&app).await;
    if done.len() == 1 {
        done.extend(wait(&app).await)
    }
    assert_eq!(done.len(), 2);
    for m in done {
        assert_eq!(m["kind"], "done");
        assert_eq!(m["status"], "idle");
        assert_eq!(m["text"], "received");
    }
    for (who, expected) in [(&id, "yes\nnow"), (&other, "other")] {
        assert!(fs::exists(format!("{who}.closed")).unwrap());
        let records = fs::read_to_string(format!("{who}.input")).unwrap();
        let records: Vec<Value> = records
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(records.len(), 3);
        for row in &records {
            assert_eq!(row["type"], "user");
            assert_eq!(row["message"]["role"], "user");
        }
        assert_eq!(records[1]["message"]["content"], expected);
        assert_eq!(records[2]["message"]["content"], "all");
    }
    assert_eq!(app.workers.mailbox_count(), 0);
    let resumed = tool(&app, "worker_send", json!({"worker":id,"message":"again"})).await;
    assert_eq!(resumed["delivery"], "resumed");
    assert_eq!(wait(&app).await[0]["text"], "corrected");
    start(&app, model, "reject").await;
    let failed = wait(&app).await;
    assert_eq!(failed[0]["status"], "failed");
    assert_eq!(failed[0]["text"], "permission denied");
    assert_eq!(app.workers.mailbox_count(), 0);
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn queued_turns() {
    if !isolated_here("queued_turns") {
        return;
    }
    let app = fixture().await;
    let a = start(&app, "gpt-6.3-astra", "codex task").await;
    let b = start(&app, "gemini-4-neon", "agy task").await;
    for text in ["one", "two"] {
        let sent = tool(&app, "worker_send", json!({"worker":"*","message":text})).await;
        assert_eq!(sent["workers"].as_array().unwrap().len(), 2);
        assert!(
            sent["workers"]
                .as_array()
                .unwrap()
                .iter()
                .all(|w| w["delivery"] == "queued")
        );
    }
    assert!(!fs::exists("w1.resume").unwrap() && !fs::exists("w2.resume").unwrap());
    fs::write("release", "").unwrap();
    let mut done = wait(&app).await;
    if done.len() == 1 {
        done.extend(wait(&app).await);
    }
    assert_eq!(done.len(), 2);
    assert!(
        done.iter()
            .all(|m| m["text"] == "resumed" && m["status"] == "idle"),
        "{done:?}"
    );
    let input = fs::read_to_string(format!("{a}.resume")).unwrap();
    assert!(input.starts_with("one\n\ntwo"));
    let input: Value = serde_json::from_slice(&fs::read(format!("{b}.resume")).unwrap()).unwrap();
    assert!(
        input["message"]["content"]
            .as_str()
            .unwrap()
            .starts_with("one\n\ntwo")
    );
    assert_eq!(app.workers.mailbox_count(), 0);
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn low_disk() {
    if !isolated_here("low_disk") {
        return;
    }
    let app = fixture().await;
    let args =
        json!({"task":"implement","title":"test","prompt":"test","model":"claude-sonnet-5-5"});
    let err = invoke(&app, Some("r"), None, "worker_start", &args)
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("GB free") && err.contains("999999 GB"),
        "{err}"
    );
    assert!(app.workers.list().is_empty());
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn stop_kills_descendants_and_disconnect_drops_mailboxes() {
    if !isolated_here("stop_kills_descendants_and_disconnect_drops_mailboxes") {
        return;
    }
    let app = fixture().await;
    let open = || {
        stream(
            State(app.clone()),
            Query(Params::from([
                ("run".into(), "r".into()),
                ("to".into(), "lead".into()),
            ])),
        )
    };
    let before = app.publish.receiver_count();
    let response = open().await.unwrap();
    let id = start(&app, "claude-sonnet-5-5", "descendant").await;
    let pid = app.workers.list()[0]["pid"].as_i64().unwrap() as i32;
    let child: i32 = timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(s) = fs::read_to_string(format!("{id}.child"))
                && let Ok(child) = s.trim().parse()
            {
                break child;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    drop(response);
    assert_eq!(app.publish.receiver_count(), before);
    assert_eq!(app.workers.mailbox_count(), 1);
    tool(&app, "worker_stop", json!({"worker":id})).await;
    assert_eq!(app.workers.mailbox_count(), 0);
    for process in [pid, child] {
        // SAFETY: signal zero only checks existence of our fixture processes.
        timeout(Duration::from_secs(3), async {
            while unsafe { libc::kill(process, 0) } == 0 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
    let response = open().await.unwrap();
    assert_eq!(wait(&app).await[0]["status"], "stopped");
    drop(response);
    assert_eq!(app.publish.receiver_count(), before);
    assert_eq!(app.workers.mailbox_count(), 0);
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn soak_200_workers() {
    if !isolated_here("soak_200_workers") {
        return;
    }
    let app = fixture().await;
    let metrics = tokio::runtime::Handle::current().metrics();
    let counts = || {
        (
            metrics.num_alive_tasks(),
            app.publish.receiver_count(),
            app.workers.mailbox_count(),
        )
    };
    let before = counts();
    timeout(Duration::from_secs(120), async {
        for n in 0..200 {
            let viewer = Viewer::open(&app, Some("r")).await;
            let id = start(&app, "claude-sonnet-5-5", &format!("linger {n}")).await;
            assert_eq!(app.workers.mailbox_count(), 1);
            tool(&app, "worker_stop", json!({"worker":id})).await;
            drop(viewer);
            tokio::task::yield_now().await;
            assert_eq!(counts(), before, "worker {n}");
        }
    })
    .await
    .unwrap();
    let workers = app.workers.list();
    assert_eq!(workers.len(), 200);
    assert!(
        workers
            .iter()
            .all(|w| w["pid"].is_null() && w["status"] == "stopped")
    );
    let completed = wait(&app).await;
    assert_eq!(completed.len(), 200);
    assert_eq!(counts(), before);
    app.store.close().await.unwrap();
}
