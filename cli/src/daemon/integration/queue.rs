//! The task queue with real monitors and stub workers. No ports, no real harness.
use super::*;
use crate::daemon::relay::Connection;
use tokio::time::{sleep, timeout};

macro_rules! isolated_test {
    ($name:ident, $body:expr) => {
        #[tokio::test]
        async fn $name() {
            if env::var("FERN_ISOLATED").as_deref() != Ok("1") {
                isolated(concat!("daemon::integration::queue::", stringify!($name)));
                return;
            }
            assert_eq!(env::var_os("PATH"), env::var_os("FERN_HOME"));
            timeout(Duration::from_secs(60), $body).await.unwrap();
        }
    };
}

fn limits(limits: Value) {
    fs::create_dir_all(crate::config_dir()).unwrap();
    let config = json!({ "limits": limits }).to_string();
    fs::write(crate::config_dir().join("config.json"), config).unwrap();
}

async fn open(database: &str) -> App {
    let app = Daemon::new(
        Store::open(database.as_ref()).await.unwrap(),
        HashMap::new(),
        None,
    );
    app.initialize_workers().await.unwrap();
    app
}

fn connect(app: &App, run: &str) -> Arc<Connection> {
    app.connect_lead(run, true, std::process::id() as i32)
        .unwrap()
}

fn task(prompt: &str) -> Value {
    json!({"title":prompt,"prompt":prompt,"kind":"implement","workspace":"shared",
        "model":"claude-sonnet-5-5"})
}

fn read_only(prompt: &str) -> Value {
    let mut task = task(prompt);
    task["kind"] = "explore".into();
    task
}

async fn lead(app: &App, run: &str, name: &str, args: Value) -> Result<Value> {
    invoke(app, Some(run), None, name, &args).await
}

async fn worker(app: &App, run: &str, id: &str, name: &str, args: Value) -> Result<Value> {
    invoke(app, Some(run), Some(id), name, &args).await
}

async fn queue(app: &App, run: &str, tasks: Vec<Value>) -> Vec<Value> {
    let reply = lead(app, run, "task_queue", json!({ "tasks": tasks }))
        .await
        .unwrap();
    reply["tasks"].as_array().unwrap().clone()
}

async fn row(app: &App, run: &str, id: &str) -> Value {
    let list = lead(app, run, "task_list", json!({})).await.unwrap();
    let rows = list["tasks"].as_array().unwrap();
    rows.iter()
        .find(|t| t["task"] == id)
        .unwrap_or_else(|| panic!("no {id}: {list}"))
        .clone()
}

/// Waits until a task reads as expected.
async fn until(app: &App, run: &str, id: &str, field: &str, expected: &str) -> Value {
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

fn go(worker: &str) {
    fs::write(format!("{worker}.go"), "").unwrap();
}

async fn inbox(app: &App, run: &str) -> Vec<Value> {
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

    // Position decides between ready tasks, and t2 is ready once t1 is done.
    go("w1");
    let second = until(&app, "r", "t2", "state", "in_progress").await;
    assert_eq!(second["claimed_by"], "w2");
    assert_eq!(row(&app, "r", "t1").await["state"], "done");
    assert_eq!(row(&app, "r", "t4").await["state"], "queued");
    go("w2");
    assert_eq!(
        until(&app, "r", "t4", "state", "in_progress").await["claimed_by"],
        "w3"
    );
    go("w3");
    until(&app, "r", "t4", "state", "done").await;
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
    go("w4");
    until(&app, "r", "t3", "state", "done").await;

    // Claiming takes a queued task out of the dispatcher's hands.
    let mut mine = task("mine");
    mine["hold"] = true.into();
    queue(&app, "r", vec![mine]).await;
    let held = lead(&app, "r", "task_claim", json!({"task":"t5"})).await;
    assert!(held.unwrap_err().to_string().contains("Held for review"));
    lead(&app, "r", "task_release", json!({"task":"t5"}))
        .await
        .unwrap();
});

isolated_test!(open_children_and_start_limits, async {
    limits(json!({"open":3,"starts":2,"children":1,"depth":2}));
    let app = open(":memory:").await;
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
    let told = notes.iter().filter(|m| m["from"] == "fern").count();
    assert_eq!(told, 1, "{notes:?}");
    let extended = lead(&app, "r", "queue_extend", json!({})).await.unwrap();
    assert_eq!(extended["starts_left"], 60);
    until(&app, "r", "t3", "state", "in_progress").await;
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
    let children = json!({"tasks":[read_only("hold-for-go child"), {
        "title":"later","prompt":"later","kind":"explore","hold":true}]});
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
    a_failed_child_goes_to_the_parent_and_a_retry_climbs,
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
            (&retried["effort"], &retried["effort_source"]),
            (&json!("high"), &json!("climbed"))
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
        git(".", &["branch", "fern/r/w1"]).await.unwrap();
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
        let outside =
            json!({"tasks":[{"title":"look","prompt":"look","kind":"explore","cwd":"/"}]});
        let error = worker(&app, "r", reader, "task_queue", outside)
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
        assert!(branch.starts_with("fern/r/w"), "{edit}");
    }
);

