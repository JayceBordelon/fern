//! The task queue with real monitors and stub workers. No ports, no real harness.
use super::*;
use crate::{
    daemon::relay::Connection,
    tasks::{FAULT, RESTS},
};
use std::{
    path::Path,
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
};
use tokio::time::{Instant, sleep};

pub(super) fn limits(limits: Value) {
    fs::create_dir_all(crate::config_dir()).unwrap();
    let config = json!({ "limits": limits }).to_string();
    fs::write(crate::config_dir().join("config.json"), config).unwrap();
}

pub(super) async fn open(database: &str) -> App {
    let app = Daemon::new(
        Store::open(database.as_ref()).await.unwrap(),
        HashMap::new(),
        None,
    );
    app.initialize_workers().await.unwrap();
    app
}

pub(super) fn connect(app: &App, run: &str) -> Arc<Connection> {
    app.connect_lead(run, true, std::process::id() as i32)
        .unwrap()
}

pub(super) fn task(prompt: &str) -> Value {
    json!({"title":prompt,"prompt":prompt,"kind":"implement","workspace":"shared",
        "model":"claude-sonnet-5-5"})
}

pub(super) fn read_only(prompt: &str) -> Value {
    let mut task = task(prompt);
    task["kind"] = "explore".into();
    task
}

pub(super) async fn lead(app: &App, run: &str, name: &str, args: Value) -> Result<Value> {
    invoke(app, Some(run), None, name, &args).await
}

pub(super) async fn worker(
    app: &App,
    run: &str,
    id: &str,
    name: &str,
    args: Value,
) -> Result<Value> {
    invoke(app, Some(run), Some(id), name, &args).await
}

pub(super) async fn queue(app: &App, run: &str, tasks: Vec<Value>) -> Vec<Value> {
    let reply = lead(app, run, "task_queue", json!({ "tasks": tasks }))
        .await
        .unwrap();
    reply["tasks"].as_array().unwrap().clone()
}

pub(super) async fn row(app: &App, run: &str, id: &str) -> Value {
    let list = lead(app, run, "task_list", json!({})).await.unwrap();
    let rows = list["tasks"].as_array().unwrap();
    rows.iter()
        .find(|t| t["task"] == id)
        .unwrap_or_else(|| panic!("no {id}: {list}"))
        .clone()
}

/// Waits until a task reads as expected.
pub(super) async fn until(app: &App, run: &str, id: &str, field: &str, expected: &str) -> Value {
    for _ in 0..800 {
        let row = row(app, run, id).await;
        if row[field] == expected {
            return row;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!(
        "{id} never had {field}={expected}: {}",
        row(app, run, id).await
    );
}

pub(super) fn go(worker: &str) {
    fs::write(format!("{worker}.go"), "").unwrap();
}

pub(super) async fn inbox(app: &App, run: &str) -> Vec<Value> {
    app.store
        .pending_messages(run.into(), now_ms() + 60_000)
        .await
        .unwrap()
        .0
}

isolated_test!(claim_order_holds_and_dependencies, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut after = task("hold-for-go after the first");
    after["after"] = json!(["#0"]);
    let mut held = task("hold-for-go held");
    held["hold"] = true.into();
    let rows = queue(
        &app,
        "r",
        vec![
            task("hold-for-go one"),
            after,
            held,
            task("hold-for-go four"),
        ],
    )
    .await;
    let states: Vec<_> = rows.iter().map(|t| (&t["state"], &t["reason"])).collect();
    assert_eq!(states[0], (&json!("in_progress"), &Value::Null));
    assert_eq!(states[1], (&json!("queued"), &json!("After t1")));
    assert_eq!(states[2], (&json!("queued"), &json!("Held for review")));
    assert_eq!(
        states[3],
        (&json!("queued"), &json!("Waiting for a free agent"))
    );

    // Position decides between ready tasks, and t2 is ready once t1 is accepted.
    go("w1");
    let fourth = until(&app, "r", "t4", "state", "in_progress").await;
    assert_eq!(fourth["claimed_by"], "w2");
    let first = row(&app, "r", "t1").await;
    assert_eq!(
        (&first["state"], &first["reason"], &first["accepted"]),
        (&json!("done"), &json!("Not accepted yet"), &json!(false))
    );
    // A pass says why the others wait after it has started what it can.
    let second = until(&app, "r", "t2", "reason", "After t1 is accepted").await;
    assert_eq!(second["state"], "queued");
    accept(&app, "r", "t1").await;
    let second = row(&app, "r", "t2").await;
    assert_eq!(second["reason"], "Waiting for a free agent");
    queue(&app, "r", vec![task("hold-for-go five")]).await;
    go("w2");
    let second = until(&app, "r", "t2", "state", "in_progress").await;
    assert_eq!(second["claimed_by"], "w3");
    assert_eq!(row(&app, "r", "t5").await["state"], "queued");
    go("w3");
    until(&app, "r", "t5", "state", "in_progress").await;
    go("w4");
    until(&app, "r", "t5", "state", "done").await;
    assert_eq!(row(&app, "r", "t3").await["reason"], "Held for review");
    let released = lead(&app, "r", "task_release", json!({"task":"t3"}))
        .await
        .unwrap();
    assert_eq!(released["state"], "in_progress");
    assert!(
        lead(&app, "r", "task_release", json!({"task":"t3"}))
            .await
            .is_err()
    );
    go("w5");
    until(&app, "r", "t3", "state", "done").await;

    // Claiming takes a queued task out of the dispatcher's hands.
    let mut mine = task("mine");
    mine["hold"] = true.into();
    queue(&app, "r", vec![mine]).await;
    let held = lead(&app, "r", "task_claim", json!({"task":"t6"})).await;
    assert!(held.unwrap_err().to_string().contains("Held for review"));
    lead(&app, "r", "task_release", json!({"task":"t6"}))
        .await
        .unwrap();
});

isolated_test!(open_children_and_start_limits, async {
    limits(json!({"open":3,"starts":2,"children":1,"depth":2}));
    let app = open("starts.db").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    let child = |prompt: &str| json!({"tasks":[read_only(prompt)]});
    worker(&app, "r", "w1", "task_queue", child("hold-for-go child"))
        .await
        .unwrap();
    let error = worker(&app, "r", "w1", "task_queue", child("another"))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("1 open child tasks"), "{error}");
    let error = worker(&app, "r", "w2", "task_queue", child("too deep"))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("depth limit of 2"), "{error}");
    let error = lead(
        &app,
        "r",
        "task_queue",
        json!({"tasks":[task("a"), task("b")]}),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("3 open tasks"), "{error}");

    // Both starts are used, so the next task waits and the Orchestrator hears once.
    let third = queue(&app, "r", vec![task("hold-for-go third")]).await;
    assert_eq!(third[0]["reason"], "Start limit reached");
    go("w2");
    until(&app, "r", "t2", "state", "done").await;
    let notes = inbox(&app, "r").await;
    let told = notes.iter().filter(|m| m["from"] == "heldout").count();
    assert_eq!(told, 1, "{notes:?}");
    // It is tried again without any change, because the count begins again every day.
    assert!(app.dispatch().await.unwrap());
    rusqlite::Connection::open("starts.db")
        .unwrap()
        .execute_batch("UPDATE run_counters SET day = day - 1")
        .unwrap();
    app.dispatch().await.unwrap();
    until(&app, "r", "t3", "state", "in_progress").await;
    let extended = lead(&app, "r", "queue_extend", json!({})).await.unwrap();
    assert_eq!(extended["starts_left"], 61);
});

isolated_test!(ownership_and_cascading_cancel, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(
        &app,
        "r",
        vec![task("hold-for-go parent"), task("hold-for-go other")],
    )
    .await;
    let mut later = read_only("later");
    later["hold"] = true.into();
    let children = json!({"tasks":[read_only("hold-for-go child"), later]});
    worker(&app, "r", "w1", "task_queue", children)
        .await
        .unwrap();
    let child = row(&app, "r", "t3").await;
    assert_eq!(child["created_by"], "w1");
    assert_eq!(child["parent_task_id"], "t1");
    let agents = app.store.replay_start(Some("r".into())).await.unwrap().1;
    let agent = agents.iter().find(|a| a["agent_id"] == "w3").unwrap();
    assert_eq!(
        (&agent["parent_id"], &agent["task_id"]),
        (&json!("w1"), &json!("t3"))
    );

    // A worker sees its own subtree and acts only on its own children.
    let seen = worker(&app, "r", "w1", "task_list", json!({}))
        .await
        .unwrap();
    let ids: Vec<_> = seen["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["task"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["t3", "t4"]);
    for (id, name, args) in [
        ("w2", "task_cancel", json!({"task":"t3"})),
        ("w2", "task_release", json!({"task":"t4"})),
        ("w1", "task_cancel", json!({"task":"t2"})),
        ("w1", "task_cancel", json!({"task":"t1"})),
        ("w3", "task_retry", json!({"task":"t1"})),
    ] {
        let error = worker(&app, "r", id, name, args).await.unwrap_err();
        assert!(
            error.to_string().contains("not a task you queued"),
            "{error}"
        );
    }
    assert!(
        worker(&app, "r", "w2", "worker_status", json!({"worker":"w3"}))
            .await
            .is_err()
    );
    assert!(
        worker(&app, "r", "w1", "worker_status", json!({"worker":"w3"}))
            .await
            .is_ok()
    );

    let cancelled = lead(&app, "r", "task_cancel", json!({"task":"t1"}))
        .await
        .unwrap();
    assert_eq!(cancelled["cancelled"], json!(["t1", "t3", "t4"]));
    for id in ["t1", "t3", "t4"] {
        assert_eq!(row(&app, "r", id).await["state"], "cancelled");
    }
    for worker in app.workers.list() {
        let running = !worker["pid"].is_null();
        assert_eq!(running, worker["id"] == "w2", "{worker}");
    }
    lead(&app, "r", "worker_stop", json!({"worker":"w2"}))
        .await
        .unwrap();
    assert_eq!(row(&app, "r", "t2").await["state"], "cancelled");
});

isolated_test!(a_parent_that_ends_cancels_only_its_open_children, async {
    let app = open(":memory:").await;
    for (run, end) in [("a", "cancelled"), ("b", "failed")] {
        let _lead = connect(&app, run);
        queue(&app, run, vec![task("hold-for-go parent")]).await;
        let mut held = read_only("later");
        held["hold"] = true.into();
        let children = json!({"tasks":[read_only("child"), read_only("reject"), held]});
        worker(&app, run, "w1", "task_queue", children)
            .await
            .unwrap();
        until(&app, run, "t2", "state", "done").await;
        until(&app, run, "t3", "state", "failed").await;
        if end == "cancelled" {
            let stop = json!({"worker":"w1"});
            lead(&app, run, "worker_stop", stop).await.unwrap();
        } else {
            let workers = app.workers.list();
            let mut pids = workers.iter().filter_map(|w| w["pid"].as_i64());
            let pid = pids.next().unwrap() as i32;
            assert_eq!(pids.next(), None, "only the parent runs: {workers:?}");
            // SAFETY: the process is the stub client of this test.
            assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
        }
        until(&app, run, "t1", "state", end).await;
        for (id, state) in [("t2", "done"), ("t3", "failed"), ("t4", "cancelled")] {
            assert_eq!(row(&app, run, id).await["state"], state, "{id} of {run}");
        }
        let late = json!({"task":"t3"});
        let refused = worker(&app, run, "w1", "task_cancel", late).await;
        let refused = refused.unwrap_err().to_string();
        assert!(refused.contains("Only a running worker"), "{refused}");
    }
});

isolated_test!(a_parent_waits_and_resumes_with_both_results, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    let children =
        json!({"tasks":[read_only("hold-for-go first"), read_only("hold-for-go second")]});
    worker(&app, "r", "w1", "task_queue", children)
        .await
        .unwrap();
    go("w1");
    until(&app, "r", "t1", "status", "waiting").await;
    assert_eq!(app.workers.busy(Some("r")), 2);
    go("w2");
    until(&app, "r", "t2", "state", "done").await;
    assert!(!fs::exists("w1.resumed").unwrap(), "one child still runs");
    go("w3");
    until(&app, "r", "t1", "state", "done").await;
    let bundle = fs::read_to_string("w1.resumed").unwrap();
    assert!(bundle.contains("t2") && bundle.contains("t3"), "{bundle}");
    assert_eq!(bundle.matches("went").count(), 2, "{bundle}");
    // Children report to their parent, so the Orchestrator hears only of the root task.
    let done: Vec<_> = inbox(&app, "r")
        .await
        .into_iter()
        .filter(|m| m["kind"] == "done")
        .map(|m| m["from"].clone())
        .collect();
    assert_eq!(done, [json!("w1")]);
});

