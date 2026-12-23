//! Who picks the model of a task and what happens when that model cannot start, with stub clients
//! that write down the arguments they were started with.
use super::queue::{
    connect, go, inbox, lead, limits, notes, open, queue, read_only, row, task, until, worker,
};
use super::*;
use tokio::time::timeout;

const SONNET: &str = "claude-sonnet-5-5";
const SOL: &str = "gpt-6.2-sol";

macro_rules! isolated_test {
    ($name:ident, $body:expr) => {
        #[tokio::test]
        async fn $name() {
            if env::var("FERN_ISOLATED").as_deref() != Ok("1") {
                isolated(concat!("daemon::integration::choice::", stringify!($name)));
                return;
            }
            assert_eq!(env::var_os("PATH"), env::var_os("FERN_HOME"));
            let claude = STUB.replacen("\necho", "\necho \"$*\" > \"$FERN_AGENT.args\"\necho", 1);
            fs::write("claude", claude).unwrap();
            let codex = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex.sh");
            let _ = fs::remove_file("codex");
            std::os::unix::fs::symlink(codex, "codex").unwrap();
            codex_used(20, None);
            timeout(Duration::from_secs(60), $body).await.unwrap();
        }
    };
}

fn codex_used(percent: u32, resets_at: Option<i64>) {
    let quota = json!({"windowDurationMins":300,"usedPercent":percent,"resetsAt":resets_at});
    fs::write("codex-quota", quota.to_string()).unwrap();
}

/// Changes what Codex reports and lets the daemon see it, as the next pass of a minute would.
async fn codex_now(app: &App, percent: u32, resets_at: Option<i64>) {
    codex_used(percent, resets_at);
    app.usage.refresh().await.unwrap();
    app.dispatch().await.unwrap();
}

fn on(model: &str, prompt: &str) -> Value {
    let mut task = task(prompt);
    task["model"] = model.into();
    task
}

async fn refused(app: &App, name: &str, args: Value) -> String {
    let result = lead(app, "r", name, args.clone()).await;
    match result {
        Err(error) => error.to_string(),
        Ok(reply) => panic!("{name} {args} went through: {reply}"),
    }
}

