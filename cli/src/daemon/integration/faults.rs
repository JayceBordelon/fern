//! What the engine does when something around it is slow, locked or broken.
use super::*;
use crate::{client, store::tasks::Task, tasks::FAULT};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering::Relaxed},
    time::Instant,
};
use tokio::time::sleep;

async fn open(database: &str) -> App {
    let store = Store::open(database.as_ref()).await.unwrap();
    Daemon::new(store, HashMap::new(), None)
}

fn script(name: &str, text: &str) {
    let _ = fs::remove_file(name);
    fs::write(name, text).unwrap();
    fs::set_permissions(name, fs::Permissions::from_mode(0o700)).unwrap();
}

/// Returns once a write was refused because of [`lock`]. The store does one thing after another, so
/// a read that takes this long came right behind it.
async fn refused_write(app: &App) {
    loop {
        let asked = Instant::now();
        app.store.tasks(None).await.unwrap();
        if asked.elapsed() > Duration::from_secs(1) {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
}

/// Holds the write lock of a ledger, like a backup or another program would.
fn lock(database: &str) -> rusqlite::Connection {
    let other = rusqlite::Connection::open(database).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    other
}

async fn queue(app: &App, prompt: &str) -> Result<Value> {
    let task = json!({"title":prompt,"prompt":prompt,"kind":"explore","workspace":"shared",
        "model":"claude-sonnet-5-5"});
    let args = json!({ "tasks": [task] });
    invoke(app, Some("r"), None, "task_queue", &args).await
}

async fn state(app: &App, id: &str, wanted: &str) {
    state_in(app, "r", id, wanted).await;
}

async fn state_in(app: &App, run: &str, id: &str, wanted: &str) {
    for _ in 0..1000 {
        let tasks = app.store.tasks(Some(run.into())).await.unwrap();
        if tasks
            .iter()
            .any(|t| t.id == id && t.state.as_str() == wanted)
        {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("{id} never was {wanted}");
}

struct Served {
    app: App,
    base: String,
    server: tokio::task::JoinHandle<Result<()>>,
}

async fn served(app: App, restore: impl Future<Output = Result<()>> + Send + 'static) -> Served {
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let logs = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", http.local_addr().unwrap());
    let server = tokio::spawn(serve(app.clone(), logs, http, restore));
    Served { app, base, server }
}

impl Served {
    async fn get(&self, path: &str) -> Value {
        let url = format!("{}/{path}", self.base);
        let response = client().get(url).send().await.unwrap();
        response.json().await.unwrap()
    }
}

isolated_test!(status_answers_while_the_database_is_locked, async {
    let run = served(open("locked.db").await, async { Ok(()) }).await;
    let note = |text| messages::message("r", "w1", "lead", "note", text);
    run.app.record(|_| Ok(vec![note("before")])).await.unwrap();
    let other = lock("locked.db");
    let app = run.app.clone();
    let row = note("during");
    let write = tokio::spawn(async move { app.record(|_| Ok(vec![row])).await });
    while run.app.log.try_lock().is_ok() {
        sleep(Duration::from_millis(10)).await;
    }
    run.get("status").await;
    assert!(!write.is_finished(), "the answer came after the write");
    other.execute_batch("ROLLBACK").unwrap();
    write.await.unwrap().unwrap();
    run.app.stop.cancel();
    run.server.await.unwrap().unwrap();
});

isolated_test!(a_stop_never_waits_for_the_check_of_an_old_worktree, async {
    let old = crate::workspace::run_dir("old").unwrap();
    fs::create_dir_all(old.join("w1/.git")).unwrap();
    let marker = fs::read_dir(&old)
        .unwrap()
        .flatten()
        .find(|e| e.path().is_file())
        .unwrap();
    let long_ago = std::time::SystemTime::now() - Duration::from_secs(400 * 24 * 3600);
    fs::File::open(marker.path())
        .unwrap()
        .set_modified(long_ago)
        .unwrap();
    script(
        "git",
        "#!/bin/sh\n: > \"$HELDOUT_HOME/checking\"\nexec /bin/sleep 25\n",
    );
    let run = served(open("sweep.db").await, async { Ok(()) }).await;
    while !Path::new("checking").exists() {
        sleep(Duration::from_millis(10)).await;
    }
    let stopped = Instant::now();
    run.app.stop.cancel();
    run.server.await.unwrap().unwrap();
    let took = stopped.elapsed();
    assert!(took < Duration::from_secs(3), "{took:?}");
});

isolated_test!(health_answers_while_agents_are_being_restored, async {
    let (go, wait) = tokio::sync::oneshot::channel::<()>();
    let app = open(":memory:").await;
    let held = app.restoring.clone().write_owned().await;
    let restored = Arc::new(AtomicBool::new(false));
    let done = restored.clone();
    let run = served(app, async move {
        let _held = held;
        let _ = wait.await;
        done.store(true, Relaxed);
        Ok(())
    })
    .await;
    // Anything but health could see an agent that is only half restored.
    let status = async {
        assert_eq!(run.get("status").await["workers"], json!([]));
        assert!(restored.load(Relaxed), "answered too early");
    };
    let health = async {
        // Enough answers for the status to come in between, if it did not wait.
        for _ in 0..20 {
            assert_eq!(run.get("health").await["heldout"], crate::VERSION);
        }
        go.send(()).unwrap();
    };
    tokio::join!(status, health);
    run.app.stop.cancel();
    run.server.await.unwrap().unwrap();
});

/// Lets the dispatcher run once, with `fault` at the start.
async fn one_pass(app: &App, fault: fn() -> Result<()>) {
    *FAULT.lock().unwrap() = Some(fault);
    app.kick();
    while FAULT.lock().unwrap().is_some() {
        sleep(Duration::from_millis(5)).await;
    }
}

isolated_test!(a_panic_ends_one_pass_and_not_the_queue, async {
    let app = open(":memory:").await;
    let _lead = app
        .connect_lead("r", true, std::process::id() as i32)
        .unwrap();
    one_pass(&app, || panic!("a bug in one pass")).await;
    let task = Task {
        run: "r".into(),
        id: "t1".into(),
        created_by: "lead".into(),
        title: "later".into(),
        brief: "later".into(),
        kind: "explore".into(),
        model: "claude-sonnet-5-5".into(),
        full: true,
        cwd: Some(env::current_dir().unwrap().to_string_lossy().into()),
        position: 1,
        ..Default::default()
    };
    app.save_tasks(vec![task]).await.unwrap();
    app.kick();
    state(&app, "t1", "done").await;
});

isolated_test!(
    a_stored_task_is_reported_even_when_nothing_can_start,
    async {
        let app = open(":memory:").await;
        let _lead = app
            .connect_lead("r", true, std::process::id() as i32)
            .unwrap();
        // The pass that the connection asked for is over.
        one_pass(&app, || Ok(())).await;
        *FAULT.lock().unwrap() = Some(|| anyhow::bail!("database is locked"));
        let reply = queue(&app, "once").await.unwrap();
        assert_eq!(reply["tasks"][0]["task"], "t1");
        state(&app, "t1", "done").await;
        let tasks = app.store.tasks(Some("r".into())).await.unwrap();
        assert_eq!(tasks.len(), 1);
    }
);

isolated_test!(
    one_task_that_cannot_be_read_leaves_the_others_alone,
    async {
        let app = open(":memory:").await;
        let _lead = app
            .connect_lead("r", true, std::process::id() as i32)
            .unwrap();
        let broken = Task {
            run: "a".into(),
            id: "t1".into(),
            created_by: "lead".into(),
            title: "broken".into(),
            brief: "broken".into(),
            kind: "explore".into(),
            workspace: Some("elsewhere".into()),
            cwd: Some("/".into()),
            position: 1,
            ..Default::default()
        };
        let _other = app
            .connect_lead("a", true, std::process::id() as i32)
            .unwrap();
        app.save_tasks(vec![broken]).await.unwrap();
        queue(&app, "fine").await.unwrap();
        state(&app, "t1", "done").await;
        state_in(&app, "a", "t1", "failed").await;
        let tasks = app.store.tasks(Some("a".into())).await.unwrap();
        let why = tasks[0].result.as_deref().unwrap();
        assert!(why.contains("workspace"), "{why}");
    }
);

/// Runs as the Orchestrator of `r` against a stub that acts on what it is asked.
async fn run(database: &str) -> (App, Arc<crate::daemon::Connection>) {
    let app = open(database).await;
    app.initialize_workers().await.unwrap();
    let lead = app
        .connect_lead("r", true, std::process::id() as i32)
        .unwrap();
    (app, lead)
}

async fn row(app: &App, id: &str) -> Task {
    let tasks = app.store.tasks(Some("r".into())).await.unwrap();
    tasks.into_iter().find(|t| t.id == id).unwrap()
}

async fn worker(app: &App, id: &str) -> Value {
    let args = json!({ "worker": id });
    invoke(app, Some("r"), None, "worker_status", &args)
        .await
        .unwrap()
}

async fn working(app: &App, id: &str) {
    for _ in 0..1000 {
        if !worker(app, id).await["session"].is_null() {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("{id} never started");
}

async fn file(name: &str) {
    for _ in 0..1000 {
        if Path::new(name).exists() {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("{name} never appeared");
}

fn events(database: &str) -> Vec<(String, Option<String>)> {
    let ledger = rusqlite::Connection::open(database).unwrap();
    let mut stmt = ledger
        .prepare("SELECT agent_id, error_code FROM events WHERE kind = 'agent_end' ORDER BY seq")
        .unwrap();
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    rows.collect::<rusqlite::Result<_>>().unwrap()
}

/// `case` picks what happens after the session is named and the task was echoed.
fn claude(case: &str) {
    script(
        "claude",
        &format!(
            r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{{"loggedIn":true}}'; exit 0; fi
echo $$ >> "$HELDOUT_AGENT.pids"
echo '{{"type":"system","subtype":"init","session_id":"s-'"$HELDOUT_AGENT"'"}}'
IFS= read -r record || exit 2
printf '%s\n' "$record" >> "$HELDOUT_AGENT.input"
echo x >> "$HELDOUT_AGENT.starts"
printf '{{"isReplay":true,%s\n' "${{record#?}}"
{case}
echo '{{"type":"result","result":"answered"}}'
"#
        ),
    );
}

const WAIT: &str = r#"while [ ! -f "$HELDOUT_AGENT.go" ]; do /bin/sleep 0.02; done"#;

isolated_test!(
    mail_that_a_finished_claude_never_read_reaches_a_resume,
    async {
        claude(WAIT);
        let (app, _lead) = run("mail.db").await;
        queue(&app, "work").await.unwrap();
        working(&app, "w1").await;
        let mail = json!({"worker":"w1","message":"also this"});
        invoke(&app, Some("r"), None, "worker_send", &mail)
            .await
            .unwrap();
        fs::write("w1.go", "").unwrap();
        state(&app, "t1", "done").await;
        let read = fs::read_to_string("w1.input").unwrap();
        assert_eq!(read.lines().count(), 2, "{read}");
        assert!(read.contains("also this"), "{read}");
    }
);

isolated_test!(
    a_task_cancelled_while_the_daemon_stops_reports_the_mail_its_agent_never_read,
    async {
        claude(WAIT);
        let (app, _lead) = run("stopping.db").await;
        queue(&app, "work").await.unwrap();
        working(&app, "w1").await;
        let mail = json!({"worker":"w1","message":"also this"});
        invoke(&app, Some("r"), None, "worker_send", &mail)
            .await
            .unwrap();
        app.stop.cancel();
        while worker(&app, "w1").await["status"] != "waiting" {
            sleep(Duration::from_millis(5)).await;
        }
        let task = json!({"task":"t1"});
        invoke(&app, Some("r"), None, "task_cancel", &task)
            .await
            .unwrap();
        let told = app.store.pending_messages("r".into(), now_ms()).await;
        let told = told.unwrap().0;
        assert_eq!(told.len(), 1, "{told:?}");
        let text = told[0]["text"].as_str().unwrap();
        assert!(
            text.contains("Undelivered") && text.contains("also this"),
            "{text}"
        );
    }
);

isolated_test!(mail_for_a_launch_that_came_to_nothing_is_reported, async {
    script(
        "claude",
        r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
IFS= read -r record || exit 2
if [ "$HELDOUT_AGENT" = w1 ]; then
  : > reading
  while [ ! -f go ]; do /bin/sleep 0.02; done
  exit 1
fi
echo '{"type":"system","subtype":"init","session_id":"s"}'
printf '{"isReplay":true,%s\n' "${record#?}"
echo '{"type":"result","result":"answered"}'
"#,
    );
    let (app, _lead) = run("nothing.db").await;
    queue(&app, "work").await.unwrap();
    file("reading").await;
    let mail = json!({"worker":"w1","message":"also this"});
    invoke(&app, Some("r"), None, "worker_send", &mail)
        .await
        .unwrap();
    fs::write("go", "").unwrap();
    state(&app, "t1", "done").await;
    let told = app.store.pending_messages("r".into(), now_ms()).await;
    let told = told.unwrap().0;
    assert_eq!(told.len(), 2, "{told:?}");
    let text = told[0]["text"].as_str().unwrap();
    assert!(
        text.contains("Undelivered") && text.contains("also this"),
        "{text}"
    );
    assert_eq!(
        (&told[0]["from"], &told[0]["kind"]),
        (&json!("w1"), &json!("note"))
    );
});

isolated_test!(a_locked_database_neither_ends_nor_strands_an_agent, async {
    // The agent goes on after its session was named, and finishes while nothing can be saved.
    claude("while [ ! -f go ]; do /bin/sleep 0.02; done\n: > finished");
    let (app, _lead) = run("busy.db").await;
    queue(&app, "work").await.unwrap();
    working(&app, "w1").await;
    let other = lock("busy.db");
    fs::write("go", "").unwrap();
    file("finished").await;
    refused_write(&app).await;
    other.execute_batch("ROLLBACK").unwrap();
    state(&app, "t1", "done").await;
    assert_eq!(worker(&app, "w1").await["status"], "idle");
    let mail = app.store.pending_messages("r".into(), now_ms()).await;
    let results: Vec<_> = mail.unwrap().0;
    assert_eq!(results.len(), 1, "{results:?}");
    assert_eq!(reply_in(&results[0]), "answered");
});

isolated_test!(
    an_agent_that_ended_while_heldout_was_busy_has_not_failed,
    async {
        // The session is named, confirmed and answered while the ledger is locked, and the client ends.
        script(
            "claude",
            r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
IFS= read -r record || exit 2
: > reading
while [ ! -f go ]; do /bin/sleep 0.02; done
echo '{"type":"system","subtype":"init","session_id":"s"}'
printf '{"isReplay":true,%s\n' "${record#?}"
echo '{"type":"result","result":"answered"}'
"#,
        );
        let (app, _lead) = run("slow.db").await;
        queue(&app, "work").await.unwrap();
        file("reading").await;
        let other = lock("slow.db");
        let client = pid(&app, "w1").unwrap();
        fs::write("go", "").unwrap();
        reaped(client).await;
        // Longer than Heldout waits for the output of a client that has ended.
        for _ in 0..45 {
            tick().await;
        }
        other.execute_batch("ROLLBACK").unwrap();
        state(&app, "t1", "done").await;
        assert_eq!(row(&app, "t1").await.result.as_deref(), Some("answered"));
    }
);

isolated_test!(an_agent_never_runs_for_a_task_that_was_not_claimed, async {
    claude(WAIT);
    let (app, _lead) = run("claim.db").await;
    // Refuses the claim itself, after everything before it was saved.
    let other = rusqlite::Connection::open("claim.db").unwrap();
    other
        .execute_batch(
            "CREATE TRIGGER refuse BEFORE INSERT ON tasks WHEN new.state = 'in_progress'
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )
        .unwrap();
    queue(&app, "work").await.unwrap();
    state(&app, "t1", "failed").await;
    assert_eq!(app.workers.busy(None), 0, "{:?}", app.workers.list());
    assert!(!Path::new("w1.starts").exists() && !Path::new("w2.starts").exists());
});

isolated_test!(garbage_and_huge_lines_do_not_end_an_agent, async {
    claude(
        r#"printf 'not json \377\376\n'
/usr/bin/head -c 9000000 /dev/zero | /usr/bin/tr '\0' 'x'; echo"#,
    );
    let (app, _lead) = run(":memory:").await;
    queue(&app, "work").await.unwrap();
    state(&app, "t1", "done").await;
    assert_eq!(row(&app, "t1").await.result.as_deref(), Some("answered"));
});

isolated_test!(a_bug_in_following_an_agent_fails_its_task, async {
    claude("echo heldout-test-panic\n/bin/sleep 30");
    let (app, _lead) = run(":memory:").await;
    queue(&app, "work").await.unwrap();
    state(&app, "t1", "failed").await;
    assert_eq!(app.workers.busy(None), 0);
    // It was killed.
    let pid = fs::read_to_string("w1.pids").unwrap();
    reaped(pid.trim().parse().unwrap()).await;
});

isolated_test!(the_ledger_says_why_an_agent_ended, async {
    let (app, _lead) = run("why.db").await;
    let cases = [
        ("rate", "API Error: 529 overloaded", "provider_error"),
        ("long", "Prompt is too long", "context_exhausted"),
        ("limit", "You hit your usage limit", "rate_limited"),
    ];
    for (n, (_, said, _)) in cases.iter().enumerate() {
        claude(&format!(
            r#"echo '{{"type":"result","is_error":true,"result":"{said}"}}'; exit 1"#
        ));
        queue(&app, said).await.unwrap();
        state(&app, &format!("t{}", n + 1), "failed").await;
    }
    claude("exit 3");
    queue(&app, "exit").await.unwrap();
    state(&app, "t4", "failed").await;
    claude(WAIT);
    queue(&app, "stop").await.unwrap();
    working(&app, "w5").await;
    invoke(
        &app,
        Some("r"),
        None,
        "worker_stop",
        &json!({"worker":"w5"}),
    )
    .await
    .unwrap();
    let codes: Vec<_> = events("why.db").into_iter().map(|e| e.1.unwrap()).collect();
    let mut expected: Vec<_> = cases.iter().map(|c| c.2).collect();
    expected.extend(["exited", "cancelled"]);
    assert_eq!(codes, expected);
    // The Orchestrator reads the reason with the result.
    let mail = app.store.pending_messages("r".into(), now_ms()).await;
    let fourth = mail.unwrap().0.into_iter().find(|m| m["from"] == "w4");
    let text = fourth.unwrap()["text"].as_str().unwrap().to_owned();
    assert!(text.contains("exit status: 3"), "{text}");
});

isolated_test!(an_agent_that_compacts_says_so_and_is_left_alone, async {
    claude(
        r#"echo '{"type":"system","subtype":"status","status":"compacting"}'
while [ ! -f go ]; do /bin/sleep 0.02; done
echo '{"type":"system","subtype":"status","status":null,"compact_result":"success"}'
while [ ! -f end ]; do /bin/sleep 0.02; done"#,
    );
    let (app, _lead) = run(":memory:").await;
    let mut viewer = Viewer::open(&app, Some("r")).await;
    queue(&app, "work").await.unwrap();
    let rows = viewer.until(|r| r.get("worker_state").is_some()).await;
    let shown = &rows.last().unwrap()["worker_state"];
    assert_eq!(shown["state"], "waiting");
    assert_eq!(shown["reason"], "Compacting its context");
    assert_eq!(worker(&app, "w1").await["status"], "working");
    fs::write("go", "").unwrap();
    let rows = viewer.until(|r| r.get("worker_state").is_some()).await;
    assert_eq!(rows.last().unwrap()["worker_state"]["state"], "working");
    fs::write("end", "").unwrap();
    state(&app, "t1", "done").await;
});

isolated_test!(only_a_full_disk_is_called_low_disk_space, async {
    let (app, _lead) = run(":memory:").await;
    let config = crate::config_dir().join("config.json");
    fs::create_dir_all(crate::config_dir()).unwrap();
    fs::write(&config, "{ not json").unwrap();
    queue(&app, "settings").await.unwrap();
    let waits = row(&app, "t1").await;
    assert_eq!(waits.state.as_str(), "queued");
    assert_eq!(waits.reason.as_deref(), Some("Settings cannot be read"));
    fs::write(&config, "{}").unwrap();
    app.kick();
    state(&app, "t1", "done").await;

    let gone = json!({"tasks":[{"title":"gone","prompt":"gone","kind":"explore","cwd":"/nowhere/at/all",
        "model":"claude-sonnet-5-5"}]});
    invoke(&app, Some("r"), None, "task_queue", &gone)
        .await
        .unwrap();
    state(&app, "t2", "failed").await;
    let why = row(&app, "t2").await.result.unwrap();
    assert!(why.contains("/nowhere/at/all"), "{why}");
});

isolated_test!(launches_that_fail_use_no_start, async {
    let (app, _lead) = run(":memory:").await;
    // Logged in, and gone by the time it should run.
    script(
        "claude",
        "#!/bin/sh\necho '{\"loggedIn\":true}'\n/bin/rm \"$HELDOUT_HOME/claude\"\n",
    );
    queue(&app, "work").await.unwrap();
    state(&app, "t1", "failed").await;
    assert_eq!(app.store.starts("r".into()).await.unwrap().used, 0);
    let told = super::queue::notes(&app, "r").await;
    assert!(told.contains("Task t1 \"work\" could not start"), "{told}");
});

isolated_test!(only_a_failure_of_the_agent_steers_the_router, async {
    let (app, _lead) = run(":memory:").await;
    claude(WAIT);
    for (n, how) in ["worker_stop", "task_cancel", "task_done"]
        .iter()
        .enumerate()
    {
        let (id, task) = (format!("w{}", n + 1), format!("t{}", n + 1));
        queue(&app, how).await.unwrap();
        working(&app, &id).await;
        let (from, args) = match *how {
            "worker_stop" => (None, json!({"worker":id})),
            "task_cancel" => (None, json!({"task":task})),
            _ => (
                Some(id.as_str()),
                json!({"summary":"no","outcome":"failed"}),
            ),
        };
        invoke(&app, Some("r"), from, how, &args).await.unwrap();
        fs::write(format!("{id}.go"), "").unwrap();
        let ended = if *how == "task_done" {
            "failed"
        } else {
            "cancelled"
        };
        state(&app, &task, ended).await;
        assert_eq!(
            app.store.failures(now_ms()).await.unwrap(),
            Vec::<Value>::new(),
            "{how}"
        );
    }
    // Trying the same brief again says that the agent, not the brief, was at fault.
    let again = json!({"task":"t3"});
    invoke(&app, Some("r"), None, "task_retry", &again)
        .await
        .unwrap();
    assert_eq!(app.store.failures(now_ms()).await.unwrap().len(), 1);
    working(&app, "w4").await;
    claude("exit 3");
    queue(&app, "crash").await.unwrap();
    for _ in 0..500 {
        if app.store.failures(now_ms()).await.unwrap().len() == 2 {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("a crash was not counted");
});

isolated_test!(a_restart_keeps_what_failures_teach, async {
    let report = |worker: &str, blame: &str, kind: &str| json!({"worker":worker,"blame":blame,"kind":kind,"explanation":"wrong"});
    let limit = r#"echo '{"type":"result","is_error":true,"result":"Usage limit reached, resets in 5 hours"}'; exit 1"#;
    // What the agent does, the tool calls that follow and what is recorded then.
    let cases = [
        ("exit 3", vec![], ("worker", "exited")),
        (
            "",
            // A corrected report replaces the first one.
            vec![
                ("report_failure", report("w2", "worker", "too_slow")),
                ("report_failure", report("w2", "worker", "wrong_result")),
            ],
            ("worker", "wrong_result"),
        ),
        (
            "",
            vec![("report_failure", report("w3", "orchestrator", "incomplete"))],
            ("orchestrator", "incomplete"),
        ),
        (limit, vec![], ("worker", "rate_limited")),
    ];
    let (mut app, mut lead) = run("learn.db").await;
    for (n, (does, calls, (blame, cause))) in cases.into_iter().enumerate() {
        claude(does);
        queue(&app, "work").await.unwrap();
        let ended = if does.is_empty() { "done" } else { "failed" };
        state(&app, &format!("t{}", n + 1), ended).await;
        for (tool, args) in calls {
            invoke(&app, Some("r"), None, tool, &args).await.unwrap();
        }
        while app.store.failures(now_ms()).await.unwrap().len() <= n {
            sleep(Duration::from_millis(10)).await;
        }
        let known = app.store.failures(now_ms()).await.unwrap();
        assert_eq!(known.len(), n + 1);
        let new = known.iter().max_by_key(|f| f["at"].as_i64()).unwrap();
        assert_eq!(
            (&new["blame"], &new["cause"]),
            (&blame.into(), &cause.into())
        );
        let (counts, facts) = (
            app.store.failure_counts(now_ms()).await.unwrap(),
            app.facts().await.unwrap(),
        );
        let refused =
            |facts: &crate::router::Facts| facts.check("claude-sonnet-5-5", None).is_err();
        assert_eq!(refused(&facts), does == limit);
        let learned = |guide: String| {
            let line = guide.lines().find(|l| l.contains("claude-sonnet-5-5"));
            line.unwrap_or_default().to_owned()
        };
        let guide = learned(app.routing_guide("r", LEAD).await.unwrap());

        app.shutdown_workers().await;
        drop(lead);
        app.store.close().await.unwrap();
        (app, lead) = run("learn.db").await;
        assert_eq!(app.store.failures(now_ms()).await.unwrap(), known);
        assert_eq!(app.store.failure_counts(now_ms()).await.unwrap(), counts);
        assert_eq!(refused(&app.facts().await.unwrap()), does == limit);
        assert_eq!(learned(app.routing_guide("r", LEAD).await.unwrap()), guide);
    }
    // The ID stays the same too, so a correction after the restart adds nothing.
    let again = report("w2", "worker", "broke_something");
    invoke(&app, Some("r"), None, "report_failure", &again)
        .await
        .unwrap();
    let known = app.store.failures(now_ms()).await.unwrap();
    assert_eq!(known.len(), 4);
    assert!(known.iter().any(|f| f["cause"] == "broke_something"));
});