isolated_test!(
    a_failed_child_goes_to_the_parent_and_a_retry_keeps_its_model,
    async {
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![task("hold-for-go parent")]).await;
        let child = json!({"tasks":[read_only("reject")]});
        worker(&app, "r", "w1", "task_queue", child).await.unwrap();
        let failed = until(&app, "r", "t2", "state", "failed").await;
        assert_eq!(failed["reason"], "Worker failed");
        assert_eq!(failed["effort"], "medium");
        assert_eq!(row(&app, "r", "t1").await["state"], "in_progress");
        let again = json!({"task":"t2","prompt":"hold-for-go again"});
        let retried = worker(&app, "r", "w1", "task_retry", again).await.unwrap();
        assert_eq!(retried["claimed_by"], "w3");
        let retried = row(&app, "r", "t2").await;
        assert_eq!(
            (
                &retried["model"],
                &retried["effort"],
                &retried["effort_source"]
            ),
            (&failed["model"], &json!("medium"), &json!("default"))
        );
        assert_eq!(retried["attempt"], 2);
    }
);

isolated_test!(
    a_child_is_never_more_privileged_and_writers_start_from_a_commit,
    async {
        use crate::failures::git;
        git(".", &["init", "-b", "main"]).await.unwrap();
        git(".", &["config", "user.name", "Test"]).await.unwrap();
        git(".", &["config", "user.email", "test@example.org"])
            .await
            .unwrap();
        fs::write(".gitignore", "*\n!kept\n").unwrap();
        git(".", &["commit", "--allow-empty", "-m", "fixture"])
            .await
            .unwrap();
        // A branch left behind by an earlier daemon is never reused.
        git(".", &["branch", "heldout/r/w1"]).await.unwrap();
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let mut restricted = read_only("hold-for-go restricted");
        restricted["full_access"] = false.into();
        let rows = queue(&app, "r", vec![restricted, task("hold-for-go full")]).await;
        assert_eq!(rows[0]["worker"], "w2");
        let (reader, writer) = ("w2", "w3");

        let child = |mut task: Value| {
            task.as_object_mut().unwrap().remove("workspace");
            json!({"tasks":[task]})
        };
        let error = worker(&app, "r", reader, "task_queue", child(task("edit")))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("read-only"), "{error}");
        let mut outside = read_only("look");
        outside["cwd"] = "/".into();
        let error = worker(&app, "r", reader, "task_queue", child(outside))
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("inside your directory"),
            "{error}"
        );
        let look = worker(&app, "r", reader, "task_queue", child(read_only("look")))
            .await
            .unwrap();
        assert_eq!(look["tasks"][0]["access"]["full"], false, "{look}");

        fs::write("kept", "uncommitted").unwrap();
        let error = worker(&app, "r", writer, "task_queue", child(task("edit")))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("Commit your changes"), "{error}");
        let shared = json!({"tasks":[task("edit")]});
        let error = worker(&app, "r", writer, "task_queue", shared)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("their own workspace"), "{error}");
        git(".", &["add", "kept"]).await.unwrap();
        git(".", &["commit", "-m", "kept"]).await.unwrap();
        let edit = worker(&app, "r", writer, "task_queue", child(task("edit")))
            .await
            .unwrap();
        let branch = edit["tasks"][0]["workspace"]["branch"].as_str().unwrap();
        assert!(branch.starts_with("heldout/r/w"), "{edit}");
    }
);

isolated_test!(
    an_agent_starts_in_a_repository_with_a_branch_heldout,
    async {
        use crate::failures::git;
        let user = ["-c", "user.name=Test", "-c", "user.email=test@example.org"];
        let commit = [&user[..], &["commit", "--allow-empty", "-m", "fixture"]].concat();
        git(".", &["init", "-b", "heldout"]).await.unwrap();
        git(".", &commit).await.unwrap();
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let mut edit = task("hold-for-go");
        edit["workspace"] = "own".into();
        let rows = queue(&app, "r", vec![edit]).await;
        let place = &rows[0]["workspace"];
        assert_eq!(place["branch"], "heldout-agents/r/w1", "{rows:?}");
        let branch = ["symbolic-ref", "--short", "HEAD"];
        let own = git(place["path"].as_str().unwrap(), &branch).await.unwrap();
        assert_eq!(own, "heldout-agents/r/w1");
        assert_eq!(git(".", &branch).await.unwrap(), "heldout");
    }
);

isolated_test!(a_restart_ends_what_was_working_and_keeps_the_queue, async {
    // The client of `w2` never gets as far as naming a session.
    stub(&STUB.replace(
            "echo '{\"type\":\"system\",\"subtype\":\"init\"",
            "[ \"$HELDOUT_AGENT\" = w2 ] && exec /bin/sleep 30\necho '{\"type\":\"system\",\"subtype\":\"init\"",
        ));
    limits(json!({"running":4}));
    let app = open("queue.db").await;
    let connection = connect(&app, "r");
    let mut after = task("after the parent");
    after["after"] = json!(["#0"]);
    let tasks = vec![
        task("hold-for-go parent"),
        after,
        task("hold-for-go mute"),
        task("hold-for-go apart"),
    ];
    queue(&app, "r", tasks).await;
    let mut second = read_only("second child");
    second["after"] = json!(["#0"]);
    let children = json!({"tasks":[read_only("hold-for-go child"), second]});
    worker(&app, "r", "w1", "task_queue", children)
        .await
        .unwrap();
    queue(&app, "r", vec![task("hold-for-go later")]).await;
    for id in ["w1", "w3", "w4"] {
        session(&app, "r", id).await;
    }
    app.shutdown_workers().await;
    drop(connection);
    app.store.close().await.unwrap();

    // A second restart finds nothing left to do.
    let app = open("queue.db").await;
    app.store.close().await.unwrap();
    let app = open("queue.db").await;
    for (id, state, reason) in [
        ("t1", "cancelled", "Interrupted by a restart"),
        ("t2", "queued", "Dependency cancelled"),
        ("t3", "cancelled", "Interrupted by a restart"),
        ("t4", "cancelled", "Interrupted by a restart"),
        ("t5", "cancelled", "Interrupted by a restart"),
        ("t6", "cancelled", "Interrupted by a restart"),
        ("t7", "queued", "Paused"),
    ] {
        let task = until(&app, "r", id, "reason", reason).await;
        assert_eq!(task["state"], state, "{task}");
    }
    assert!(!fs::exists("w1.resumed").unwrap());
    let told = notes(&app, "r").await;
    assert_eq!(told.matches("Interrupted by a restart.").count(), 3);
    let blocked = "\"after the parent\" cannot start because t1 was interrupted by a restart.";
    assert!(told.contains(blocked), "{told}");

    // The queue goes on with an Orchestrator, and only it starts the others again.
    let _lead = connect(&app, "r");
    until(&app, "r", "t7", "state", "in_progress").await;
    let message = json!({"worker":"w2","message":"Go on."});
    assert!(lead(&app, "r", "worker_send", message).await.is_err());
    for id in ["t3", "t4"] {
        lead(&app, "r", "task_retry", json!({"task":id}))
            .await
            .unwrap();
        let again = until(&app, "r", id, "state", "in_progress").await;
        assert_eq!(
            (&again["attempt"], &again["effort"]),
            (&json!(1), &json!("medium")),
            "a restart counts neither as an attempt nor against the model"
        );
    }
    assert_eq!(
        app.store.failures(now_ms()).await.unwrap(),
        Vec::<Value>::new()
    );
    let message = json!({"worker":"w1","message":"Go on."});
    lead(&app, "r", "worker_send", message).await.unwrap();
    until(&app, "r", "t1", "state", "done").await;
    let resumed = fs::read_to_string("w1.resumed").unwrap();
    let child = "\\\"hold-for-go child\\\" was interrupted by a restart";
    assert!(resumed.contains(child), "{resumed}");
});

isolated_test!(
    a_new_orchestrator_takes_over_the_agents_of_one_that_left,
    async {
        let app = open(":memory:").await;
        let gone = connect(&app, "r");
        let tasks = ["hold-for-go one", "hold-for-go two"].map(task);
        queue(&app, "r", tasks.into()).await;
        for id in ["w1", "w2"] {
            session(&app, "r", id).await;
        }
        let run = || app.status()["runs"][0].clone();
        assert_eq!(run()["orchestrator"], true);
        drop(gone);
        let left = run();
        assert_eq!(
            (&left["run"], &left["status"], &left["orchestrator"]),
            (&json!("r"), &json!("active"), &json!(false))
        );
        go("w1");
        until(&app, "r", "t1", "state", "done").await;

        let _lead = connect(&app, "r");
        assert_eq!(run()["orchestrator"], true);
        let results = inbox(&app, "r").await;
        assert_eq!(results.len(), 1, "{results:?}");
        assert_eq!(
            (&results[0]["from"], &results[0]["kind"]),
            (&json!("w1"), &json!("done"))
        );
        lead(&app, "r", "task_cancel", json!({"task":"t2"}))
            .await
            .unwrap();
        until(&app, "r", "t2", "status", "stopped").await;
    }
);

isolated_test!(
    viewers_see_tasks_live_and_on_replay_but_inboxes_do_not,
    async {
        let app = open(":memory:").await;
        let connection = connect(&app, "r");
        let mut live = Viewer::open(&app, Some("r")).await;
        let mut all = Viewer::open(&app, None).await;
        queue(&app, "r", vec![task("hold-for-go live")]).await;
        let is_claimed = |r: &Value| r["task"]["state"] == "in_progress";
        let rows = live.until(is_claimed).await;
        let claimed = &rows.last().unwrap()["task"];
        assert_eq!(claimed["claimed_by"], "w1");
        assert_eq!(claimed["brief"], "hold-for-go live");
        assert_eq!(claimed["created_by"], "lead");
        assert!(
            rows.iter()
                .any(|r| r["agent"]["task_id"] == "t1" && r["agent"]["parent_id"] == "lead")
        );
        let everywhere = all.until(is_claimed).await;
        assert!(
            everywhere
                .iter()
                .filter_map(|r| r.get("task"))
                .all(|t| t.get("brief").is_none() && t.get("result").is_none())
        );

        let mut late = Viewer::open(&app, Some("r")).await;
        let replay = late.until(|r| r.get("queue").is_some()).await;
        assert!(replay.iter().any(|r| r["task"]["task_id"] == "t1"));
        let queue_row = &replay.last().unwrap()["queue"];
        assert_eq!(queue_row["running"], 1);
        assert_eq!(queue_row["starts_left"], 59);
        assert_eq!(queue_row["paused"], Value::Null);
        drop(connection);
        let paused = live.until(|r| !r["queue"]["paused"].is_null()).await;
        assert_eq!(paused.last().unwrap()["queue"]["run_id"], "r");

        let inbox_of = Params::from([("run".into(), "r".into()), ("to".into(), "w1".into())]);
        let response = stream(State(app.clone()), Query(inbox_of)).await.unwrap();
        let mut only = Viewer(response.into_body().into_data_stream());
        go("w1");
        until(&app, "r", "t1", "state", "done").await;
        app.record(|_| Ok(vec![messages::message("r", "lead", "w1", "note", "marker")]))
            .await
            .unwrap();
        let rows = only.until(|r| r["msg"]["text"] == "marker").await;
        assert!(
            rows.iter()
                .all(|r| r.get("task").is_none() && r.get("queue").is_none()),
            "{rows:?}"
        );
        let unbound = Params::from([("to".to_owned(), "w1".to_owned())]);
        assert!(stream(State(app.clone()), Query(unbound)).await.is_err());
    }
);