/// What an agent wrote down, once it holds `part`: the arguments it got or what it resumed with.
async fn written(file: &str, part: &str) -> String {
    for _ in 0..1000 {
        let text = fs::read_to_string(file).unwrap_or_default();
        if text.ends_with('\n') && text.contains(part) {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no {part} in {file}: {:?}", fs::read_to_string(file));
}

fn in_an_hour() -> i64 {
    now_ms() / 1000 + 3600
}

isolated_test!(a_refusal_says_why_and_what_can_start_instead, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let reset = in_an_hour();
    let clock = crate::router::clock(reset * 1000);
    let open_codex =
        "claude-sonnet-5, gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol, gpt-6-luna. Choose";
    let no_codex = "claude-opus-5, claude-sonnet-5. Choose";
    let mut failed = Vec::new();
    for (codex, model, effort, why, instead) in [
        ("in", None, None, "name its model".to_owned(), open_codex),
        (
            "in",
            Some("gpt-7"),
            None,
            "gpt-7: not in the catalog".into(),
            open_codex,
        ),
        (
            "in",
            Some("gemini-4-argon"),
            None,
            "gemini-4-argon: turned off in Fern".into(),
            open_codex,
        ),
        (
            "in",
            Some("gemini-4-neon"),
            None,
            "gemini-4-neon: Antigravity is not installed".into(),
            open_codex,
        ),
        (
            "in",
            Some(SOL),
            Some("huge"),
            format!("{SOL}: supports effort low, medium, high, xhigh, max, not huge"),
            open_codex,
        ),
        (
            "out",
            Some(SOL),
            None,
            format!("{SOL}: Codex is not signed in"),
            no_codex,
        ),
        (
            "full",
            Some(SOL),
            None,
            format!("{SOL}: quota used up until {clock}"),
            no_codex,
        ),
    ] {
        let _ = fs::remove_file("codex-out");
        codex_used(if codex == "full" { 100 } else { 20 }, Some(reset));
        if codex == "out" {
            fs::write("codex-out", "").unwrap();
        }
        app.usage.refresh().await.unwrap();
        let mut task = task("hold-for-go");
        (task["model"], task["effort"]) = (json!(model), json!(effort));
        let error = refused(&app, "task_queue", json!({"tasks":[task]})).await;
        let start = format!("Nothing was queued. \"hold-for-go\": {why}. Models that can");
        if !error.starts_with(&start) || !error.contains(instead) {
            failed.push(format!("{codex} {model:?} {effort:?}: {error}"));
        }
    }
    assert!(failed.is_empty(), "{failed:#?}");
});

isolated_test!(
    one_model_that_cannot_start_holds_back_its_whole_batch,
    async {
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let mut batch: Vec<_> = (0..20)
            .map(|n| on(SONNET, &format!("hold-for-go {n}.")))
            .collect();
        batch[12]["model"] = "gpt-7".into();
        let error = refused(&app, "task_queue", json!({ "tasks": batch })).await;
        assert!(error.contains("\"hold-for-go 12.\": gpt-7"), "{error}");
        assert_eq!(error.matches("hold-for-go").count(), 1, "{error}");
        let list = lead(&app, "r", "task_list", json!({})).await.unwrap();
        assert_eq!(list["tasks"], json!([]));
        assert!(!fs::exists("w1.args").unwrap());

        batch[12]["model"] = SOL.into();
        let rows = queue(&app, "r", batch).await;
        assert_eq!(rows.len(), 20);
        assert_eq!(rows[0]["task"], "t1", "a refusal used up no id");
    }
);

isolated_test!(tasks_that_lose_their_model_wait_and_say_so_once, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let tasks = vec![
        on(SONNET, "hold-for-go first"),
        on(SOL, "hold-for-go second"),
        on("gpt-6-luna", "hold-for-go third"),
    ];
    queue(&app, "r", tasks).await;
    let reset = in_an_hour();
    codex_now(&app, 100, Some(reset)).await;
    let clock = crate::router::clock(reset * 1000);
    let used_up = format!("quota used up until {clock}");
    go("w1");
    until(&app, "r", "t1", "state", "done").await;
    for (id, model) in [("t2", SOL), ("t3", "gpt-6-luna")] {
        let waiting = until(&app, "r", id, "reason", &format!("{model}: {used_up}")).await;
        assert_eq!(waiting["state"], "queued", "{waiting}");
    }
    app.dispatch().await.unwrap();
    let told = notes(&app, "r").await;
    let expected = format!(
        "Queued tasks cannot start on their model. t2 \"hold-for-go second\": {SOL}: {used_up}. \
         t3 \"hold-for-go third\": gpt-6-luna: {used_up}. "
    );
    assert_eq!(
        told.matches("cannot start on their model").count(),
        1,
        "{told}"
    );
    assert!(told.contains(&expected), "{told}");

    // They start by themselves, in order, once there is quota again.
    codex_now(&app, 1, None).await;
    let next = until(&app, "r", "t2", "state", "in_progress").await;
    assert_eq!(next["model"], SOL);
    assert_eq!(
        row(&app, "r", "t3").await["reason"],
        "Waiting for a free agent"
    );
    assert_eq!(notes(&app, "r").await, told);
});

isolated_test!(
    a_waiting_task_takes_another_model_and_a_started_one_does_not,
    async {
        limits(json!({"running":1}));
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let tasks = vec![
            on(SONNET, "hold-for-go first"),
            on(SOL, "hold-for-go second"),
        ];
        queue(&app, "r", tasks).await;
        let release = |args: Value| {
            let app = app.clone();
            async move { lead(&app, "r", "task_release", args).await }
        };
        let error = refused(&app, "task_release", json!({"task":"t2"})).await;
        assert!(error.contains("t2 is not held"), "{error}");
        let started_row = row(&app, "r", "t1").await;
        let change = json!({"task":"t1","model":"claude-opus-5-5","effort":"max"});
        let error = refused(&app, "task_release", change.clone()).await;
        assert_eq!(error, "t1 is in progress and cannot be changed.");
        assert_eq!(row(&app, "r", "t1").await, started_row);

        codex_now(&app, 100, None).await;
        go("w1");
        until(
            &app,
            "r",
            "t2",
            "reason",
            &format!("{SOL}: quota used up, reset time unknown"),
        )
        .await;
        // The effort alone does not help, and a refusal changes nothing.
        for (args, why) in [
            (json!({"task":"t2","effort":"low"}), "quota used up"),
            (
                json!({"task":"t2","model":"gpt-7"}),
                "gpt-7: not in the catalog",
            ),
            (
                json!({"task":"t2","model":SONNET,"effort":"huge"}),
                "not huge",
            ),
        ] {
            let before = row(&app, "r", "t2").await;
            let error = refused(&app, "task_release", args).await;
            assert!(
                error.starts_with("Nothing changed. ") && error.contains(why),
                "{error}"
            );
            assert_eq!(row(&app, "r", "t2").await, before);
        }
        release(json!({"task":"t2","model":"claude-opus-5-5","effort":"xhigh"}))
            .await
            .unwrap();
        let running = until(&app, "r", "t2", "state", "in_progress").await;
        assert_eq!(
            (
                &running["model"],
                &running["effort"],
                &running["effort_source"]
            ),
            (
                &json!("claude-opus-5-5"),
                &json!("xhigh"),
                &json!("explicit")
            )
        );
        let args = written("w2.args", "--model").await;
        assert!(args.contains("--model claude-opus-5-5"), "{args}");
        assert!(args.contains("--effort xhigh"), "{args}");

        go("w2");
        until(&app, "r", "t2", "state", "done").await;
        let error = refused(&app, "task_release", json!({"task":"t2","model":SONNET})).await;
        assert_eq!(error, "t2 is done and cannot be changed.");
    }
);

