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
case "$*" in
  *"resume "*"thread"*|*"--conversation thread"*)
    echo started >> "$FERN_AGENT.starts"
    while [ -f delay-init ]; do /bin/sleep 0.02; done ;;
esac
case "$0" in
  *codex)
    for arg; do :; done
    [ "$arg" = - ] || exit 3
    record=$(/bin/cat)
    echo '{"type":"thread.started","thread_id":"thread"}'
    case "$record" in
      *reconnect*)
        echo 'Reconnecting... 1/5 (Selected model is at capacity...)' >&2
        case "$record" in
          *reconnect-failed*) echo '{"type":"turn.failed","error":{"message":"turn failed"}}'; exit 0 ;;
          *reconnect-exit*) exit 7 ;;
          *reconnect-missing*) exit 0 ;;
        esac
        while [ ! -f release ]; do /bin/sleep 0.02; done
        echo '{"type":"error","message":"Reconnecting... 1/5 (Selected model is at capacity...)"}' ;;
    esac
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
  *codex)
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"'"$reply"'"}}'
    echo '{"type":"turn.completed"}' ;;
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
    let task = json!({"title":prompt,"prompt":prompt,"model":model,"kind":"implement","workspace":"shared"});
    queue_one(app, "r", &task).await.unwrap()["worker"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// How a worker reads a note from the Orchestrator.
fn noted(seq: &Value, text: &str) -> String {
    format!("[note #{seq} from the Orchestrator]\n{text}")
}

/// Returns once a worker's stub has named its session.
async fn session(app: &App, worker: &str) {
    for _ in 0..1000 {
        let status = tool(app, "worker_status", json!({"worker":worker})).await;
        if !status["session"].is_null() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("no session from {worker}: {:?}", app.workers.list());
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
async fn failed_workspace_start() -> Result<()> {
    use crate::failures::git;
    if !isolated_here("failed_workspace_start") {
        return Ok(());
    }
    let app = fixture().await;
    git(".", &["init", "-b", "main"]).await?;
    git(
        ".",
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
        ],
    )
    .await?;
    // If checkout happens, take the validated executable away before spawn.
    let hook = ".git/hooks/post-checkout";
    fs::write(
        hook,
        "#!/bin/sh\necho yes > \"$HOME/checkout\"\n/bin/rm \"$HOME/claude\"\n",
    )?;
    fs::set_permissions(hook, fs::Permissions::from_mode(0o700))?;
    let mut request = json!({"kind":"implement","title":"Fix","prompt":"edit",
        "model":"claude-sonnet-5-6"});
    let failed = queue_one(&app, "r", &request).await?;
    assert_eq!(failed["state"], "failed", "{failed}");
    let error = failed["error"].as_str().unwrap();
    assert!(error.contains("needs Claude Code"), "{error}");
    assert!(!fs::exists("checkout")?);

    request["model"] = "claude-sonnet-5-5".into();
    // The first launch loses its client after checkout. The one retry keeps that route.
    let lost = queue_one(&app, "r", &request).await?;
    assert_eq!(lost["reason"], "Launch failed", "{lost}");
    assert!(
        lost["error"].as_str().unwrap().contains("not installed"),
        "{lost}"
    );
    assert!(fs::exists("checkout")?, "{lost}");
    let run = crate::workspace::root()?.join("runs/r");
    for n in 1..=8 {
        assert!(!run.join(format!("w{n}")).exists());
    }
    assert_eq!(git(".", &["worktree", "list"]).await?.lines().count(), 1);
    assert!(git(".", &["branch", "--list", "fern/*"]).await?.is_empty());
    app.store.close().await
}

#[tokio::test]
async fn retries_keep_explicit_effort_and_climb_after_failure_or_report() {
    if !isolated_here("retries_keep_explicit_effort_and_climb_after_failure_or_report") {
        return;
    }
    let app = fixture().await;
    let _lead = app
        .connect_lead("r", false, std::process::id() as i32)
        .unwrap();
    let request = |prompt: &str| {
        json!({"kind":"implement","title":"Fix issue","workspace":"shared",
        "model":"claude-sonnet-5-5","prompt":prompt})
    };
    let queue = |task: Value| {
        let app = app.clone();
        async move { queue_one(&app, "r", &task).await.unwrap() }
    };
    let retry = |args: Value| {
        let app = app.clone();
        async move {
            tool(&app, "task_retry", args.clone()).await;
            let list = tool(&app, "task_list", json!({})).await;
            let rows = list["tasks"].as_array().unwrap();
            rows.iter()
                .find(|t| t["task"] == args["task"])
                .unwrap()
                .clone()
        }
    };
    let check = |row: &Value, level: &str, source: &str| {
        assert_eq!(row["effort"], level, "{row}");
        assert_eq!(row["effort_source"], source, "{row}");
    };
    let first = queue(request("reject")).await;
    check(&first, "medium", "default");
    assert_eq!(wait(&app).await[0]["status"], "failed");

    let second = retry(json!({"task":"t1","prompt":"revised"})).await;
    check(&second, "high", "climbed");
    assert_eq!(wait(&app).await[0]["status"], "idle");
    let id = second["worker"].clone();
    tool(
        &app,
        "worker_send",
        json!({"worker":id,"message":"check again"}),
    )
    .await;
    assert_eq!(wait(&app).await[0]["text"], "corrected");
    check(
        &tool(&app, "worker_status", json!({"worker":id})).await,
        "high",
        "climbed",
    );
    tool(
        &app,
        "report_failure",
        json!({"worker":id,"kind":"incomplete","blame":"worker","explanation":"missing check"}),
    )
    .await;
    let third = retry(json!({"task":"t1","prompt":"complete the check"})).await;
    check(&third, "xhigh", "climbed");
    assert_eq!(wait(&app).await[0]["status"], "idle");
    tool(
        &app,
        "report_failure",
        json!({"worker":third["worker"],"kind":"incomplete","blame":"worker","explanation":"still"}),
    )
    .await;
    let error = invoke(&app, Some("r"), None, "task_retry", &json!({"task":"t1"}))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("3 attempts"), "{error}");

    let fresh = queue(request("new work")).await;
    check(&fresh, "medium", "default");
    assert_eq!(wait(&app).await[0]["status"], "idle");
    let mut low = request("reject at low");
    low["effort"] = "low".into();
    check(&queue(low).await, "low", "explicit");
    assert_eq!(wait(&app).await[0]["status"], "failed");
    check(
        &retry(json!({"task":"t3","prompt":"try again"})).await,
        "low",
        "explicit",
    );
    assert_eq!(wait(&app).await[0]["status"], "idle");
    app.store.close().await.unwrap();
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
        async move { invoke(&app, Some("r"), Some(who), "tell_parent", &args).await }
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
    assert!(question["seq"].is_number());
    assert_eq!(
        tool(&app, "worker_status", json!({"worker":id})).await["status"],
        "working"
    );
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
    assert_eq!(answer["delivery"], "pending");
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
    let yes = format!(
        "[answer #{} from the Orchestrator] In reply to #{}.\nyes\nnow",
        answer["seq"], question["seq"]
    );
    assert!(answer.get("recipients").is_none());
    assert_eq!(answer["re"], question["seq"]);
    assert_eq!(answer["kind"], "answer");
    let sent = tool(
        &app,
        "worker_send",
        json!({"worker":other,"message":"other"}),
    )
    .await;
    let note = |sent: &Value, text| noted(&sent["seq"], text);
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
    for (who, expected) in [(&id, yes), (&other, note(&sent, "other"))] {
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
        assert_eq!(records[2]["message"]["content"], note(&broadcast, "all"));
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
async fn codex_reconnect() {
    if !isolated_here("codex_reconnect") {
        return;
    }
    let app = fixture().await;
    let mut viewer = Viewer::open(&app, Some("r")).await;
    let model = "gpt-6.3-astra";
    let id = start(&app, model, "reconnect").await;
    let rows = viewer
        .until(|r| r["speech"]["text"] == "Codex is reconnecting.")
        .await;
    assert_eq!(rows.last().unwrap()["speech"]["agent_id"], id);
    fs::write("release", "").unwrap();
    let done = wait(&app).await;
    assert_eq!(done[0]["status"], "idle");
    assert_eq!(done[0]["text"], "initial");
    let status = tool(&app, "worker_status", json!({"worker":id})).await;
    assert!(status["error"].is_null());
    for (prompt, error) in [
        ("reconnect-failed", "turn failed"),
        ("reconnect-exit", "exit status: 7"),
        ("reconnect-missing", "without completing"),
    ] {
        let id = start(&app, model, prompt).await;
        assert_eq!(wait(&app).await[0]["status"], "failed");
        let status = tool(&app, "worker_status", json!({"worker":id})).await;
        assert!(
            status["error"].as_str().unwrap().contains(error),
            "{status}"
        );
    }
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
    let mut batch = Vec::new();
    for text in ["--one", "two"] {
        let sent = tool(&app, "worker_send", json!({"worker":"*","message":text})).await;
        assert_eq!(sent["workers"].as_array().unwrap().len(), 2);
        assert!(
            sent["workers"]
                .as_array()
                .unwrap()
                .iter()
                .all(|w| w["delivery"] == "queued")
        );
        batch.push(noted(&sent["seq"], text));
    }
    assert!(!fs::exists("w1.resume").unwrap() && !fs::exists("w2.resume").unwrap());
    fs::write("release", "").unwrap();
    let mut messages = wait(&app).await;
    while messages.len() < 4 {
        messages.extend(wait(&app).await);
    }
    for id in [&a, &b] {
        let turns: Vec<_> = messages.iter().filter(|m| m["from"] == *id).collect();
        assert_eq!(turns.len(), 2, "{turns:?}");
        assert_eq!(turns[0]["kind"], "note");
        assert_eq!(turns[0]["text"], "initial");
        assert_eq!(turns[1]["kind"], "done");
        assert_eq!(turns[1]["text"], "resumed");
        assert_eq!(turns[1]["status"], "idle");
        let status = tool(&app, "worker_status", json!({"worker":id})).await;
        assert_eq!(status["history"], json!(["initial", "resumed"]));
    }
    let batch = batch.join("\n\n");
    let input = fs::read_to_string(format!("{a}.resume")).unwrap();
    assert!(input.starts_with(&batch));
    let input: Value = serde_json::from_slice(&fs::read(format!("{b}.resume")).unwrap()).unwrap();
    assert!(
        input["message"]["content"]
            .as_str()
            .unwrap()
            .starts_with(&batch)
    );
    assert_eq!(app.workers.mailbox_count(), 0);
    app.store.close().await.unwrap();
}

async fn reopen() -> App {
    let app = Daemon::new(
        Store::open("inbox.db".as_ref()).await.unwrap(),
        HashMap::new(),
        None,
    );
    app.initialize_workers().await.unwrap();
    app
}

async fn until(condition: impl Fn() -> bool) {
    timeout(Duration::from_secs(5), async {
        while !condition() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn restart_peer_question_uses_echo_and_resumes_the_asker() {
    if !isolated_here("restart_peer_question_uses_echo_and_resumes_the_asker") {
        return;
    }
    let app = reopen().await;
    let a = start(&app, "gpt-6.3-astra", "ask").await;
    let b = start(&app, "claude-sonnet-5-5", "interactive").await;
    let q = json!({"to":b,"kind":"question","text":"Which file?"});
    assert!(
        invoke(&app, Some("r"), None, "tell_worker", &q)
            .await
            .is_err()
    );
    for to in ["*", "lead", &a, "w404"] {
        let bad = json!({"to":to,"kind":"note","text":"no"});
        assert!(
            invoke(&app, Some("r"), Some(&a), "tell_worker", &bad)
                .await
                .is_err()
        );
    }
    let mut bus = app.publish.subscribe();
    let reply = invoke(&app, Some("r"), Some(&a), "tell_worker", &q)
        .await
        .unwrap();
    assert!(reply.as_str().unwrap().contains("End your turn now"));
    let seq = tool(&app, "worker_status", json!({"worker":a})).await["question"]
        .as_i64()
        .unwrap();
    let live = loop {
        let line = bus.recv().await.unwrap();
        if line["msg"]["seq"] == seq {
            break line;
        }
    };
    assert_eq!(live["msg"]["from"], a);
    assert_eq!(live["msg"]["to"], b);
    assert!(live["msg"].get("recipients").is_none());
    assert!(live.get("resume").is_none());
    let replay = app
        .store
        .replay_page(seq - 1, seq + 1, Some("r".into()))
        .await
        .unwrap();
    assert_eq!(replay[0], live["msg"]);
    assert_eq!(replay[1]["copy_of"], seq);
    assert_eq!(replay[1]["recipient"], b);
    assert_eq!(replay[1]["to"], "lead");
    assert_eq!(replay[1]["kind"], "note");
    assert!(
        app.store
            .pending_messages("r".into(), now_ms())
            .await
            .unwrap()
            .0
            .is_empty()
    );
    let answer = json!({"to":a,"kind":"answer","re":seq,"text":"main.rs"});
    assert!(
        invoke(
            &app,
            Some("r"),
            None,
            "worker_send",
            &json!({"worker":a,"message":"invalid","re":seq})
        )
        .await
        .is_err()
    );
    fs::write("release", "").unwrap();
    until(|| {
        app.workers
            .list()
            .iter()
            .any(|w| w["id"] == a && w["pid"].is_null())
    })
    .await;
    let sent = invoke(&app, Some("r"), Some(&b), "tell_worker", &answer)
        .await
        .unwrap();
    assert_eq!(sent["delivery"], "resumed");
    assert!(
        app.store
            .due_questions(now_ms() + 121_000)
            .await
            .unwrap()
            .is_empty()
    );
    tool(&app, "worker_send", json!({"worker":b,"message":"finish"})).await;
    until(|| app.workers.list().iter().all(|w| w["pid"].is_null())).await;
    let records = fs::read_to_string("w2.input").unwrap();
    assert!(records.contains(&format!("question #{seq} from w1")));
    assert!(records.contains(&format!("kind answer, re {seq}.")));
    let answer = fs::read_to_string("w1.resume").unwrap();
    assert!(answer.contains(&format!("In reply to #{seq}.\nmain.rs")));
    assert_eq!(
        tool(&app, "worker_status", json!({"worker":a})).await["delivered_seq"],
        sent["seq"]
    );
    let (batch, _) = app
        .store
        .pending_messages("r".into(), now_ms() + 60_000)
        .await
        .unwrap();
    assert!(batch.iter().any(|m| m["copy_of"] == sent["seq"]));
    assert!(
        app.store
            .worker_pending("r".into())
            .await
            .unwrap()
            .is_empty()
    );
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn restart_restores_claude_question_and_idle_session_without_replaying_work() {
    if !isolated_here("restart_restores_claude_question_and_idle_session_without_replaying_work") {
        return;
    }
    let app = reopen().await;
    let model = "claude-sonnet-5-5";
    let mut bus = app.publish.subscribe();
    let idle = start(&app, model, "edit").await;
    assert_eq!(wait(&app).await[0]["status"], "idle");
    let stopped = start(&app, model, "linger").await;
    tool(&app, "worker_stop", json!({"worker":stopped})).await;
    assert_eq!(wait(&app).await[0]["status"], "stopped");
    start(&app, model, "reject").await;
    assert_eq!(wait(&app).await[0]["status"], "failed");
    let id = start(&app, model, "interactive").await;
    timeout(Duration::from_secs(5), async {
        while tool(&app, "worker_status", json!({"worker":id})).await["session"].is_null() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let question = invoke(
        &app,
        Some("r"),
        Some(&id),
        "tell_parent",
        &json!({"kind":"question","text":"Proceed?"}),
    )
    .await
    .unwrap();
    assert_eq!(wait(&app).await[0]["seq"], question["seq"]);
    while let Ok(row) = bus.try_recv() {
        assert!(row.get("resume").is_none());
    }
    app.shutdown_workers().await;
    app.store.close().await.unwrap();

    let app = reopen().await;
    assert_eq!(app.workers.list().len(), 2);
    assert_eq!(
        tool(&app, "worker_status", json!({"worker":idle})).await["status"],
        "idle"
    );
    let status = tool(&app, "worker_status", json!({"worker":id})).await;
    assert_eq!(status["question"], question["seq"]);
    assert_eq!(status["status"], "waiting");
    let sent = tool(
        &app,
        "worker_send",
        json!({"worker":id,"message":"yes","re":question["seq"]}),
    )
    .await;
    assert_eq!(sent["delivery"], "resumed");
    assert_eq!(wait(&app).await[0]["text"], "corrected");
    app.store.close().await.unwrap();

    let app = reopen().await;
    assert!(
        app.store
            .worker_pending("r".into())
            .await
            .unwrap()
            .is_empty()
    );
    let status = tool(&app, "worker_status", json!({"worker":id})).await;
    assert_eq!(status["status"], "idle");
    assert!(status["question"].is_null());
    assert_eq!(status["delivered_seq"], sent["seq"]);
    assert_eq!(
        tool(
            &app,
            "worker_send",
            json!({"worker":idle,"message":"again"})
        )
        .await["delivery"],
        "resumed"
    );
    assert_eq!(wait(&app).await[0]["text"], "corrected");
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn restart_keeps_idle_mail_asleep_until_woken() {
    if !isolated_here("restart_keeps_idle_mail_asleep_until_woken") {
        return;
    }
    let app = reopen().await;
    fs::write("release", "").unwrap();
    let id = start(&app, "gpt-6.3-astra", "codex task").await;
    assert_eq!(wait(&app).await[0]["kind"], "done");
    let sent = tool(
        &app,
        "worker_send",
        json!({"worker":id,"message":"first","wake":false}),
    )
    .await;
    assert_eq!(sent["delivery"], "queued");
    assert_eq!(sent["status"], "idle");
    app.shutdown_workers().await;
    app.store.close().await.unwrap();
    let tmp = crate::workspace::root().unwrap().join("runs/r/tmp");
    if tmp.exists() {
        fs::remove_dir(&tmp).unwrap();
    }
    let app = reopen().await;
    assert!(tmp.is_dir());
    let status = tool(&app, "worker_status", json!({"worker":id})).await;
    assert_eq!(status["status"], "idle");
    assert_eq!(status["pending"], json!([sent["seq"]]));
    assert!(!fs::exists("w1.starts").unwrap());
    fs::remove_dir(&tmp).unwrap();
    let next = tool(&app, "worker_send", json!({"worker":id,"message":"second"})).await;
    assert_eq!(next["delivery"], "resumed");
    assert!(tmp.is_dir());
    assert_eq!(wait(&app).await[0]["text"], "resumed");
    assert!(
        fs::read_to_string("w1.resume")
            .unwrap()
            .starts_with(&format!(
                "{}\n\n{}",
                noted(&sent["seq"], "first"),
                noted(&next["seq"], "second")
            ))
    );
    assert!(
        app.store
            .worker_pending("r".into())
            .await
            .unwrap()
            .is_empty()
    );
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn restart_waiting_for_a_queued_answer() {
    if !isolated_here("restart_waiting_for_a_queued_answer") {
        return;
    }
    let app = reopen().await;
    let a = start(&app, "gpt-6.3-astra", "codex task").await;
    let b = start(&app, "gemini-4-neon", "agy task").await;
    for id in [&a, &b] {
        let reply = invoke(
            &app,
            Some("r"),
            Some(id),
            "tell_parent",
            &json!({"kind":"question","text":"Which file?"}),
        )
        .await
        .unwrap();
        assert!(reply.as_str().unwrap().contains("End your turn now"));
        assert_eq!(
            tool(&app, "worker_status", json!({"worker":id})).await["status"],
            "waiting"
        );
    }
    let questions = wait(&app).await;
    assert_eq!(questions.len(), 2);
    fs::write("release", "").unwrap();
    until(|| app.workers.list().iter().all(|w| w["pid"].is_null())).await;
    app.shutdown_workers().await;
    let tasks = tool(&app, "task_list", json!({})).await;
    assert!(
        tasks["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|w| w["status"] == "waiting")
    );
    let (rows, _) = app
        .store
        .pending_messages("r".into(), now_ms() + 60_000)
        .await
        .unwrap();
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .all(|m| m["kind"] == "note" && m["text"] == "initial")
    );
    app.store.close().await.unwrap();

    let app = reopen().await;
    assert_eq!(
        tool(&app, "worker_status", json!({"worker":a})).await["question"],
        questions[0]["seq"]
    );
    assert!(!fs::exists("w1.starts").unwrap());
    for question in &questions {
        let args = json!({"worker":question["from"],"message":"reply","re":question["seq"]});
        let sent = tool(&app, "worker_send", args).await;
        assert_eq!(sent["delivery"], "resumed");
    }
    let mut messages = wait(&app).await;
    while messages.len() < 4 {
        messages.extend(wait(&app).await);
    }
    assert_eq!(
        messages
            .iter()
            .filter(|m| m["kind"] == "done" && m["text"] == "resumed")
            .count(),
        2
    );
    assert!(
        app.store
            .worker_pending("r".into())
            .await
            .unwrap()
            .is_empty()
    );
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn restart_replays_only_unaccepted_messages_once_per_recipient() {
    if !isolated_here("restart_replays_only_unaccepted_messages_once_per_recipient") {
        return;
    }
    let app = reopen().await;
    let a = start(&app, "gpt-6.3-astra", "codex task").await;
    let b = start(&app, "gemini-4-neon", "agy task").await;
    until(|| app.workers.list().len() == 2).await;
    timeout(Duration::from_secs(5), async {
        for id in [&a, &b] {
            while tool(&app, "worker_status", json!({"worker":id})).await["session"].is_null() {
                sleep(Duration::from_millis(10)).await;
            }
        }
    })
    .await
    .unwrap();
    let sent = tool(
        &app,
        "worker_send",
        json!({"worker":"*","message":"broadcast"}),
    )
    .await;
    let next = tool(&app, "worker_send", json!({"worker":a,"message":"private"})).await;
    assert_eq!(app.store.worker_pending("r".into()).await.unwrap().len(), 3);
    app.shutdown_workers().await;
    app.store.close().await.unwrap();

    fs::write("delay-init", "").unwrap();
    let app = reopen().await;
    until(|| fs::exists("w1.starts").unwrap() && fs::exists("w2.starts").unwrap()).await;
    assert!(!app.lead_connected("r"));
    assert_eq!(app.store.worker_pending("r".into()).await.unwrap().len(), 3);
    assert_eq!(
        tool(&app, "worker_status", json!({"worker":a})).await["pending"],
        json!([sent["seq"], next["seq"]])
    );
    fs::remove_file("delay-init").unwrap();
    let mut messages = wait(&app).await;
    if messages.len() == 1 {
        messages.extend(wait(&app).await);
    }
    assert_eq!(messages.len(), 2);
    assert!(messages.iter().all(|m| m["status"] == "idle"));
    assert!(
        fs::read_to_string("w1.resume")
            .unwrap()
            .starts_with(&format!(
                "{}\n\n{}",
                noted(&sent["seq"], "broadcast"),
                noted(&next["seq"], "private")
            ))
    );
    for (id, seq) in [(&a, &next["seq"]), (&b, &sent["seq"])] {
        assert_eq!(
            fs::read_to_string(format!("{id}.starts")).unwrap(),
            "started\n"
        );
        assert_eq!(
            tool(&app, "worker_status", json!({"worker":id})).await["delivered_seq"],
            *seq
        );
    }
    app.store.close().await.unwrap();
    let app = reopen().await;
    let restored = app.workers.list();
    assert_eq!(restored.len(), 2);
    assert!(
        restored
            .iter()
            .all(|w| w["status"] == "idle" && w["pid"].is_null())
    );
    assert!(
        app.store
            .worker_pending("r".into())
            .await
            .unwrap()
            .is_empty()
    );
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn low_disk() {
    if !isolated_here("low_disk") {
        return;
    }
    let app = fixture().await;
    let args = json!({"kind":"implement","workspace":"shared","title":"test","prompt":"test","model":"claude-sonnet-5-5"});
    let row = queue_one(&app, "r", &args).await.unwrap();
    assert_eq!(row["state"], "queued", "{row}");
    assert_eq!(row["reason"], "Low disk space");
    assert!(app.workers.list().is_empty());
    app.store.close().await.unwrap();
}

// The fixture harness invokes this test as a tool. Its child leaves the
// worker group, ignores TERM and stays alive even after its parent exits.
#[test]
fn tool_in_a_private_group() {
    use std::os::unix::process::CommandExt;
    if env::var_os("FIXTURE_BIN").is_none() {
        return;
    }
    std::process::Command::new("/bin/sh")
        .args([
            "-c",
            "trap '' TERM; echo $$ > detached.pid; exec /bin/sleep 20",
        ])
        .process_group(0)
        .status()
        .unwrap();
}

#[tokio::test]
async fn stop_kills_descendants() {
    if !isolated_here("stop_kills_descendants") {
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
    until(|| fs::read_to_string("detached.pid").is_ok_and(|v| !v.is_empty())).await;
    let detached = fs::read_to_string("detached.pid")
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // SAFETY: read the group of our fixture child.
    assert_eq!(unsafe { libc::getpgid(detached) }, detached);
    drop(response);
    assert_eq!(app.publish.receiver_count(), before);
    assert_eq!(app.workers.mailbox_count(), 1);
    tool(&app, "worker_stop", json!({"worker":id})).await;
    assert_eq!(app.workers.mailbox_count(), 0);
    for process in [pid, child, detached] {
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
    fs::create_dir_all(crate::config_dir()).unwrap();
    let limits = r#"{"limits":{"starts":1000,"open":500,"running":500,"running_total":500}}"#;
    fs::write(crate::config_dir().join("config.json"), limits).unwrap();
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
    let tasks = app.store.tasks(Some("r".into())).await.unwrap();
    assert_eq!(tasks.len(), 200);
    assert!(tasks.iter().all(|t| !t.state.open()));
    let workers = app.workers.list();
    assert_eq!(workers.len(), 200);
    assert!(workers.iter().all(|w| w["pid"].is_null()));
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

#[tokio::test]
async fn claude_background_result_after_stdin_closes() {
    if !isolated_here("claude_background_result_after_stdin_closes") {
        return;
    }
    let app = fixture().await;
    for stalled in [false, true] {
        let id = start(&app, "claude-haiku-5-5", "background").await;
        until(|| fs::exists(format!("{id}.closed")).unwrap()).await;
        let status = || tool(&app, "worker_status", json!({"worker":id}));
        assert_eq!(status().await["reply"], "STARTED");
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(if stalled { 601 } else { 35 })).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
        if stalled {
            assert_eq!(wait(&app).await[0]["status"], "failed");
            assert!(
                status().await["error"]
                    .as_str()
                    .unwrap()
                    .contains("incomplete")
            );
        } else {
            assert_eq!(status().await["status"], "working");
            fs::write("release", "").unwrap();
            let done = wait(&app).await;
            assert_eq!(done.len(), 1);
            assert_eq!(done[0]["text"], "FINISHED");
            assert_eq!(done[0]["status"], "idle");
            assert_eq!(
                fs::read_to_string("background.txt").unwrap().trim(),
                "finished"
            );
            fs::remove_file("release").unwrap();
        }
    }
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn claude_echo_across_result_and_slow_exit() {
    if !isolated_here("claude_echo_across_result_and_slow_exit") {
        return;
    }
    let app = fixture().await;
    let id = start(&app, "claude-sonnet-5-5", "crossing").await;
    let sent = tool(&app, "worker_send", json!({"worker":id,"message":"next"})).await;
    assert_eq!(sent["delivery"], "pending");
    timeout(Duration::from_secs(5), async {
        loop {
            let w = tool(&app, "worker_status", json!({"worker":id})).await;
            if w["history"] == json!(["first turn"]) {
                assert!(w["delivered_seq"].is_null());
                assert_eq!(w["pending"], json!([sent["seq"]]));
                let saved = app.store.worker_pending("r".into()).await.unwrap();
                assert_eq!(saved[0].1["seq"], sent["seq"]);
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    fs::write("echo-now", "").unwrap();
    let batch = wait(&app).await;
    assert_eq!(batch.len(), 2, "{batch:?}");
    assert_eq!(batch[0]["kind"], "note");
    assert_eq!(batch[0]["text"], "first turn");
    assert_eq!(batch[1]["text"], "second turn");
    assert_eq!(batch[1]["status"], "idle");
    assert!(fs::exists(format!("{id}.closed")).unwrap());
    let w = tool(&app, "worker_status", json!({"worker":id})).await;
    assert_eq!(w["history"], json!(["first turn", "second turn"]));
    assert_eq!(w["delivered_seq"], sent["seq"]);
    assert_eq!(w["pending"], json!([]));
    assert!(
        app.store
            .worker_pending("r".into())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(app.sync.failures().await.is_empty());
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn broadcasts_freeze_live_and_replayed_recipients_and_skip_failed_or_stopped_workers() {
    if !isolated_here(
        "broadcasts_freeze_live_and_replayed_recipients_and_skip_failed_or_stopped_workers",
    ) {
        return;
    }
    let app = fixture().await;
    let model = "claude-sonnet-5-5";
    let idle = start(&app, model, "edit").await;
    assert_eq!(wait(&app).await[0]["status"], "idle");
    tool(
        &app,
        "worker_send",
        json!({"worker":idle,"message":"follow up"}),
    )
    .await;
    assert_eq!(wait(&app).await[0]["status"], "idle");
    assert!(app.sync.failures().await.is_empty());

    let failed = start(&app, model, "undelivered").await;
    tool(
        &app,
        "worker_send",
        json!({"worker":failed,"message":"missing"}),
    )
    .await;
    let failure = wait(&app).await;
    assert_eq!(failure[0]["text"], "permission denied");
    assert_eq!(failure[1]["status"], "failed");
    let text = failure[1]["text"].as_str().unwrap();
    assert!(text.contains("missing") && text.contains("permission denied"));
    let stopped = start(&app, model, "linger cancelled").await;
    tool(
        &app,
        "worker_send",
        json!({"worker":stopped,"message":"unfinished"}),
    )
    .await;
    tool(&app, "worker_stop", json!({"worker":stopped})).await;
    let end = wait(&app).await;
    let text = end[0]["text"].as_str().unwrap();
    assert!(text.contains("unfinished") && text.contains("stopped"));
    let active = start(&app, model, "linger active").await;
    invoke(
        &app,
        Some("r"),
        Some(&active),
        "worker_state",
        &json!({"state":"waiting"}),
    )
    .await
    .unwrap();
    let before = app.sync.failures().await.len();
    let mut live = Viewer::open(&app, Some("r")).await;
    let sent = tool(&app, "worker_send", json!({"worker":"*","message":"all"})).await;
    assert_eq!(sent["workers"].as_array().unwrap().len(), 2);
    assert_eq!(sent["workers"][0]["worker"], idle);
    assert_eq!(sent["workers"][0]["delivery"], "resumed");
    assert_eq!(sent["workers"][1]["worker"], active);
    let broadcast = |row: &Value| row["msg"]["seq"] == sent["seq"];
    let rows = live.until(broadcast).await;
    let delivered = rows.last().unwrap();
    assert_eq!(delivered["msg"]["recipients"], json!([idle, active]));
    assert!(delivered.get("resume").is_none());
    assert!(!delivered.to_string().contains("test-session"));
    assert!(
        rows.iter()
            .filter_map(|row| row.get("msg"))
            .filter(|m| m["to"] != "*")
            .all(|m| m.get("recipients").is_none())
    );
    assert_eq!(wait(&app).await[0]["text"], "corrected");
    assert_eq!(app.sync.failures().await.len(), before);
    tool(&app, "worker_stop", json!({"worker":active})).await;
    let later = start(&app, model, "edit later").await;
    let mut replay = Viewer::open(&app, Some("r")).await;
    let rows = replay.until(broadcast).await;
    assert_eq!(rows.last().unwrap(), delivered);
    assert!(!messages::addressed(&delivered["msg"], Some(&later)));
    assert!(!messages::addressed(&delivered["msg"], Some(&stopped)));
    assert!(!messages::addressed(&delivered["msg"], Some(&failed)));
    app.shutdown_workers().await;
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn broadcast_excludes_an_idle_worker_that_cannot_resume() {
    if !isolated_here("broadcast_excludes_an_idle_worker_that_cannot_resume") {
        return;
    }
    let app = fixture().await;
    let model = "claude-sonnet-5-5";
    let idle = start(&app, model, "edit").await;
    assert_eq!(wait(&app).await[0]["status"], "idle");
    let active = start(&app, model, "linger active").await;
    // The shell has to have opened the stub before it goes, or the lingering worker fails too.
    session(&app, &active).await;
    fs::remove_file("claude").unwrap();
    let mut live = Viewer::open(&app, Some("r")).await;
    let sent = tool(&app, "worker_send", json!({"worker":"*","message":"all"})).await;
    assert_eq!(sent["workers"][0]["worker"], idle);
    assert!(sent["workers"][0]["error"].is_string());
    let rows = live.until(|r| r["msg"]["seq"] == sent["seq"]).await;
    assert_eq!(rows.last().unwrap()["msg"]["recipients"], json!([active]));
    assert_eq!(app.store.worker_pending("r".into()).await.unwrap().len(), 1);
    tool(&app, "worker_stop", json!({"worker":active})).await;
    app.store.close().await.unwrap();
}

#[tokio::test]
async fn resume_disk_guard() {
    if !isolated_here("resume_disk_guard") {
        return;
    }
    let app = fixture().await;
    let id = start(&app, "gpt-6.3-astra", "needs resume").await;
    tool(
        &app,
        "worker_send",
        json!({"worker":id,"message":"still pending"}),
    )
    .await;
    fs::write(
        crate::config_dir().join("config.json"),
        r#"{"min_free_gb":999999}"#,
    )
    .unwrap();
    fs::write("release", "").unwrap();
    let batch = wait(&app).await;
    assert_eq!(batch[0]["text"], "initial");
    assert_eq!(batch[1]["status"], "failed");
    let why = batch[1]["text"].as_str().unwrap();
    assert!(why.contains("resume") && why.contains("999999 GB") && why.contains("still pending"));
    assert!(app.sync.failures().await.is_empty());
    app.store.close().await.unwrap();
}