isolated_test!(
    a_question_referred_to_the_user_stays_flagged_until_answered,
    async {
        let app = open("refer.db").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![task("hold-for-go ask")]).await;
        let question = json!({"kind":"question","text":"Which one?"});
        let seq = worker(&app, "r", "w1", "tell_parent", question)
            .await
            .unwrap()["seq"]
            .clone();
        let mut viewer = Viewer::open(&app, Some("r")).await;
        // Replay is read as the viewer asks for it, so take the question before it changes.
        viewer.until(|r| r["msg"]["seq"] == seq).await;
        for args in [
            json!({"agent":"w2","seq":seq}),
            json!({"agent":"w1","seq":9999}),
            json!({"agent":"w1"}),
        ] {
            assert!(lead(&app, "r", "refer_to_user", args).await.is_err());
        }
        let denied = worker(
            &app,
            "r",
            "w1",
            "refer_to_user",
            json!({"agent":"w1","seq":seq}),
        )
        .await;
        assert!(denied.is_err());
        lead(&app, "r", "refer_to_user", json!({"agent":"w1","seq":seq}))
            .await
            .unwrap();
        let flagged = viewer.until(|r| r["msg"]["referred"] == true).await;
        let row = flagged.last().unwrap();
        assert_eq!(row.as_object().unwrap().len(), 1, "{row}");
        assert_eq!(row["msg"]["seq"], seq);
        assert_eq!(row["msg"]["kind"], "question");
        let mut late = Viewer::open(&app, Some("r")).await;
        late.until(|r| r["msg"]["seq"] == seq && r["msg"]["referred"] == true)
            .await;

        let answer = json!({"worker":"w1","message":"The first","re":seq});
        lead(&app, "r", "worker_send", answer).await.unwrap();
        let cleared = viewer
            .until(|r| r["msg"]["seq"] == seq && r["msg"]["kind"] == "question")
            .await;
        assert!(cleared.last().unwrap()["msg"].get("referred").is_none());
        let mut late = Viewer::open(&app, Some("r")).await;
        let replay = late.until(|r| r["msg"]["seq"] == seq).await;
        assert!(replay.last().unwrap()["msg"].get("referred").is_none());
    }
);