isolated_test!(
    a_retry_keeps_its_model_and_effort_unless_others_are_named,
    async {
        limits(json!({"attempts":5}));
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let mut first = on(SOL, "reject");
        first["effort"] = "high".into();
        queue(&app, "r", vec![first]).await;
        let mut failed = Vec::new();
        for (change, model, effort, source) in [
            (json!({}), SOL, "high", "explicit"),
            (json!({"effort":"low"}), SOL, "low", "explicit"),
            (
                json!({"model":"gpt-6.3-astra"}),
                "gpt-6.3-astra",
                "low",
                "explicit",
            ),
            (
                json!({"model":SONNET,"effort":"max"}),
                SONNET,
                "max",
                "explicit",
            ),
        ] {
            until(&app, "r", "t1", "state", "failed").await;
            let mut args = json!({"task":"t1"});
            args.as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            lead(&app, "r", "task_retry", args).await.unwrap();
            let task = row(&app, "r", "t1").await;
            if (&task["model"], &task["effort"], &task["effort_source"])
                != (&json!(model), &json!(effort), &json!(source))
            {
                failed.push(format!("{change}: {task}"));
            }
        }
        assert!(failed.is_empty(), "{failed:#?}");
        // Each result named what to judge the next choice by.
        until(&app, "r", "t1", "state", "failed").await;
        let told = notes(&app, "r").await;
        for expected in [
            format!("Failed on {SOL} at high effort: permission denied"),
            format!("Failed on {SONNET} at max effort: permission denied"),
        ] {
            assert!(told.contains(&expected), "{expected}: {told}");
        }
        let guide = lead(&app, "r", "routing_guide", json!({})).await.unwrap();
        let guide = guide.as_str().unwrap();
        assert!(
            guide.contains(", failed implement 3 times, last 0m ago ("),
            "{guide}"
        );
    }
);

isolated_test!(a_retry_on_a_model_without_quota_is_refused, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![on(SOL, "reject")]).await;
    until(&app, "r", "t1", "state", "failed").await;
    codex_now(&app, 100, None).await;
    let error = refused(&app, "task_retry", json!({"task":"t1"})).await;
    assert!(error.starts_with("Nothing changed. "), "{error}");
    assert!(error.contains("quota used up"), "{error}");
    let still = row(&app, "r", "t1").await;
    assert_eq!(
        (&still["state"], &still["attempt"]),
        (&json!("failed"), &json!(1))
    );
    let other = json!({"task":"t1","model":SONNET,"prompt":"hold-for-go"});
    lead(&app, "r", "task_retry", other).await.unwrap();
    until(&app, "r", "t1", "state", "in_progress").await;
});

isolated_test!(
    an_agent_chooses_for_its_children_and_hears_when_one_cannot_start,
    async {
        limits(json!({"running":2}));
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![on(SONNET, "hold-for-go parent")]).await;
        let child = |model: &str, prompt: &str| {
            let mut task = read_only(prompt);
            task["model"] = model.into();
            task
        };
        let args = json!({"tasks":[child("gpt-7", "child")]});
        let error = worker(&app, "r", "w1", "task_queue", args)
            .await
            .unwrap_err();
        assert!(
            error.to_string().contains("gpt-7: not in the catalog"),
            "{error}"
        );
        let children =
            json!({"tasks":[child(SONNET, "hold-for-go a"), child(SOL, "hold-for-go b")]});
        worker(&app, "r", "w1", "task_queue", children)
            .await
            .unwrap();
        for (id, who) in [("w1", "Chosen by the Orchestrator"), ("w2", "Chosen by w1")] {
            let status = lead(&app, "r", "worker_status", json!({"worker":id}));
            assert_eq!(status.await.unwrap()["reason"], who);
        }

        // The parent waits. Its second child loses its model, which is news before the first ends.
        codex_now(&app, 100, None).await;
        go("w2");
        until(&app, "r", "t3", "state", "queued").await;
        go("w1");
        written("w1.resumed", &format!("{SOL}: quota used up")).await;
        // Only whoever queued it hears of it.
        let told = notes(&app, "r").await;
        assert!(!told.contains("cannot start on their model"), "{told}");

        let other = json!({"task":"t3","model":SONNET});
        lead(&app, "r", "task_release", other).await.unwrap();
        let running = until(&app, "r", "t3", "state", "in_progress").await;
        let status = lead(
            &app,
            "r",
            "worker_status",
            json!({"worker":running["worker"]}),
        );
        assert_eq!(
            status.await.unwrap()["reason"],
            "Chosen by the Orchestrator"
        );
    }
);