isolated_test!(
    a_restart_keeps_the_queue_and_resumes_working_agents,
    async {
        limits(json!({"running":1}));
        let app = open("queue.db").await;
        let connection = connect(&app, "r");
        queue(
            &app,
            "r",
            vec![task("hold-for-go one"), task("hold-for-go two")],
        )
        .await;
        timeout(Duration::from_secs(5), async {
            while lead(&app, "r", "worker_status", json!({"worker":"w1"}))
                .await
                .unwrap()["session"]
                .is_null()
            {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        app.shutdown_workers().await;
        drop(connection);
        app.store.close().await.unwrap();

        // No Orchestrator is connected. The working agent carries on and nothing new starts.
        let app = open("queue.db").await;
        until(&app, "r", "t1", "state", "done").await;
        let resumed = fs::read_to_string("w1.resumed").unwrap();
        assert!(resumed.contains("Fern restarted while you were working."), "{resumed}");
        let waiting = row(&app, "r", "t2").await;
        assert_eq!(
            (&waiting["state"], &waiting["reason"]),
            (&json!("queued"), &json!("Paused"))
        );
        let _lead = connect(&app, "r");
        until(&app, "r", "t2", "state", "in_progress").await;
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

isolated_test!(two_runs_keep_their_own_workers_and_tasks, async {
    let app = open("runs.db").await;
    let (one, two) = (connect(&app, "a"), connect(&app, "b"));
    let first = queue(&app, "a", vec![task("hold-for-go a")]).await;
    let second = queue(&app, "b", vec![task("linger b")]).await;
    for rows in [&first, &second] {
        assert_eq!(
            (&rows[0]["task"], &rows[0]["worker"]),
            (&json!("t1"), &json!("w1"))
        );
    }
    let token = app.workers.test_token("a", "w1");
    assert!(app.workers.authenticated("a", "w1", &token));
    assert!(!app.workers.authenticated("b", "w1", &token));
    let sent = lead(
        &app,
        "a",
        "worker_send",
        json!({"worker":"*","message":"all"}),
    )
    .await
    .unwrap();
    assert_eq!(sent["workers"].as_array().unwrap().len(), 1, "{sent}");
    lead(&app, "b", "worker_stop", json!({"worker":"w1"}))
        .await
        .unwrap();
    assert_eq!(row(&app, "b", "t1").await["state"], "cancelled");
    assert_eq!(row(&app, "a", "t1").await["state"], "in_progress");
    assert!(app.workers.running("a", "w1"));
    drop((one, two));
    app.shutdown_workers().await;
    app.store.close().await.unwrap();

    let app = open("runs.db").await;
    until(&app, "a", "t1", "state", "done").await;
    assert_eq!(row(&app, "b", "t1").await["state"], "cancelled");
});

isolated_test!(queueing_tools_stop_at_the_depth_limit, async {
    limits(json!({"depth":2}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![task("hold-for-go parent")]).await;
    let child = json!({"tasks":[read_only("hold-for-go child")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    for (id, offered) in [("w1", true), ("w2", false)] {
        let mut headers = HeaderMap::new();
        headers.insert("x-fern-run", "r".parse().unwrap());
        headers.insert("x-fern-agent", id.parse().unwrap());
        let message = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let response = dispatch(app.clone(), headers, message).await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let reply: Value = serde_json::from_slice(&body).unwrap();
        let tools = reply["result"]["tools"].as_array().unwrap();
        let has = |name: &str| tools.iter().any(|t| t["name"] == name);
        for name in ["task_queue", "task_retry", "task_cancel", "worker_status"] {
            assert_eq!(has(name), offered, "{id} {name}");
        }
        assert!(has("task_done") && has("tell_parent"));
        assert!(!has("queue_extend") && !has("refer_to_user") && !has("worker_stop"));
    }
});

async fn session(app: &App, run: &str, id: &str) {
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
    sleep(Duration::from_millis(500)).await;
    assert_eq!(row(&app, "r", "t1").await["claimed_by"], "w1");
    let child = row(&app, "r", "t2").await;
    assert_eq!(child["claimed_by"], "w2");
    assert_ne!(child["state"], "failed", "{child}");
});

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