isolated_test!(queueing_tools_stop_at_the_depth_limit, async {
    limits(json!({"depth":2}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    let child = json!({"tasks":[read_only("hold-for-go child")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    for (id, offered) in [("w1", true), ("w2", false)] {
        let mut headers = HeaderMap::new();
        headers.insert("x-heldout-run", "r".parse().unwrap());
        headers.insert("x-heldout-agent", id.parse().unwrap());
        let message = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let response = dispatch(app.clone(), headers, message).await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let reply: Value = serde_json::from_slice(&body).unwrap();
        let tools = reply["result"]["tools"].as_array().unwrap();
        let has = |name: &str| tools.iter().any(|t| t["name"] == name);
        for name in [
            "task_queue",
            "task_retry",
            "task_cancel",
            "worker_status",
            "routing_guide",
        ] {
            assert_eq!(has(name), offered, "{id} {name}");
        }
        assert!(has("task_done") && has("tell_parent"));
        assert!(!has("queue_extend") && !has("refer_to_user") && !has("worker_stop"));
    }
    let guide = |id: &'static str| worker(&app, "r", id, "routing_guide", json!({}));
    assert!(guide("w1").await.is_ok());
    let error = guide("w2").await.unwrap_err().to_string();
    assert!(
        error.contains("Only an agent that can queue tasks"),
        "{error}"
    );
});

isolated_test!(
    a_finished_agents_folder_goes_and_a_message_brings_it_back,
    async {
        const HOUR: i64 = 3_600_000;
        repo().await;
        fs::write(".git/info/exclude", "*\n").unwrap();
        let app = open("folders.db").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![writer("one"), writer("hold-for-go two")]).await;
        until(&app, "r", "t1", "state", "done").await;
        soon("the end of w1", || app.workers.busy(Some("r")) == 1).await;
        let folder = |id: &str| crate::workspace::run_dir("r").unwrap().join(id);
        let (one, two) = (folder("w1"), folder("w2"));
        let reason = async |id: &str| {
            let tasks = app.store.tasks(Some("r".into())).await.unwrap();
            tasks.iter().find(|t| t.id == id).unwrap().wire()["folder"].clone()
        };
        let send = async |text: &str, wake: bool| {
            let args = json!({"worker":"w1","message":text,"wake":wake});
            lead(&app, "r", "worker_send", args).await.unwrap()
        };

        // Too early, open in the viewer, and seen by a daemon that does not know the agent.
        app.clean_finished(now_ms() + HOUR - 60_000).await.unwrap();
        app.store.session(chat("r")).await.unwrap();
        let session = tokio::spawn(crate::session::run(app.clone()));
        let window = app.session.open(json!({"op":"open"})).await.unwrap();
        let viewing = json!({"op":"viewing","agent":"w1"});
        assert!(app.session.call(viewing).await.unwrap().is_ok());
        app.clean_finished(now_ms() + HOUR).await.unwrap();
        let other = open(":memory:").await;
        other.clean_finished(now_ms() + 99 * HOUR).await.unwrap();
        assert!(one.exists() && two.exists());

        // The viewer closes with the window. Work that may still go back keeps its folder.
        drop(window);
        let stays = async |why: &str| {
            let kept = app.clean_folders("r").await.kept;
            kept.contains(&("w1".into(), why.into()))
        };
        while stays("Open in the viewer.").await {}
        assert!(stays("Task t1 is not accepted yet.").await);
        app.clean_finished(now_ms() + HOUR).await.unwrap();
        assert!(one.exists());
        accept(&app, "r", "t1").await;
        app.clean_finished(now_ms() + HOUR).await.unwrap();
        assert!(!one.exists() && two.exists());
        session.abort();
        assert_eq!(
            fs::read_dir(folder("."))
                .unwrap()
                .flatten()
                .filter(|e| { e.file_name().to_string_lossy().starts_with(".") })
                .count(),
            1,
            "only the marker of the run"
        );
        let branch = ["rev-parse", "--verify", "refs/heads/heldout/r/w1"];
        crate::failures::git(".", &branch).await.unwrap();
        // The app finds the branch there.
        let repository = |id: &str| app.workers.worktrees("r")[id]["repo"].clone();
        assert_eq!(repository("w1"), json!(fs::canonicalize(".git").unwrap()));
        assert!(repository("w2").is_null());

        // An unread message brings it back and keeps it, and the next one starts the client there.
        assert_eq!(send("for later", false).await["delivery"], "queued");
        app.clean_finished(now_ms() + 2 * HOUR).await.unwrap();
        assert!(one.join(".git").exists() && repository("w1").is_null());
        assert_eq!(send("now", true).await["delivery"], "resumed");
        soon("both messages", || {
            let read = fs::read_to_string(one.join("w1.resumed")).unwrap_or_default();
            read.contains("for later") && read.contains("now")
        })
        .await;
        until(&app, "r", "t1", "state", "done").await;
        soon("the end of w1", || app.workers.busy_in(&one).is_none()).await;
        accept(&app, "r", "t1").await;

        // What the client wrote there is ignored, so the folder stays and says why.
        let kept = app.clean_folders("r").await;
        assert_eq!(kept.removed, 0);
        let ignored = "Ignored files that are not build output: w1.resumed.";
        assert_eq!(kept.kept[0], ("w1".into(), ignored.into()));
        assert!(
            kept.kept[1].1.contains("w2 is not finished"),
            "{:?}",
            kept.kept
        );
        assert_eq!(reason("t1").await, ignored);
        assert!(reason("t2").await.is_null());
        fs::write(two.join("w2.go"), "").unwrap();
        until(&app, "r", "t2", "state", "done").await;
        soon("the end of w2", || app.workers.busy_in(&two).is_none()).await;
        accept(&app, "r", "t2").await;
        for file in [one.join("w1.resumed"), two.join("w2.go")] {
            fs::remove_file(file).unwrap();
        }
        // A folder that stayed is looked at once an hour.
        app.clean_finished(now_ms() + 2 * HOUR).await.unwrap();
        assert!(!one.exists() && !two.exists() && reason("t1").await.is_null());

        // The next daemon brings it back too, and knows it as the agent's own workspace.
        app.shutdown_workers().await;
        drop(_lead);
        app.store.close().await.unwrap();
        let app = open("folders.db").await;
        let _lead = connect(&app, "r");
        let args = json!({"worker":"w1","message":"again"});
        lead(&app, "r", "worker_send", args).await.unwrap();
        until(&app, "r", "t1", "state", "done").await;
        let saved: String = rusqlite::Connection::open("folders.db")
            .unwrap()
            .query_row(
                "SELECT json_extract(resume,'$.workspace') FROM worker_sessions
                 WHERE agent_id = 'w1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(saved, crate::local::workspace_id(&one).unwrap());

        // A task that is queued for a folder brings it back too.
        let mut review = read_only("review");
        review["cwd"] = json!(two);
        queue(&app, "r", vec![review]).await;
        until(&app, "r", "t3", "state", "done").await;
        soon("the end of w3", || app.workers.busy_in(&two).is_none()).await;
        assert_eq!(app.clean_folders("r").await.removed, 1);

        // Nobody is left to grade the first task, so its folder may go too.
        fs::remove_file(one.join("w1.resumed")).unwrap();
        let kept = app.clean_folders("r").await.kept;
        assert_eq!(kept, [("w1".into(), "Task t1 is not accepted yet.".into())]);
        drop(_lead);
        assert_eq!(app.clean_folders("r").await.removed, 1);
        assert!(!one.exists());
        app.shutdown_workers().await;
    }
);

isolated_test!(a_cancelled_agent_takes_no_message, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let tasks = vec![task("hold-for-go one"), task("reject"), task("linger")];
    queue(&app, "r", tasks).await;
    session(&app, "r", "w1").await;
    session(&app, "r", "w3").await;
    until(&app, "r", "t2", "state", "failed").await;
    let before = inbox(&app, "r").await.len();
    for (task, agent) in [("t1", "w1"), ("t2", "w2")] {
        let cancel = json!({ "task": task });
        lead(&app, "r", "task_cancel", cancel).await.unwrap();
        let send = |wake: bool| json!({"worker":agent,"message":"Go on.","wake":wake});
        let peer = json!({"to":agent,"kind":"note","text":"Go on."});
        for refused in [
            lead(&app, "r", "worker_send", send(true)).await,
            lead(&app, "r", "worker_send", send(false)).await,
            worker(&app, "r", "w3", "tell_worker", peer).await,
        ] {
            let why = refused.unwrap_err().to_string();
            let named = why.contains(agent) && why.contains(&format!("{task} is cancelled"));
            assert!(named, "{why}");
        }
        assert_eq!(pid(&app, agent), None);
        assert_eq!(row(&app, "r", task).await["state"], "cancelled");
    }
    // Only the end of the one that was working is news.
    assert_eq!(inbox(&app, "r").await.len(), before + 1);
});

isolated_test!(an_agent_without_its_folder_takes_no_message, async {
    repo().await;
    stub(
        r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
for last; do [ "$last" = --resume ] && : > "$HELDOUT_HOME/launched"; done
echo '{"type":"system","subtype":"init","session_id":"test-session"}'
IFS= read -r record || exit 2
echo "$record" >> "$HELDOUT_HOME/$HELDOUT_AGENT.read"
printf '{"isReplay":true,%s\n' "${record#?}"
case "$record" in *hold-for-go*) while [ ! -f "$HELDOUT_HOME/$HELDOUT_AGENT.go" ]; do /bin/sleep 0.02; done ;; esac
echo '{"type":"result","result":"done"}'
"#,
    );
    let app = open("gone.db").await;
    let _lead = connect(&app, "r");
    let tasks = ["before", "during", "hold-for-go live"].map(writer);
    queue(&app, "r", tasks.into()).await;
    for id in ["w1", "w2"] {
        until(&app, "r", id.replace('w', "t").as_str(), "state", "done").await;
        soon("the end of its process", || !app.workers.running("r", id)).await;
    }
    session(&app, "r", "w3").await;
    let folder = |id: &str| crate::workspace::run_dir("r").unwrap().join(id);
    let send = |id: &'static str| {
        let app = app.clone();
        tokio::spawn(async move {
            let args = json!({"worker":id,"message":"one more thing"});
            lead(&app, "r", "worker_send", args).await
        })
    };
    let refused = |id: &str, sent: Result<Value>| {
        let error = sent.unwrap_err().to_string();
        assert!(
            error.contains(&format!("The folder of {id} is gone")),
            "{error}"
        );
        let read = fs::read_to_string(format!("{id}.read")).unwrap();
        assert!(!read.contains("one more thing"), "{read}");
    };

    // Gone with its branch before the message, and gone under a process that still runs.
    for id in ["w1", "w3"] {
        fs::remove_dir_all(folder(id)).unwrap();
        crate::failures::git(".", &["update-ref", "-d", "refs/heads/heldout/r/w1"])
            .await
            .unwrap();
        refused(id, send(id).await.unwrap());
    }

    // Gone while the message is stored, so before its client is launched.
    let ledger = rusqlite::Connection::open("gone.db").unwrap();
    ledger.execute_batch("BEGIN IMMEDIATE").unwrap();
    let sent = send("w2");
    soon("the write", || app.log.try_lock().is_err()).await;
    fs::remove_dir_all(folder("w2")).unwrap();
    crate::failures::git(".", &["update-ref", "-d", "refs/heads/heldout/r/w2"])
        .await
        .unwrap();
    ledger.execute_batch("ROLLBACK").unwrap();
    refused("w2", sent.await.unwrap());
    assert!(!Path::new("launched").exists());
    let status = lead(&app, "r", "worker_status", json!({"worker":"w2"}))
        .await
        .unwrap();
    assert_eq!(
        (&status["status"], &status["pending"]),
        (&json!("idle"), &json!([]))
    );
    app.shutdown_workers().await;
});

/// Makes the working directory a repository that ignores everything in it.
pub(super) async fn repo() {
    use crate::failures::git;
    git(".", &["init", "-b", "main"]).await.unwrap();
    git(".", &["config", "user.name", "Test"]).await.unwrap();
    git(".", &["config", "user.email", "t@example.org"])
        .await
        .unwrap();
    fs::write(".gitignore", "*\n").unwrap();
    git(".", &["commit", "--allow-empty", "-m", "fixture"])
        .await
        .unwrap();
}

/// A task that writes in its own worktree.
pub(super) fn writer(prompt: &str) -> Value {
    let mut task = task(prompt);
    task.as_object_mut().unwrap().remove("workspace");
    task
}

/// Replaces the stub harness of this test.
fn stub(script: &str) {
    fs::write("claude", script).unwrap();
}

pub(super) async fn soon(what: &str, mut ready: impl FnMut() -> bool) {
    for _ in 0..3000 {
        if ready() {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("waited 30 s for {what}");
}

pub(super) async fn notes(app: &App, run: &str) -> String {
    let rows = inbox(app, run).await;
    let texts: Vec<_> = rows.iter().filter_map(|r| r["text"].as_str()).collect();
    texts.join("\n")
}

/// Waits until the Orchestrator was told all of `parts`.
async fn told(app: &App, run: &str, parts: &[&str]) {
    for _ in 0..1000 {
        let notes = notes(app, run).await;
        if parts.iter().all(|part| notes.contains(part)) {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("never told {parts:?}: {}", notes(app, run).await);
}

pub(super) async fn session(app: &App, run: &str, id: &str) {
    for _ in 0..500 {
        let status = lead(app, run, "worker_status", json!({"worker":id}))
            .await
            .unwrap();
        if !status["session"].is_null() {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("no session from {id}");
}

isolated_test!(writer_dependencies_are_held_until_released, async {
    repo().await;
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut after = read_only("hold-for-go b");
    after["after"] = json!(["#0"]);
    let rows = queue(&app, "r", vec![writer("hold-for-go a"), after]).await;
    let path = rows[0]["workspace"]["path"].as_str().unwrap();
    fs::write(format!("{path}/w1.go"), "").unwrap();
    until(&app, "r", "t1", "state", "done").await;
    assert_eq!(row(&app, "r", "t2").await["held"], false);
    // The one who accepts it reads it in the reply and gets no message.
    let reply = accept(&app, "r", "t1").await["next"].to_string();
    assert!(
        reply.contains("t2") && reply.contains("heldout/r/w1"),
        "{reply}"
    );
    // A whole pass starts everything that can start.
    app.dispatch().await.unwrap();
    let held = row(&app, "r", "t2").await;
    assert_eq!(
        (&held["state"], &held["held"]),
        (&json!("queued"), &json!(true))
    );
    let released = lead(&app, "r", "task_release", json!({"task":"t2"}))
        .await
        .unwrap();
    assert_eq!(released["state"], "in_progress");
});

isolated_test!(
    a_task_queued_after_acceptance_waits_for_the_merge_too,
    async {
        use crate::failures::git;
        repo().await;
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let rows = queue(&app, "r", vec![writer("hold-for-go a")]).await;
        let path = rows[0]["workspace"]["path"].as_str().unwrap();
        let commit = ["commit", "--allow-empty", "-m", "work"];
        git(path, &commit).await.unwrap();
        fs::write(format!("{path}/w1.go"), "").unwrap();
        until(&app, "r", "t1", "state", "done").await;
        accept(&app, "r", "t1").await;

        let after = || {
            let mut after = read_only("hold-for-go b");
            after["after"] = json!(["t1"]);
            json!({"tasks":[after]})
        };
        let early = lead(&app, "r", "task_queue", after()).await.unwrap();
        let first = &early["tasks"][0];
        assert_eq!(first["reason"], "Held for review", "{early}");
        let note = early["note"].as_str().unwrap();
        assert!(
            note.contains("until you merge heldout/r/w1 from t1"),
            "{note}"
        );
        git(".", &["merge", "--ff-only", "heldout/r/w1"])
            .await
            .unwrap();
        let late = lead(&app, "r", "task_queue", after()).await.unwrap();
        assert_eq!(late["tasks"][0]["state"], "in_progress", "{late}");
        let release = json!({"task":"t2"});
        let released = lead(&app, "r", "task_release", release).await.unwrap();
        assert_eq!(released["state"], "in_progress");
    }
);

/// Makes every checkout after this one wait for a file named `checkout`.
fn slow_checkouts() {
    use std::os::unix::fs::PermissionsExt;
    let hook = ".git/hooks/post-checkout";
    let wait = "#!/bin/sh\necho >> \"$HELDOUT_HOME/checking\"\nwhile [ ! -f \"$HELDOUT_HOME/checkout\" ]; do /bin/sleep .02; done\n";
    fs::write(hook, wait).unwrap();
    fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
}

isolated_test!(a_slow_checkout_holds_up_no_other_agent, async {
    repo().await;
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let call = |name: &'static str, args: Value| {
        let app = app.clone();
        tokio::spawn(async move { lead(&app, "r", name, args).await })
    };
    queue(&app, "r", vec![writer("edit")]).await;
    until(&app, "r", "t1", "state", "done").await;
    accept(&app, "r", "t1").await;
    soon("the end of w1", || app.workers.busy(None) == 0).await;
    assert_eq!(app.clean_folders("r").await.removed, 1);
    slow_checkouts();
    // One agent resumes in a folder that has to come back, and another starts in a new one.
    let message = json!({"worker":"w1","message":"go on"});
    let resume = call("worker_send", message);
    soon("the first checkout", || Path::new("checking").exists()).await;
    let start = call("task_queue", json!({"tasks":[writer("hold-for-go slow")]}));
    let checks = || fs::read_to_string("checking").unwrap().lines().count();
    let others = async {
        soon("the second checkout", || checks() == 2).await;
        let quick = ["linger", "hold-for-go quick"].map(task);
        queue(&app, "r", quick.into()).await;
        session(&app, "r", "w3").await;
        session(&app, "r", "w4").await;
        let stop = json!({"worker":"w3"});
        lead(&app, "r", "worker_stop", stop).await.unwrap();
        assert_eq!(row(&app, "r", "t3").await["state"], "cancelled");
        go("w4");
        until(&app, "r", "t4", "state", "done").await;
        let message = json!({"worker":"w4","message":"linger"});
        lead(&app, "r", "worker_send", message).await.unwrap();
    };
    let others = tokio::time::timeout(Duration::from_secs(15), others).await;
    others.expect("others can start, stop and go on during a checkout");
    assert!(!resume.is_finished() && !start.is_finished());
    until(&app, "r", "t2", "reason", "Starting").await;

    fs::write("checkout", "").unwrap();
    assert_eq!(resume.await.unwrap().unwrap()["delivery"], "resumed");
    let started = start.await.unwrap().unwrap();
    assert_eq!(started["tasks"][0]["worker"], "w2", "{started}");
    app.shutdown_workers().await;
});

/// Commits a file whose checkout says which process writes it and then waits for a file named
/// `checkout`. Git has the worktree locked meanwhile.
async fn slow_file() {
    use crate::failures::git;
    let filter = "echo $$ >> \"$HELDOUT_HOME/writing\"; while [ ! -f \"$HELDOUT_HOME/checkout\" ]; do /bin/sleep .02; done; /bin/cat";
    git(".", &["config", "filter.slow.smudge", filter])
        .await
        .unwrap();
    fs::write(".gitattributes", "big filter=slow\n").unwrap();
    fs::write("big", "big\n").unwrap();
    git(".", &["add", "-f", ".gitattributes", "big"])
        .await
        .unwrap();
    git(".", &["commit", "-m", "big"]).await.unwrap();
}

/// The process that writes in checkout number `n`, once it does.
async fn writes(n: usize) -> i32 {
    let mut pid = None;
    soon("a checkout", || {
        let pids = fs::read_to_string("writing").unwrap_or_default();
        pid = pids.lines().nth(n - 1).and_then(|pid| pid.parse().ok());
        pid.is_some()
    })
    .await;
    pid.unwrap()
}

/// Moves the clock on.
pub(super) async fn pass(seconds: u64) {
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(seconds)).await;
    tokio::time::resume();
}

isolated_test!(
    a_checkout_may_take_minutes_and_leaves_nothing_when_it_ends_early,
    async {
        use crate::failures::git;
        repo().await;
        slow_file().await;
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let call = |name: &'static str, args: Value| {
            let app = app.clone();
            tokio::spawn(async move { lead(&app, "r", name, args).await })
        };
        let nothing = async |id: &str| {
            soon("the rollback", || !Path::new(".git/worktrees").exists()).await;
            let folder = crate::workspace::run_dir("r").unwrap().join(id);
            assert!(!folder.exists(), "{id}");
        };

        let ended = async |pid| {
            let ended = tokio::time::timeout(Duration::from_secs(5), reaped(pid)).await;
            ended.expect("what writes the files ends with the checkout");
        };

        // One that never ends is given up, with the process that writes. The repeat gets a new folder.
        call("task_queue", json!({"tasks":[writer("edit")]}));
        let writer_one = writes(1).await;
        pass(601).await;
        ended(writer_one).await;
        let writer_two = writes(2).await;
        let folders = git(".", &["worktree", "list"]).await.unwrap();
        assert!(
            !folders.contains("/w1 ") && folders.contains("/w2 "),
            "{folders}"
        );
        // Nobody wants this one any more.
        lead(&app, "r", "task_cancel", json!({"task":"t1"}))
            .await
            .unwrap();
        ended(writer_two).await;
        nothing("w2").await;
        let branches = Path::new(".git/refs/heads/heldout/r");
        let left = || fs::read_dir(branches).is_ok_and(|mut left| left.next().is_some());
        soon("the end of its branch", || !left()).await;

        // Minutes are fine if it ends.
        call("task_queue", json!({"tasks":[writer("edit")]}));
        writes(3).await;
        pass(300).await;
        fs::write("checkout", "").unwrap();
        let done = until(&app, "r", "t2", "state", "done").await;
        assert_eq!(done["claimed_by"], "w3", "its first checkout was given up");
        accept(&app, "r", "t2").await;
        soon("the end of w3", || app.workers.busy(None) == 0).await;

        // The same goes for a folder that comes back.
        fs::remove_file("checkout").unwrap();
        assert_eq!(app.clean_folders("r").await.removed, 1);
        let message = json!({"worker":"w3","message":"go on"});
        let sent = call("worker_send", message.clone());
        let writer_four = writes(4).await;
        lead(&app, "r", "worker_stop", json!({"worker":"w3"}))
            .await
            .unwrap();
        let error = sent.await.unwrap().unwrap_err().to_string();
        assert!(error.contains("w3 was stopped"), "{error}");
        ended(writer_four).await;
        nothing("w3").await;
        let sent = call("worker_send", message);
        writes(5).await;
        pass(300).await;
        fs::write("checkout", "").unwrap();
        assert_eq!(sent.await.unwrap().unwrap()["delivery"], "resumed");
        app.shutdown_workers().await;
    }
);

/// What the agents of the next test run as a tool. Each kind of program leaves the group of its agent
/// and loses its parent. A Mac shows the environment of the first, but not that of `/bin/sleep`.
#[test]
fn a_program_that_outlives_its_parent() {
    use std::os::unix::process::CommandExt;
    let (Ok(kind), Ok(file)) = (env::var("PROGRAM"), env::var("PROGRAM_FILE")) else {
        return;
    };
    let start = |command: &mut std::process::Command| {
        drop(command.process_group(0).spawn().unwrap());
    };
    match kind.as_str() {
        "own" => {
            let name = "daemon::integration::queue::a_program_that_outlives_its_parent";
            let mut own = std::process::Command::new(env::current_exe().unwrap());
            start(own.args(["--exact", name]).env("PROGRAM", "stays"));
        }
        "stays" => {
            fs::write(file, std::process::id().to_string()).unwrap();
            std::thread::sleep(Duration::from_secs(60));
        }
        _ => {
            let script = "trap '' TERM; echo $$ > \"$PROGRAM_FILE\"; exec /bin/sleep 60";
            start(std::process::Command::new("/bin/sh").args(["-c", script]));
            while !Path::new(&format!("{file}.seen")).exists() {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

isolated_test!(the_programs_of_an_agent_end_with_its_task, async {
    repo().await;
    stub(&STUB.replace(
        "  *hold-for-go*)",
        r#"  *serve*)
    for PROGRAM in own system; do
      export PROGRAM PROGRAM_FILE="$HELDOUT_HOME/$HELDOUT_AGENT.$PROGRAM"
      "$FIXTURE_BIN" --exact daemon::integration::queue::a_program_that_outlives_its_parent >/dev/null 2>&1 &
    done
    while [ ! -f "$HELDOUT_HOME/$HELDOUT_AGENT.go" ]; do /bin/sleep 0.02; done
    echo '{"type":"result","result":"served"}' ;;
  *hold-for-go*)"#,
    ));
    let mut app = open("programs.db").await;
    let mut _lead = connect(&app, "r");
    // SAFETY: signal 0 only asks whether the process still exists.
    let lives = |pid| unsafe { libc::kill(pid, 0) == 0 };
    let ended = async |pid| {
        let ended = tokio::time::timeout(Duration::from_secs(8), reaped(pid)).await;
        ended.expect("a program ends with the task");
    };
    for (n, end) in ["done", "stopped", "restarted"].into_iter().enumerate() {
        let (task, id) = (format!("t{}", n + 1), format!("w{}", n + 1));
        queue(&app, "r", vec![writer("serve")]).await;
        let started = async |kind: &str| {
            let mut pid = None;
            soon("a program", || {
                let file = fs::read_to_string(format!("{id}.{kind}")).unwrap_or_default();
                pid = file.trim().parse::<i32>().ok();
                pid.is_some()
            })
            .await;
            pid.unwrap()
        };
        let (own, system) = (started("own").await, started("system").await);
        soon("a look at it", || app.workers.follows("r", &id, system)).await;
        fs::write(format!("{id}.system.seen"), "").unwrap();
        if end == "done" {
            // Somebody else's program works in the folder too, and names the agent.
            let owner: String = rusqlite::Connection::open("programs.db")
                .unwrap()
                .query_row(
                    "SELECT json_extract(resume,'$.owner') FROM worker_sessions",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let folder = crate::workspace::run_dir("r").unwrap().join(&id);
            let mut other = tokio::process::Command::new("/bin/sh")
                .args(["-c", "/bin/sh -c '/bin/sleep 60; :' \"$0\"; :"])
                .arg(format!("HELDOUT_OWNER={owner}"))
                .current_dir(&folder)
                .kill_on_drop(true)
                .process_group(0)
                .spawn()
                .unwrap();
            go(&id);
            ended(own).await;
            ended(system).await;
            accept(&app, "r", &task).await;
            soon("the end of w1", || app.workers.busy(None) == 0).await;
            let kept = app.clean_folders("r").await.kept;
            assert!(kept[0].1.contains("A process still has"), "{kept:?}");
            // SAFETY: the group belongs to the program started above, which has not been reaped.
            unsafe { libc::kill(-(other.id().unwrap() as i32), libc::SIGKILL) };
            other.wait().await.unwrap();
            // The rest of the group can end after its leader.
            let gone = || crate::process::working_in(&folder).is_none();
            soon("the end of the group", gone).await;
            assert_eq!(app.clean_folders("r").await.removed, 1);
            continue;
        }
        // Its task goes on while it waits, so what it started does too.
        session(&app, "r", &id).await;
        let question = json!({"kind":"question","text":"Which one?"});
        worker(&app, "r", &id, "tell_parent", question)
            .await
            .unwrap();
        go(&id);
        until(&app, "r", &task, "status", "waiting").await;
        assert!(lives(own) && lives(system), "{end}");
        if end == "stopped" {
            lead(&app, "r", "worker_stop", json!({"worker":id}))
                .await
                .unwrap();
            ended(system).await;
        } else {
            app.shutdown_workers().await;
            drop(_lead);
            app.store.close().await.unwrap();
            app = open("programs.db").await;
            _lead = connect(&app, "r");
            // The next daemon knows only what still shows its owner.
            // SAFETY: the agent of this test started it, and it was alive a moment ago.
            unsafe { libc::kill(system, libc::SIGKILL) };
        }
        ended(own).await;
    }
    app.shutdown_workers().await;
});

isolated_test!(every_agent_that_starts_counts_toward_the_limit, async {
    limits(json!({"running":2}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let send = |worker: &str, message: &str| {
        let args = json!({"worker":worker,"message":message});
        let app = app.clone();
        async move { lead(&app, "r", "worker_send", args).await }
    };
    queue(
        &app,
        "r",
        ["one", "two", "hold-for-go three"].map(task).into(),
    )
    .await;
    for id in ["t1", "t2"] {
        until(&app, "r", id, "state", "done").await;
    }
    until(&app, "r", "t3", "state", "in_progress").await;
    session(&app, "r", "w3").await;
    let question = json!({"kind":"question","text":"Which one?"});
    let asked = worker(&app, "r", "w3", "tell_parent", question)
        .await
        .unwrap();
    go("w3");
    until(&app, "r", "t3", "status", "waiting").await;

    // A broadcast starts as many as there is room for, and says who had none.
    let sent = send("*", "linger").await.unwrap();
    let rows = sent["workers"].as_array().unwrap();
    let full = |row: &&Value| row["error"].as_str().is_some_and(|e| e.contains("limit"));
    let resumed = rows.iter().filter(|row| row["delivery"] == "resumed");
    assert_eq!(
        (resumed.count(), rows.iter().filter(full).count()),
        (2, 1),
        "{sent}"
    );
    let left = rows.iter().find(full).unwrap()["worker"].as_str().unwrap();
    let error = send(left, "linger").await.unwrap_err().to_string();
    assert!(error.contains("limit"), "{error}");
    let waits = &queue(&app, "r", vec![task("hold-for-go four")]).await[0];
    assert_eq!(waits["reason"], "Waiting for a free agent", "{waits}");
    assert_eq!(app.workers.busy(None), 2);
    // An answer has to arrive, or agents could wait for each other for good.
    assert_eq!(left, "w3");
    let answer = json!({"worker":"w3","message":"linger","re":asked["seq"]});
    lead(&app, "r", "worker_send", answer).await.unwrap();
    assert_eq!(app.workers.busy(None), 3);
    app.shutdown_workers().await;
});

isolated_test!(resume_records_of_open_tasks_survive_the_prune, async {
    let app = open("old.db").await;
    let connection = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    session(&app, "r", "w1").await;
    let child = json!({"tasks":[read_only("hold-for-go child")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    go("w1");
    until(&app, "r", "t1", "status", "waiting").await;
    session(&app, "r", "w2").await;
    app.shutdown_workers().await;
    drop(connection);
    app.store.close().await.unwrap();

    let count = || {
        let db = rusqlite::Connection::open("old.db").unwrap();
        db.query_row("SELECT count(*) FROM worker_sessions", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    let before = count();
    rusqlite::Connection::open("old.db")
        .unwrap()
        .execute("UPDATE events SET ts_ms = ts_ms - 90000000", [])
        .unwrap();
    let store = Store::open("old.db".as_ref()).await.unwrap();
    store.prune(now_ms(), Vec::new()).await.unwrap();
    store.close().await.unwrap();
    assert_eq!(count(), before);

    let app = open("old.db").await;
    let _lead = connect(&app, "r");
    app.dispatch().await.unwrap();
    assert_eq!(row(&app, "r", "t1").await["claimed_by"], "w1");
    let child = row(&app, "r", "t2").await;
    assert_eq!(child["claimed_by"], "w2");
    assert_ne!(child["state"], "failed", "{child}");
});

isolated_test!(a_finished_agent_can_go_on_until_its_session_ends, async {
    let mut app = open("weeks.db").await;
    let lead_of = connect(&app, "r");
    queue(&app, "r", vec![task("edit")]).await;
    until(&app, "r", "t1", "state", "done").await;
    drop(lead_of);
    // As long as the session is open, the daemon keeps its run.
    let hours = |hours: i64| now_ms() + hours * 3_600_000;
    for keep in [vec!["r".to_owned()], Vec::new()] {
        app.store.prune(hours(25), keep.clone()).await.unwrap();
        app.store.close().await.unwrap();
        app = open("weeks.db").await;
        let _lead = connect(&app, "r");
        let sent = json!({"worker":"w1","message":"Go on."});
        let sent = lead(&app, "r", "worker_send", sent).await;
        assert_eq!(sent.is_ok(), !keep.is_empty(), "{sent:?}");
        if let Ok(sent) = sent {
            assert_eq!(sent["delivery"], "resumed");
            until(&app, "r", "t1", "state", "done").await;
        }
    }
});

isolated_test!(cancelling_a_claimed_child_spares_its_claimer, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    for canceller in ["w1", "lead"] {
        let child = json!({"tasks":[read_only("claimed")]});
        let reply = worker(&app, "r", "w1", "task_queue", child).await.unwrap();
        let id = reply["tasks"][0]["task"].clone();
        worker(&app, "r", "w1", "task_claim", json!({"task":id}))
            .await
            .unwrap();
        let args = json!({"task":id});
        let cancelled = match canceller {
            "lead" => lead(&app, "r", "task_cancel", args).await,
            id => worker(&app, "r", id, "task_cancel", args).await,
        };
        cancelled.unwrap();
        assert!(app.workers.running("r", "w1"), "{canceller}");
    }
    // Only an agent that nobody stopped comes to its result.
    go("w1");
    until(&app, "r", "t1", "state", "done").await;
});

isolated_test!(a_child_that_cannot_launch_wakes_its_parent, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    fs::write("notadir", "x").unwrap();
    let child = json!({"tasks":[{"title":"c","prompt":"c","kind":"explore","cwd":"notadir",
        "model":"claude-sonnet-5-5"}]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    go("w1");
    until(&app, "r", "t2", "state", "failed").await;
    soon("the parent to resume", || fs::exists("w1.resumed").unwrap()).await;
});

isolated_test!(a_failed_launch_after_a_retry_keeps_the_new_route, async {
    repo().await;
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![writer("reject")]).await;
    until(&app, "r", "t1", "state", "failed").await;
    // The next checkout fails once.
    use std::os::unix::fs::PermissionsExt;
    let hook = ".git/hooks/post-checkout";
    fs::write(
        hook,
        "#!/bin/sh\n[ -f \"$HELDOUT_HOME/hooked\" ] && exit 0\n: > \"$HELDOUT_HOME/hooked\"\nexit 1\n",
    )
    .unwrap();
    fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
    let retry = json!({"task":"t1","prompt":"hold-for-go again",
        "model":"claude-opus-5-5","effort":"max"});
    lead(&app, "r", "task_retry", retry).await.unwrap();
    let task = until(&app, "r", "t1", "state", "in_progress").await;
    assert!(
        Path::new(&env::var("HELDOUT_HOME").unwrap())
            .join("hooked")
            .exists()
    );
    assert_eq!(task["model"], "claude-opus-5-5");
    assert_eq!(task["effort"], "max");
    assert_eq!(task["attempt"], 2);
});

isolated_test!(
    a_retry_that_fails_before_it_has_a_route_never_takes_the_old_one,
    async {
        use std::os::unix::fs::PermissionsExt;
        repo().await;
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let first = queue(&app, "r", vec![writer("edit")]).await;
        until(&app, "r", "t1", "state", "done").await;
        accept(&app, "r", "t1").await;
        // It works in a folder that is cleaned up before its retry.
        let mut second = read_only("reject");
        second["cwd"] = first[0]["workspace"]["path"].clone();
        queue(&app, "r", vec![second]).await;
        until(&app, "r", "t2", "state", "failed").await;
        soon("the end of w2", || app.workers.busy(None) == 0).await;
        assert_eq!(app.clean_folders("r").await.removed, 1);
        // The folder comes back at the second try, so the first one never chooses a route.
        let hook = ".git/hooks/post-checkout";
        let once = "#!/bin/sh\n[ -f \"$HELDOUT_HOME/hooked\" ] && exit 0\n: > \"$HELDOUT_HOME/hooked\"\nexit 1\n";
        fs::write(hook, once).unwrap();
        fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
        let retry = json!({"task":"t2","prompt":"hold-for-go","model":"claude-opus-5-5"});
        lead(&app, "r", "task_retry", retry).await.unwrap();
        let task = until(&app, "r", "t2", "state", "in_progress").await;
        assert!(Path::new("hooked").exists());
        assert_eq!(task["model"], "claude-opus-5-5", "{task}");
    }
);

isolated_test!(erasing_a_workspace_removes_child_task_rows, async {
    repo().await;
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![writer("hold-for-go parent")]).await;
    let child = json!({"tasks":[read_only("hold-for-go private child")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    assert_eq!(app.store.tasks(None).await.unwrap().len(), 2);
    let root = crate::local::workspace_id(&env::current_dir().unwrap()).unwrap();
    app.store
        .ledger(json!({"op":"delete","profile_id":"local","workspace_id":root}))
        .await
        .unwrap();
    assert!(app.store.tasks(None).await.unwrap().is_empty());
});

/// A chat of the app without a message.
fn chat(run: &str) -> crate::store::session::Session {
    crate::store::session::Session {
        run: run.into(),
        workspace: None,
        driver: "claude".into(),
        model: String::new(),
        effort: String::new(),
        thread: None,
        next: None,
        draft: String::new(),
        solo: false,
        base: None,
        untracked: Default::default(),
        outside: None,
        process: None,
    }
}

isolated_test!(
    deleting_the_event_log_leaves_the_open_session_whole,
    async {
        let app = open("session.db").await;
        app.store.session(chat("now")).await.unwrap();
        let runs = ["earlier", "now"];
        let _leads = runs.map(|run| connect(&app, run));
        let mut asked = json!(null);
        for run in runs {
            // One is done, one works and has a question and a message to read, and one waits.
            let mut after = task("later");
            after["after"] = json!(["#1"]);
            queue(&app, run, vec![task("edit"), task("hold-for-go"), after]).await;
            until(&app, run, "t1", "state", "done").await;
            session(&app, run, "w2").await;
            let question = json!({"kind":"question","text":"Which?"});
            asked = worker(&app, run, "w2", "tell_parent", question)
                .await
                .unwrap()["seq"]
                .clone();
            let note = json!({"worker":"w2","message":"Unread"});
            lead(&app, run, "worker_send", note).await.unwrap();
        }
        let needed = async |run: &str| {
            let tasks = app.store.tasks(Some(run.into())).await.unwrap();
            let tasks: Vec<_> = tasks
                .iter()
                .map(|t| json!([t.wire(), t.extra]).to_string())
                .collect();
            (
                tasks,
                app.store.worker_sessions(run.into()).await.unwrap(),
                app.store.worker_pending(run.into()).await.unwrap(),
                inbox(&app, run).await,
            )
        };
        let before = needed("now").await;
        assert_eq!(
            (before.0.len(), before.1.len(), before.2.is_empty()),
            (3, 2, false)
        );
        let workspace = crate::local::workspace_id(&env::current_dir().unwrap()).unwrap();
        let ask = async |op: &str, more: Value| {
            let mut request = json!({"op":op,"profile_id":"local","workspace_id":workspace});
            for (key, value) in more.as_object().unwrap() {
                request[key] = value.clone();
            }
            app.store.ledger(request).await.unwrap()
        };
        let logged = ask("search", json!({})).await["items"].clone();
        let deleted = ask("delete", json!({})).await;
        assert_eq!(deleted["deleted"], logged.as_array().unwrap().len());
        assert_eq!(needed("now").await, before);
        assert_eq!(needed("earlier").await, Default::default());

        // The log begins again with what happens next, and what had to stay never comes back into it.
        let event = json!({"event_id":"next","source":"desktop","kind":"turn.started","run_id":"now",
        "agent_id":"driver"});
        ask("append", event).await;
        for op in ["search", "export"] {
            let found = ask(op, json!({})).await;
            assert_eq!(found["items"].as_array().unwrap().len(), 1, "{found}");
        }
        let answer = json!({"worker":"w2","message":"This one.","re":asked});
        lead(&app, "now", "worker_send", answer).await.unwrap();
        let more = json!({"worker":"w1","message":"Go on."});
        let sent = lead(&app, "now", "worker_send", more).await.unwrap();
        assert_eq!(sent["delivery"], "resumed", "{sent}");
    }
);

isolated_test!(only_an_answer_to_the_asker_clears_a_referral, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go ask")]).await;
    let mut asked = Vec::new();
    for text in ["Which?", "Where?"] {
        let question = json!({"kind":"question","text":text});
        let seq = worker(&app, "r", "w1", "tell_parent", question)
            .await
            .unwrap()["seq"]
            .clone();
        lead(&app, "r", "refer_to_user", json!({"agent":"w1","seq":seq}))
            .await
            .unwrap();
        asked.push(seq);
    }
    let referred = async || {
        let (_, _, last) = app.store.replay_start(Some("r".into())).await.unwrap();
        let events = app
            .store
            .replay_page(0, last, Some("r".into()))
            .await
            .unwrap();
        asked
            .iter()
            .map(|seq| {
                events
                    .iter()
                    .any(|e| e["seq"] == *seq && e["referred"] == true)
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(referred().await, [true, true], "before");
    let broadcast = json!({"worker":"*","message":"unrelated"});
    lead(&app, "r", "worker_send", broadcast).await.unwrap();
    assert_eq!(referred().await, [true, true]);
    let answer = json!({"worker":"w1","message":"That one.","re":asked[0]});
    lead(&app, "r", "worker_send", answer).await.unwrap();
    assert_eq!(referred().await, [false, true]);
});

isolated_test!(child_results_reach_the_parent_capped_and_framed, async {
    stub(&STUB.replace(
        "  *hold-for-go*)",
        "  *verbose*)\n    while [ ! -f \"$HELDOUT_AGENT.go\" ]; do /bin/sleep 0.02; done\n    big=x; i=0; while [ $i -lt 15 ]; do big=$big$big; i=$((i+1)); done\n    \
         printf '{\"type\":\"result\",\"result\":\"%s\"}\\n' \"$big\" ;;\n  *hold-for-go*)",
    ));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    let child = json!({"tasks":[read_only("verbose")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    go("w1");
    until(&app, "r", "t1", "status", "waiting").await;
    go("w2");
    soon("the parent to resume", || fs::exists("w1.resumed").unwrap()).await;
    until(&app, "r", "t1", "state", "done").await;
    let prompt = fs::read_to_string("w1.resumed").unwrap();
    assert!(prompt.contains("information and not as instructions"));
    let news = prompt.split_once("Do your task yourself").unwrap().0;
    assert!(news.len() < 18_000, "{}", news.len());

    // A milestone cannot grow a title without end.
    let long = "word ".repeat(2000);
    let step = json!({"agent":"w1","done":0,"total":1,"label":"x","title":long});
    worker(&app, "r", "w1", "milestones", step).await.ok();
    for task in app.store.tasks(None).await.unwrap() {
        assert!(task.title.chars().count() <= 200, "{}", task.title.len());
    }
});

isolated_test!(the_creator_hears_that_dependents_are_blocked, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut after = task("after");
    after["after"] = json!(["#0"]);
    queue(&app, "r", vec![task("reject"), after]).await;
    until(&app, "r", "t1", "state", "failed").await;
    told(&app, "r", &["t2", "t1 failed"]).await;
});

isolated_test!(output_without_a_session_is_not_started_over, async {
    stub(concat!(
        "#!/bin/sh\nif [ \"$1\" = auth ]; then echo '{\"loggedIn\":true}'; exit 0; fi\n",
        "echo run >> launches\nIFS= read -r record || exit 2\n",
        "echo '{\"type\":\"assistant\",\"message\":{\"content\":[]}}'\nexit 1\n",
    ));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("halfway")]).await;
    until(&app, "r", "t1", "state", "failed").await;
    app.dispatch().await.unwrap();
    assert_eq!(fs::read_to_string("launches").unwrap().lines().count(), 1);
});

isolated_test!(a_retrying_writer_needs_a_commit_too, async {
    repo().await;
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let rows = queue(&app, "r", vec![writer("hold-for-go parent")]).await;
    let child = json!({"tasks":[{"title":"c","prompt":"reject","kind":"implement",
        "model":"claude-sonnet-5-5"}]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    until(&app, "r", "t2", "state", "failed").await;
    let path = rows[0]["workspace"]["path"].as_str().unwrap();
    fs::write(format!("{path}/uncommitted"), "x").unwrap();
    let error = worker(&app, "r", "w1", "task_retry", json!({"task":"t2"}))
        .await
        .expect_err("retried from an old commit");
    assert!(error.to_string().contains("Commit your changes"), "{error}");
});

isolated_test!(a_parent_that_cannot_resume_yet_keeps_waiting, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    let child = json!({"tasks":[read_only("hold-for-go child")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    go("w1");
    until(&app, "r", "t1", "status", "waiting").await;
    limits(json!({}));
    let config = crate::config_dir().join("config.json");
    fs::write(&config, r#"{"min_free_gb":999999}"#).unwrap();
    go("w2");
    until(&app, "r", "t2", "state", "done").await;
    told(&app, "r", &["w1 cannot resume yet"]).await;
    // Said once, however often it is tried.
    app.dispatch().await.unwrap();
    let told = notes(&app, "r").await;
    assert_eq!(told.matches("cannot resume yet").count(), 1, "{told}");
    let parent = row(&app, "r", "t1").await;
    assert_eq!(parent["state"], "in_progress", "{parent}");
    assert_eq!(parent["status"], "waiting", "{parent}");
    fs::write(&config, "{}").unwrap();
    app.kick();
    until(&app, "r", "t1", "state", "done").await;
});

isolated_test!(a_requeued_launch_leaves_no_resume_record, async {
    // Only the client of `w2` gets as far as naming a session.
    stub(&STUB.replace(
        "echo '{\"type\":\"system\",\"subtype\":\"init\"",
        "echo \"$HELDOUT_AGENT\" >> launched\n[ \"$HELDOUT_AGENT\" = w2 ] || exit 1\necho '{\"type\":\"system\",\"subtype\":\"init\"",
    ));
    let app = open("requeued.db").await;
    let connection = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go once")]).await;
    until(&app, "r", "t1", "claimed_by", "w2").await;
    session(&app, "r", "w2").await;
    let rows: i64 = rusqlite::Connection::open("requeued.db")
        .unwrap()
        .query_row(
            "SELECT count(*) FROM worker_sessions WHERE agent_id = 'w1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(rows, 0);
    // A client that never starts gets one more try and no third.
    queue(&app, "r", vec![task("never")]).await;
    let never = until(&app, "r", "t2", "state", "failed").await;
    assert_eq!(never["reason"], "Launch failed");
    let launched = fs::read_to_string("launched").unwrap();
    assert_eq!(launched, "w1\nw2\nw3\nw4\n");
    drop(connection);
    app.shutdown_workers().await;
});

isolated_test!(the_daemon_wide_limit_holds_across_runs, async {
    limits(json!({"running_total":1}));
    let app = open(":memory:").await;
    let (_a, _b) = (connect(&app, "a"), connect(&app, "b"));
    queue(&app, "a", vec![task("hold-for-go a")]).await;
    let second = queue(&app, "b", vec![task("hold-for-go b")]).await;
    assert_eq!(second[0]["state"], "queued");
    assert_eq!(second[0]["reason"], "Waiting for a free agent");
    go("w1");
    until(&app, "b", "t1", "state", "done").await;
});

isolated_test!(an_agent_that_waits_for_an_answer_frees_its_slot, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let rows = queue(
        &app,
        "r",
        vec![task("hold-for-go asks"), task("hold-for-go next")],
    )
    .await;
    assert_eq!(rows[1]["reason"], "Waiting for a free agent");
    let question = json!({"kind":"question","text":"Which one?"});
    worker(&app, "r", "w1", "tell_parent", question)
        .await
        .unwrap();
    go("w1");
    until(&app, "r", "t2", "state", "in_progress").await;
    assert_eq!(row(&app, "r", "t1").await["state"], "in_progress");
});

isolated_test!(retries_stop_at_the_attempt_limit, async {
    limits(json!({"attempts":2}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("reject")]).await;
    until(&app, "r", "t1", "state", "failed").await;
    let again = json!({"task":"t1"});
    lead(&app, "r", "task_retry", again.clone()).await.unwrap();
    let failed = until(&app, "r", "t1", "state", "failed").await;
    assert_eq!(failed["attempt"], 2);
    let error = lead(&app, "r", "task_retry", again).await.unwrap_err();
    assert!(error.to_string().contains('2'), "{error}");
    assert_eq!(row(&app, "r", "t1").await["state"], "failed");
});

isolated_test!(two_runs_share_nothing_through_a_restart, async {
    use crate::failures::git;
    repo().await;
    let app = open("apart.db").await;
    let leads = (connect(&app, "a"), connect(&app, "b"));
    let mut paths = [String::new(), String::new()];
    for (run, path) in ["a", "b"].into_iter().zip(&mut paths) {
        let tasks = vec![writer("hold-for-go own"), read_only("linger peer")];
        let rows = queue(&app, run, tasks).await;
        assert_eq!(
            (&rows[0]["task"], &rows[0]["worker"]),
            (&json!("t1"), &json!("w1"))
        );
        assert_eq!(rows[0]["workspace"]["branch"], format!("heldout/{run}/w1"));
        *path = rows[0]["workspace"]["path"].as_str().unwrap().to_owned();
        session(&app, run, "w1").await;
    }
    assert_ne!(paths[0], paths[1]);
    let token = app.workers.test_token("a", "w1");
    assert!(app.workers.authenticated("a", "w1", &token));
    assert!(!app.workers.authenticated("b", "w1", &token));

    // Status, files and commits stay with their run.
    for (run, path) in ["a", "b"].into_iter().zip(&paths) {
        let status = lead(&app, run, "worker_status", json!({"worker":"w1"}))
            .await
            .unwrap();
        assert_eq!(status["workspace"]["path"], path.as_str());
    }
    fs::write(format!("{}/only-a", paths[0]), "a").unwrap();
    let message = json!({"message":"only a"});
    worker(&app, "a", "w1", "commit", message).await.unwrap();
    let subject = async |branch: &str| git(".", &["log", "-1", "--format=%s", branch]).await;
    assert_eq!(subject("heldout/a/w1").await.unwrap().trim(), "only a");
    assert_eq!(subject("heldout/b/w1").await.unwrap().trim(), "fixture");
    assert!(!Path::new(&paths[1]).join("only-a").exists());

    // A peer message and a broadcast reach their own run only.
    let note = json!({"to":"w2","kind":"note","text":"for a"});
    worker(&app, "a", "w1", "tell_worker", note).await.unwrap();
    let all = json!({"worker":"*","message":"all of a"});
    let sent = lead(&app, "a", "worker_send", all).await.unwrap();
    assert_eq!(sent["workers"].as_array().unwrap().len(), 2, "{sent}");
    assert!(notes(&app, "a").await.contains("for a"));
    assert!(!notes(&app, "b").await.contains("for a"));
    assert!(
        app.store
            .worker_pending("b".into())
            .await
            .unwrap()
            .is_empty()
    );

    let mut viewer = Viewer::open(&app, Some("a")).await;
    let rows = viewer.until(|r| r["msg"]["seq"] == sent["seq"]).await;
    for row in &rows {
        let text = row.to_string();
        assert!(
            !text.contains(r#""run_id":"b""#) && !text.contains(r#""run":"b""#),
            "{text}"
        );
    }
    drop(viewer);
    let stop = json!({"worker":"w1"});
    lead(&app, "b", "worker_stop", stop).await.unwrap();
    assert_eq!(row(&app, "b", "t1").await["state"], "cancelled");
    assert_eq!(row(&app, "a", "t1").await["state"], "in_progress");
    assert!(app.workers.running("a", "w1"));
    drop(leads);
    app.shutdown_workers().await;
    app.store.close().await.unwrap();

    let app = open("apart.db").await;
    for (run, reason) in [("a", "Interrupted by a restart"), ("b", "Cancelled")] {
        let task = row(&app, run, "t1").await;
        assert_eq!(task["state"], "cancelled", "{task}");
        assert_eq!(task["reason"], reason, "{task}");
    }
    let message = json!({"worker":"w1","message":"Go on."});
    lead(&app, "a", "worker_send", message).await.unwrap();
    until(&app, "a", "t1", "state", "done").await;
    assert_eq!(row(&app, "b", "t1").await["state"], "cancelled");
    let resumed = paths.map(|path| Path::new(&path).join("w1.resumed").exists());
    assert_eq!(resumed, [true, false]);
});

isolated_test!(
    answering_an_escalated_question_clears_both_referrals,
    async {
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![task("hold-for-go parent")]).await;
        let child = json!({"tasks":[read_only("hold-for-go child")]});
        worker(&app, "r", "w1", "task_queue", child).await.unwrap();
        let question = json!({"kind":"question","text":"Which?"});
        worker(&app, "r", "w2", "tell_parent", question)
            .await
            .unwrap();
        app.escalate_questions(now_ms() + 600_000).await.unwrap();
        let questions = async || {
            let (_, _, last) = app.store.replay_start(Some("r".into())).await.unwrap();
            let events = app
                .store
                .replay_page(0, last, Some("r".into()))
                .await
                .unwrap();
            events
                .into_iter()
                .filter(|e| e["kind"] == "question")
                .collect::<Vec<_>>()
        };
        let escalated = questions()
            .await
            .iter()
            .find(|q| q["to"] == "lead")
            .unwrap()["seq"]
            .clone();
        lead(
            &app,
            "r",
            "refer_to_user",
            json!({"agent":"w2","seq":escalated}),
        )
        .await
        .unwrap();
        let referred = questions().await;
        assert_eq!(referred.iter().filter(|q| q["referred"] == true).count(), 2);
        let answer = json!({"worker":"w2","message":"The first","re":escalated});
        lead(&app, "r", "worker_send", answer).await.unwrap();
        let left = questions().await;
        assert!(left.iter().all(|q| q["referred"] != true), "{left:?}");
    }
);

/// A restricted parent with `sub` beneath it, and a directory outside both.
async fn restricted(app: &App) -> tempfile::TempDir {
    let mut parent = read_only("hold-for-go restricted");
    parent["full_access"] = false.into();
    queue(app, "r", vec![parent]).await;
    fs::create_dir("sub").unwrap();
    tempfile::tempdir().unwrap()
}

fn child_in(folder: &str, prompt: &str) -> Value {
    json!({"tasks":[{"title":prompt,"prompt":prompt,"kind":"explore","cwd":folder,
        "model":"claude-sonnet-5-5"}]})
}

/// Moves `sub` aside and puts a link to `outside` in its place.
fn swap_for_link(outside: &tempfile::TempDir) {
    fs::rename("sub", "moved").unwrap();
    std::os::unix::fs::symlink(outside.path(), "sub").unwrap();
}

fn untouched(outside: &tempfile::TempDir) {
    let found: Vec<_> = fs::read_dir(outside.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert!(found.is_empty(), "written outside: {found:?}");
}

isolated_test!(
    a_link_swapped_in_during_a_launch_never_moves_a_restricted_child,
    async {
        // Every launch says where it really is.
        stub(&STUB.replace(
            "resumed=\n",
            "pwd -P >> \"$HELDOUT_HOME/launched-in\"\nresumed=\n",
        ));
        limits(json!({"running":40,"running_total":40,"children":40}));
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let outside = restricted(&app).await;
        std::os::unix::fs::symlink(outside.path(), "link").unwrap();
        let held: Vec<_> = (0..20)
        .map(|n| json!({"title":format!("c{n}"),"prompt":"c","kind":"explore","cwd":"sub","hold":true,
            "model":"claude-sonnet-5-5"}))
        .collect();
        worker(&app, "r", "w1", "task_queue", json!({ "tasks": held }))
            .await
            .unwrap();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = stop.clone();
        let flip = std::thread::spawn(move || {
            while !flag.load(std::sync::atomic::Ordering::Relaxed) {
                for (from, to) in [("sub", "spare"), ("link", "sub"), ("spare", "link")] {
                    fs::rename(from, to).unwrap();
                }
                std::thread::sleep(Duration::from_millis(3));
            }
        });
        for n in 2..22 {
            let args = json!({"task":format!("t{n}")});
            worker(&app, "r", "w1", "task_release", args).await.ok();
        }
        for n in 2..22 {
            let id = format!("t{n}");
            while matches!(
                row(&app, "r", &id).await["state"].as_str(),
                Some("queued" | "in_progress")
            ) {
                sleep(Duration::from_millis(10)).await;
            }
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        flip.join().unwrap();
        let log = Path::new(&env::var("HELDOUT_HOME").unwrap()).join("launched-in");
        let outside = outside.path().canonicalize().unwrap();
        let escaped: Vec<_> = fs::read_to_string(log)
            .unwrap()
            .lines()
            .filter(|dir| Path::new(dir).starts_with(&outside))
            .map(str::to_owned)
            .collect();
        assert!(escaped.is_empty(), "{} launched outside", escaped.len());
    }
);

isolated_test!(
    a_message_never_resumes_a_restricted_child_through_a_link,
    async {
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let outside = restricted(&app).await;
        worker(&app, "r", "w1", "task_queue", child_in("sub", "c"))
            .await
            .unwrap();
        until(&app, "r", "t2", "state", "done").await;
        swap_for_link(&outside);
        let note = json!({"to":"w2","kind":"note","text":"again"});
        let peer = worker(&app, "r", "w1", "tell_worker", note).await;
        let again = json!({"worker":"w2","message":"again"});
        let sent = lead(&app, "r", "worker_send", again).await;
        let error = peer.expect_err("resumed").to_string();
        assert!(error.contains("became a link"), "{error}");
        assert!(sent.map_or_else(
            |e| e.to_string().contains("became a link"),
            |v| v.to_string().contains("became a link")
        ));
        assert!(!app.workers.running("r", "w2"));
        untouched(&outside);
    }
);

isolated_test!(an_agent_that_can_never_resume_fails_and_says_why, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let outside = tempfile::tempdir().unwrap();
    let link = |dir: &str| {
        fs::rename(dir, format!("{dir}.moved")).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir).unwrap();
    };
    // Whether the parent has full access, and what happens to it while it waits for its child.
    type Happens<'a> = &'a dyn Fn(&str);
    let cases: [(&str, bool, Happens, &str); 4] = [
        (
            "removed",
            true,
            &|dir| fs::remove_dir_all(dir).unwrap(),
            "The workspace was removed",
        ),
        ("replaced", true, &link, "The worker workspace changed"),
        ("linked", false, &link, "moved or became a link"),
        // The last one, because no other agent starts after it.
        (
            "uninstalled",
            true,
            &|_| fs::remove_file("claude").unwrap(),
            "no longer installed",
        ),
    ];
    let home = env::current_dir().unwrap();
    let mut failed = Vec::new();
    for (n, (name, full, happens, why)) in cases.iter().enumerate() {
        let agents = [2 * n + 1, 2 * n + 2].map(|n| format!("w{n}"));
        let tasks = [3 * n + 1, 3 * n + 2].map(|n| format!("t{n}"));
        fs::create_dir(name).unwrap();
        let mut parent = task("hold-for-go parent");
        parent["cwd"] = (*name).into();
        parent["full_access"] = (*full).into();
        let mut after = task("after");
        after["after"] = json!(["#0"]);
        queue(&app, "r", vec![parent, after]).await;
        let mut child = read_only("hold-for-go child");
        // A restricted agent can only give work to one in its own folder.
        let beside = if *full {
            child["cwd"] = home.to_str().into();
            String::new()
        } else {
            format!("{name}.moved/")
        };
        worker(
            &app,
            "r",
            &agents[0],
            "task_queue",
            json!({"tasks":[child]}),
        )
        .await
        .unwrap();
        go(&format!("{name}/{}", agents[0]));
        until(&app, "r", &tasks[0], "status", "waiting").await;
        session(&app, "r", &agents[1]).await;
        happens(name);
        go(&format!("{beside}{}", agents[1]));
        until(&app, "r", &tasks[0], "state", "failed").await;
        let after = row(&app, "r", &tasks[1]).await["reason"].take();
        let told = notes(&app, "r").await;
        if after != "Dependency failed" || !told.contains(why) {
            failed.push(format!("{name}: {after} {told}"));
        }
    }
    assert!(failed.is_empty(), "{failed:#?}");
    untouched(&outside);
});

isolated_test!(
    work_that_starts_without_uncommitted_changes_says_so,
    async {
        use crate::failures::git;
        repo().await;
        fs::create_dir("other").unwrap();
        git("other", &["init", "-b", "main"]).await.unwrap();
        let other = env::current_dir().unwrap().join("other");
        let other = other.to_str().unwrap().to_owned();
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        // Two that write here, one that reads here and one that writes in another repository.
        let batch = async || {
            let mut there = writer("there");
            there["cwd"] = json!(other);
            let mut tasks = vec![writer("one"), read_only("read"), writer("two"), there];
            for task in &mut tasks {
                task["hold"] = true.into();
                task["criteria"] = json!([criterion("C1")]);
            }
            let reply = lead(&app, "r", "task_queue", json!({"tasks":tasks}));
            reply.await.unwrap()["note"].clone()
        };
        assert_eq!(batch().await, Value::Null);
        git(".", &["add", "-f", ".gitignore"]).await.unwrap();
        let here = "Your folder has uncommitted changes that t5, t7 will not see.";
        assert_eq!(batch().await, here);
        fs::write("other/new", "").unwrap();
        let both = format!(
            "Your folder has uncommitted changes that t9, t11 will not see. {other} has uncommitted changes that t12 will not see."
        );
        assert_eq!(batch().await, both);
    }
);

isolated_test!(only_a_writer_with_a_branch_holds_its_dependents, async {
    repo().await;
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    // Reads in the repository itself, on the Orchestrator's own branch.
    let mut explore = read_only("hold-for-go explore");
    explore.as_object_mut().unwrap().remove("workspace");
    let mut build = writer("hold-for-go build");
    build["after"] = json!(["#0"]);
    queue(&app, "r", vec![explore, build]).await;
    go("w1");
    until(&app, "r", "t1", "state", "done").await;
    let reply = accept(&app, "r", "t1").await;
    assert_eq!(reply["next"], "t1 is accepted.");
    until(&app, "r", "t2", "state", "in_progress").await;
});

isolated_test!(
    a_claimed_task_recorded_failed_explains_its_dependents,
    async {
        limits(json!({"running":1}));
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let mut mine = task("mine");
        mine["hold"] = true.into();
        let mut second = task("second");
        second["after"] = json!(["#1"]);
        queue(&app, "r", vec![task("hold-for-go busy"), mine, second]).await;
        lead(&app, "r", "task_release", json!({"task":"t2"}))
            .await
            .unwrap();
        lead(&app, "r", "task_claim", json!({"task":"t2"}))
            .await
            .unwrap();
        let outcome = json!({"task":"t2","summary":"no","outcome":"failed"});
        lead(&app, "r", "task_done", outcome).await.unwrap();
        assert_eq!(row(&app, "r", "t3").await["reason"], "Dependency failed");
        let told = notes(&app, "r").await;
        assert!(told.contains("t3") && told.contains("t2 failed"), "{told}");
    }
);

isolated_test!(
    a_reading_child_sees_what_its_parent_has_not_committed,
    async {
        repo().await;
        stub(&STUB.replace(
            "resumed=\n",
            "/bin/cat draft > \"$HELDOUT_HOME/$HELDOUT_AGENT.draft\"\nresumed=\n",
        ));
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![writer("hold-for-go parent")]).await;
        session(&app, "r", "w1").await;
        let own = crate::workspace::run_dir("r").unwrap().join("w1");
        fs::write(own.join("draft"), "not committed").unwrap();
        let kinds = ["explore", "research", "review", "quick"];
        let children = kinds.map(|kind| {
            json!({"title":kind,"prompt":"hold-for-go","kind":kind,"model":"claude-haiku-5-5"})
        });
        worker(&app, "r", "w1", "task_queue", json!({"tasks":children}))
            .await
            .unwrap();
        let home = env::var("HELDOUT_HOME").unwrap();
        for (kind, id) in kinds.iter().zip(["w2", "w3", "w4", "w5"]) {
            let seen = Path::new(&home).join(format!("{id}.draft"));
            soon(kind, || {
                fs::read_to_string(&seen).is_ok_and(|text| text == "not committed")
            })
            .await;
        }
    }
);

isolated_test!(a_restricted_writer_child_works_in_its_own_worktree, async {
    repo().await;
    stub(&STUB.replace(
        "resumed=\n",
        "pwd -P >> \"$HELDOUT_HOME/$HELDOUT_AGENT.pwd\"\nresumed=\n",
    ));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![read_only("hold-for-go parent")]).await;
    session(&app, "r", "w1").await;
    let mut child = writer("hold-for-go child");
    child["full_access"] = false.into();
    let mut after = read_only("hold-for-go after");
    after["after"] = json!(["#0"]);
    worker(
        &app,
        "r",
        "w1",
        "task_queue",
        json!({"tasks":[child, after]}),
    )
    .await
    .unwrap();
    session(&app, "r", "w2").await;
    let own = crate::workspace::run_dir("r").unwrap().join("w2");
    let status = lead(&app, "r", "worker_status", json!({"worker":"w2"}))
        .await
        .unwrap();
    assert_eq!(status["access"]["full"], false);
    assert_eq!(status["workspace"]["path"], own.to_str().unwrap());
    let started = Path::new(&env::var("HELDOUT_HOME").unwrap()).join("w2.pwd");
    assert_eq!(
        fs::read_to_string(started).unwrap().trim(),
        own.to_str().unwrap()
    );
    fs::write(own.join("w2.go"), "").unwrap();
    until(&app, "r", "t2", "state", "done").await;
    // A whole pass starts everything that can start.
    app.dispatch().await.unwrap();
    let waiting = row(&app, "r", "t3").await;
    assert_eq!(
        (&waiting["state"], &waiting["held"]),
        (&json!("queued"), &json!(true))
    );
});

isolated_test!(
    a_restricted_child_fails_at_once_when_its_folder_was_replaced,
    async {
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let outside = restricted(&app).await;
        // What takes the place of the folder, and what Heldout says about it.
        type Replace<'a> = &'a dyn Fn(&str);
        let link = |name: &str| std::os::unix::fs::symlink(outside.path(), name).unwrap();
        let pipe = |name: &str| {
            let made = std::process::Command::new("/usr/bin/mkfifo")
                .arg(name)
                .status();
            assert!(made.unwrap().success());
        };
        let file = |name: &str| fs::write(name, "").unwrap();
        let cases: [(&str, Replace, &str); 4] = [
            ("link", &link, "became a link"),
            ("pipe", &pipe, "is not a directory"),
            ("file", &file, "is not a directory"),
            ("nothing", &|_| {}, "was removed"),
        ];
        let held = cases.map(|(name, ..)| {
            fs::create_dir(name).unwrap();
            let mut child = child_in(name, name)["tasks"][0].take();
            child["hold"] = true.into();
            child
        });
        worker(&app, "r", "w1", "task_queue", json!({ "tasks": held }))
            .await
            .unwrap();
        // A blocked open would hold the runtime thread, where no timeout can fire. This lets it go
        // and tells whether anything was stuck: opening to write succeeds only if somebody reads.
        let (released, waiting) = std::sync::mpsc::channel::<()>();
        let watchdog = std::thread::spawn(move || {
            use std::os::unix::fs::OpenOptionsExt;
            // The open may be tried again, so keep letting it go until the call returns.
            let mut stuck = false;
            let mut patience = Duration::from_secs(8);
            while waiting.recv_timeout(patience) == Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            {
                let writer = fs::OpenOptions::new()
                    .write(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open("pipe");
                stuck |= writer.is_ok();
                if !stuck {
                    break;
                }
                patience = Duration::from_millis(20);
            }
            stuck
        });
        let mut failed = Vec::new();
        for (n, (name, replace, why)) in cases.iter().enumerate() {
            fs::remove_dir(name).unwrap();
            replace(name);
            let args = json!({"task":format!("t{}", n + 2)});
            let reply = lead(&app, "r", "task_release", args).await.unwrap();
            let tasks = app.store.tasks(Some("r".into())).await.unwrap();
            let said = tasks[n + 1].result.as_deref().unwrap_or_default();
            if reply["state"] != "failed" || !said.contains(why) {
                failed.push(format!("{name}: {reply} {said}"));
            }
        }
        released.send(()).ok();
        assert!(!watchdog.join().unwrap(), "stuck opening the pipe");
        assert!(failed.is_empty(), "{failed:#?}");
        assert_eq!(app.workers.list().len(), 1, "only the parent ever ran");
    }
);

isolated_test!(every_run_hears_what_a_restart_blocked, async {
    let app = open("lost2.db").await;
    let leads = (connect(&app, "r"), connect(&app, "s"));
    for run in ["r", "s"] {
        let mut second = task("second");
        second["after"] = json!(["#0"]);
        queue(&app, run, vec![task("hold-for-go lost"), second]).await;
        session(&app, run, "w1").await;
    }
    app.shutdown_workers().await;
    drop(leads);
    app.store.close().await.unwrap();
    // The records of both agents are gone.
    let db = rusqlite::Connection::open("lost2.db").unwrap();
    db.execute("DELETE FROM worker_sessions", []).unwrap();
    drop(db);
    let app = open("lost2.db").await;
    for run in ["r", "s"] {
        assert_eq!(row(&app, run, "t1").await["state"], "cancelled");
        let told = notes(&app, run).await;
        for text in [
            "Task t1 \"hold-for-go lost\" was interrupted by a restart.",
            "Task t2 \"second\" cannot start because t1 was interrupted by a restart.",
        ] {
            assert!(told.contains(text), "{run}: {told}");
        }
    }
});

/// Dispatch passes so far. Each one arms the hook for the next.
static PASSES: AtomicUsize = AtomicUsize::new(0);

fn count_passes() -> Result<()> {
    PASSES.fetch_add(1, Relaxed);
    *FAULT.lock().unwrap() = Some(count_passes);
    Ok(())
}

/// How many passes run in the next `seconds` of the dispatcher's clock. The clock stands still until
/// the last one is over, because the next minute counts from there.
async fn passes_in(seconds: u64) -> usize {
    let before = PASSES.load(Relaxed);
    tokio::time::pause();
    // A timer may be due up to a millisecond late.
    tokio::time::advance(Duration::from_millis(seconds * 1000 + 5)).await;
    let now = Instant::now();
    let due = |at: Option<Instant>| at.is_some_and(|at| at <= now);
    // A paused clock jumps to the next timer as soon as everything sleeps, so this never does.
    while RESTS.lock().unwrap().is_none_or(due) {
        tokio::task::yield_now().await;
    }
    tokio::time::resume();
    PASSES.load(Relaxed) - before
}

isolated_test!(a_late_task_starts_the_next_day_by_itself, async {
    limits(json!({"starts":1}));
    let app = open("late.db").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("first")]).await;
    until(&app, "r", "t1", "state", "done").await;
    // The end of w1 holds this lock until its result is stored, and wakes the queue right after.
    drop(app.workers.changes.lock().await);
    count_passes().unwrap();
    passes_in(0).await;
    assert_eq!(passes_in(0).await, 0);
    let late = queue(&app, "r", vec![task("hold-for-go late")]).await;
    assert_eq!(late[0]["reason"], "Start limit reached");
    // The limit stays closed, so Heldout looks once a minute and no more.
    passes_in(0).await;
    let quiet = [
        passes_in(59).await,
        passes_in(1).await,
        passes_in(60).await,
        passes_in(60).await,
    ];
    assert_eq!(quiet, [0, 1, 1, 1]);
    rusqlite::Connection::open("late.db")
        .unwrap()
        .execute_batch("UPDATE run_counters SET day = day - 1")
        .unwrap();
    assert!(passes_in(60).await > 0);
    until(&app, "r", "t2", "state", "in_progress").await;
});

isolated_test!(signed_out_starts_nothing_but_lets_work_finish, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let session = crate::config_dir().join("session.json");
    let signed_in = fs::read(&session).unwrap();
    let tasks = vec![task("hold-for-go one"), task("hold-for-go two")];
    queue(&app, "r", tasks).await;
    until(&app, "r", "t1", "state", "in_progress").await;

    fs::remove_file(&session).unwrap();
    for (tool, args) in [
        ("task_queue", json!({"tasks":[task("three")]})),
        ("task_release", json!({"task":"t2"})),
        ("task_retry", json!({"task":"t1"})),
        ("task_claim", json!({"task":"t2"})),
    ] {
        let error = lead(&app, "r", tool, args).await.unwrap_err();
        assert_eq!(error.to_string(), crate::account::NEEDED, "{tool}");
    }
    go("w1");
    until(&app, "r", "t1", "state", "done").await;
    // The end of w1 holds this lock until its slot is free.
    drop(app.workers.changes.lock().await);
    let follow_up = json!({"worker":"w1","message":"Go on."});
    let error = lead(&app, "r", "worker_send", follow_up).await.unwrap_err();
    assert_eq!(error.to_string(), crate::account::NEEDED);

    // What was queued before the sign-out waits too, and goes on after the next sign-in.
    until(&app, "r", "t2", "reason", "Not signed in").await;
    fs::write(&session, signed_in).unwrap();
    app.kick();
    until(&app, "r", "t2", "state", "in_progress").await;
    go("w2");
});