isolated_test!(
    a_restart_keeps_what_waits_for_quota_and_repeats_no_notice,
    async {
        limits(json!({"running":1}));
        let app = open("choice.db").await;
        let connection = connect(&app, "r");
        let tasks = vec![
            on(SONNET, "hold-for-go first"),
            on(SOL, "hold-for-go second"),
        ];
        queue(&app, "r", tasks).await;
        codex_now(&app, 100, None).await;
        go("w1");
        let reason = format!("{SOL}: quota used up, reset time unknown");
        until(&app, "r", "t2", "reason", &reason).await;
        let before = notes(&app, "r").await;
        assert!(before.contains("cannot start on their model"), "{before}");
        app.shutdown_workers().await;
        drop(connection);
        app.store.close().await.unwrap();

        let app = open("choice.db").await;
        let _lead = connect(&app, "r");
        app.dispatch().await.unwrap();
        until(&app, "r", "t2", "reason", &reason).await;
        assert_eq!(notes(&app, "r").await, before);
        codex_now(&app, 5, None).await;
        let running = until(&app, "r", "t2", "state", "in_progress").await;
        assert_eq!(running["model"], SOL);
    }
);

isolated_test!(
    tasks_queued_by_1_0_2_ask_for_a_model_or_keep_the_one_they_ran_on,
    async {
        limits(json!({"running":1}));
        let app = open("choice.db").await;
        let connection = connect(&app, "r");
        let mut failing = on(SONNET, "reject");
        failing["effort"] = "high".into();
        queue(&app, "r", vec![failing, on(SOL, "hold-for-go old")]).await;
        until(&app, "r", "t1", "state", "failed").await;
        app.shutdown_workers().await;
        drop(connection);
        app.store.close().await.unwrap();
        // That version stored a size, no model unless the user named one, and raised efforts itself.
        let old = rusqlite::Connection::open("choice.db").unwrap();
        let version: i64 = old
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 18, "the schema of 1.0.2");
        let changed = old
        .execute(
            "UPDATE tasks SET size = 'medium', model = NULL, effort = NULL,
             extra = json_remove(json_set(extra, '$.route.effort_source',
                CASE WHEN json_extract(extra, '$.route') IS NULL THEN NULL ELSE 'climbed' END), '$.blocked', '$.chosen_by')",
            [],
        )
        .unwrap();
        assert_eq!(changed, 2);
        old.execute(
            "UPDATE tasks SET state = 'queued', claimed_by = NULL WHERE task_id = 't2'",
            [],
        )
        .unwrap();
        drop(old);

        let app = open("choice.db").await;
        let _lead = connect(&app, "r");
        app.dispatch().await.unwrap();
        until(&app, "r", "t2", "reason", "No model chosen").await;
        app.dispatch().await.unwrap();
        let told = notes(&app, "r").await;
        assert_eq!(
            told.matches("t2 \"hold-for-go old\": No model chosen.")
                .count(),
            1,
            "{told}"
        );
        let other = json!({"task":"t2","model":SONNET});
        lead(&app, "r", "task_release", other).await.unwrap();
        let running = until(&app, "r", "t2", "state", "in_progress").await;
        assert_eq!(
            (&running["model"], &running["effort"]),
            (&json!(SONNET), &json!("medium"))
        );
        fs::write(format!("{}.go", running["worker"].as_str().unwrap()), "").unwrap();
        until(&app, "r", "t2", "state", "done").await;

        lead(
            &app,
            "r",
            "task_retry",
            json!({"task":"t1","prompt":"hold-for-go"}),
        )
        .await
        .unwrap();
        let again = until(&app, "r", "t1", "state", "in_progress").await;
        assert_eq!(
            (&again["model"], &again["effort"]),
            (&json!(SONNET), &json!("high"))
        );
        let status = lead(
            &app,
            "r",
            "worker_status",
            json!({"worker":again["worker"]}),
        );
        assert_eq!(status.await.unwrap()["reason"], Value::Null);
        assert!(
            inbox(&app, "r")
                .await
                .iter()
                .all(|m| m["kind"] != "question")
        );
    }
);
