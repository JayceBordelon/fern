//! Criteria from the queue to acceptance: who grades, what an agent reads when its work has to change,
//! when it ends and what may leave this machine. Stub clients write down every prompt they get, one line
//! for each turn, and their arguments.
use super::queue::{
    connect, go, inbox, lead, limits, open, queue, read_only, repo, row, session, soon, task,
    until, worker, writer,
};
use super::*;
use tokio::time::timeout;

/// In every criterion, evidence and reason of one test, and never allowed off this machine.
const PRIVATE: &str = "canary-77ab30";

/// What the Orchestrator asks for after a confirmed fail.
const FIX: &str = "a.txt says 1 and has to say 2, see cat a.txt.";

macro_rules! isolated_test {
    ($name:ident, $body:expr) => {
        #[tokio::test]
        async fn $name() {
            if env::var("HELDOUT_ISOLATED").as_deref() != Ok("1") {
                let test = concat!("daemon::integration::rubric::", stringify!($name));
                let printed = isolated(test);
                assert!(!printed.contains(PRIVATE), "{printed}");
                return;
            }
            assert_eq!(env::var_os("PATH"), env::var_os("HELDOUT_HOME"));
            let saves = "\nprintf '%s\\n' \"$record\" >> \"$HELDOUT_AGENT.prompts\"\nprintf '%s\\n' \"$@\" >> \"$HELDOUT_AGENT.args\"\nreplay \"$record\"\n";
            let claude = STUB.replacen("\nreplay \"$record\"\n", saves, 1);
            assert_ne!(claude, STUB);
            fs::write("claude", claude).unwrap();
            timeout(Duration::from_secs(60), $body).await.unwrap();
        }
    };
}

fn graded(mut task: Value, ids: &[&str]) -> Value {
    task["criteria"] = ids.iter().map(|id| criterion(id)).collect();
    task
}

async fn refused(app: &App, name: &str, args: Value) -> String {
    match lead(app, "r", name, args.clone()).await {
        Err(error) => error.to_string(),
        Ok(reply) => panic!("{name} {args} went through: {reply}"),
    }
}

/// Grades criteria, each as `(id, result, evidence)`.
async fn grade(app: &App, id: &str, grades: &[(&str, &str, &str)]) -> Value {
    let one = |&(id, result, evidence): &(&str, &str, &str)| {
        let fix = (result == "fail").then_some(FIX);
        json!({"id":id,"result":result,"evidence":evidence,"follow_up":fix})
    };
    let grades: Vec<_> = grades.iter().map(one).collect();
    let args = json!({"task":id,"grades":grades});
    lead(app, "r", "task_grade", args).await.unwrap()
}

/// Fails one criterion on both looks.
async fn fail(app: &App, task: &str, id: &str, evidence: &str) -> Value {
    grade(app, task, &[(id, "fail", "first look")]).await;
    grade(app, task, &[(id, "fail", evidence)]).await
}

async fn send(app: &App, id: &str, text: &str) -> Value {
    let args = json!({"worker":id,"message":text});
    lead(app, "r", "worker_send", args).await.unwrap()
}

/// The rubric as a viewer of the run gets it.
async fn seen(app: &App, id: &str) -> Value {
    let tasks = app.store.tasks(Some("r".into())).await.unwrap();
    tasks.iter().find(|t| t.id == id).unwrap().wire()["rubric"].clone()
}

/// What an agent was told in its turn `n`, from 1.
async fn turn(file: &str, n: usize) -> String {
    let mut text = String::new();
    soon(&format!("turn {n} in {file}"), || {
        let all = fs::read_to_string(file).unwrap_or_default();
        text = all.lines().nth(n - 1).unwrap_or_default().into();
        !text.is_empty() && all.lines().count() >= n && all.ends_with('\n')
    })
    .await;
    text
}

fn has(text: &str, parts: &[&str], none: &[&str]) {
    for part in parts {
        assert!(text.contains(part), "no {part:?}: {text}");
    }
    // The random name of a temporary folder can hold something as short as `C2`.
    let inside = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
    for part in none {
        let there = text.match_indices(part).any(|(at, _)| {
            let after = text[at + part.len()..].chars().next();
            !inside(text[..at].chars().next_back()) && !inside(after)
        });
        assert!(!there, "{part:?} is there: {text}");
    }
}

isolated_test!(
    a_grade_withdrawn_during_the_checkout_stops_the_next_task,
    async {
        repo().await;
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let mut after = writer("hold-for-go after");
        after["after"] = json!(["#0"]);
        let first = graded(read_only("one"), &["C1"]);
        queue(&app, "r", vec![first, after]).await;
        until(&app, "r", "t1", "state", "done").await;
        use std::os::unix::fs::PermissionsExt;
        let hook = ".git/hooks/post-checkout";
        let wait = "#!/bin/sh\n: > \"$HELDOUT_HOME/preparing\"\nwhile [ ! -f \"$HELDOUT_HOME/go-on\" ]; do /bin/sleep .02; done\n";
        fs::write(hook, wait).unwrap();
        fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
        let home = std::path::Path::new(&env::var("HELDOUT_HOME").unwrap()).to_owned();

        // The first call also starts what is ready, so it answers only after the checkout.
        let withdraw = async {
            soon("the checkout", || home.join("preparing").exists()).await;
            grade(&app, "t1", &[("C1", "unknown", "cannot tell")]).await
        };
        let release = async {
            while seen(&app, "t1").await["state"] != "accepted" {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            while seen(&app, "t1").await["state"] == "accepted" {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            fs::write(home.join("go-on"), "").unwrap();
        };
        tokio::join!(
            grade(&app, "t1", &[("C1", "pass", "seen")]),
            withdraw,
            release
        );

        let waiting = until(&app, "r", "t2", "reason", "After t1 is accepted").await;
        assert_eq!(waiting["state"], "queued", "{waiting}");
        assert_eq!(waiting["attempt"], 0);
        assert!(waiting["claimed_by"].is_null(), "{waiting}");
        let run = crate::workspace::run_dir("r").unwrap();
        assert!(!run.join("w2").exists() && !run.join("w2.repo").exists());
        grade(&app, "t1", &[("C1", "pass", "seen again")]).await;
        until(&app, "r", "t2", "state", "in_progress").await;
    }
);

isolated_test!(work_is_accepted_at_the_last_pass_and_not_before, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut after = task("hold-for-go after");
    after["after"] = json!(["#0"]);
    let first = graded(task("hold-for-go one"), &["C1", "C2", "C3"]);
    queue(&app, "r", vec![first, after]).await;
    let one = |id: &str, result: &str, evidence: &str| json!({"task":"t1","grades":[{"id":id,"result":result,"evidence":evidence}]});
    let early = refused(&app, "task_grade", one("C1", "pass", "seen")).await;
    has(&early, &["t1 is in progress"], &[]);
    let brief = turn("w1.prompts", 1).await;
    has(&brief, &["hold-for-go one"], &["holds.", "Look at", "C1"]);
    go("w1");
    until(&app, "r", "t1", "state", "done").await;

    let sheet = lead(&app, "r", "task_grade", json!({"task":"t1"}))
        .await
        .unwrap();
    assert_eq!(sheet["criteria"][2]["check"], "Look at C3.");
    assert_eq!(sheet["accepted"], false);
    assert!(!sheet["rules"].as_array().unwrap().is_empty(), "{sheet}");

    // Nothing of a refused call is kept.
    let mut by_doer = one("C1", "pass", "seen");
    by_doer["grades"][0]["by"] = "w1".into();
    let mut by_nobody = one("C1", "pass", "seen");
    by_nobody["grades"][0]["by"] = "w9".into();
    let twice = json!({"id":"C1","result":"fail","evidence":"seen"});
    let mut half = one("C1", "pass", "seen");
    half["grades"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"C9","result":"pass","evidence":"seen"}));
    for (args, why) in [
        (one("C1", "pass", "  "), "C1: give evidence"),
        (one("C1", "fail", ""), "C1: give evidence"),
        (one("C1", "good", "seen"), "pass, fail or unknown"),
        (one("C9", "pass", "seen"), "This task has C1, C2, C3"),
        (half, "No criterion \"C9\""),
        (
            json!({"task":"t1","grades":[twice, twice]}),
            "graded twice in one call",
        ),
        (
            json!({"task":"t1","grades":[]}),
            "a list of id, result and evidence",
        ),
        (by_doer, "w1 did this work"),
        (by_nobody, "No agent \"w9\""),
    ] {
        has(&refused(&app, "task_grade", args).await, &[why], &[]);
    }
    assert_eq!(row(&app, "r", "t1").await["passed"], "0 of 3");

    grade(&app, "t1", &[("C1", "pass", "seen")]).await;
    let reply = grade(
        &app,
        "t1",
        &[("C2", "pass", "seen"), ("C3", "unknown", "no device")],
    )
    .await;
    assert_eq!(
        (&reply["accepted"], &reply["passed"]),
        (&json!(false), &json!("2 of 3"))
    );
    has(
        reply["next"].as_str().unwrap(),
        &["Unknown is not a pass", "C3"],
        &["C1"],
    );
    let waiting = row(&app, "r", "t2").await;
    assert_eq!(waiting["reason"], "After t1 is accepted");
    assert_eq!(waiting["state"], "queued");
    let reply = grade(&app, "t1", &[("C3", "pass", "seen")]).await;
    assert_eq!(reply["accepted"], true);
    until(&app, "r", "t2", "state", "in_progress").await;
    let done = seen(&app, "t1").await;
    assert_eq!(
        (&done["state"], &done["passed"]),
        (&json!("accepted"), &json!(3))
    );
});

isolated_test!(work_goes_on_with_exactly_what_has_to_change, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![graded(task("edit"), &["C1", "C2"])]).await;
    until(&app, "r", "t1", "state", "done").await;
    let grades = [("C1", "pass", "it is fine"), ("C2", "fail", "first look")];
    let reply = grade(&app, "t1", &grades).await;
    has(
        reply["next"].as_str().unwrap(),
        &["Look at C2 once more"],
        &["worker_send"],
    );

    // One look is not enough to send it back, and says so. No text for the agent names a criterion.
    let message = |text: &str| json!({"worker":"w1","message":text});
    let why = refused(&app, "worker_send", message("Go on.")).await;
    has(&why, &["C2 failed once", "a second time"], &[]);
    assert_eq!(row(&app, "r", "t1").await["state"], "done");
    let bare = json!({"task":"t1","grades":[{"id":"C2","result":"fail","evidence":"x","follow_up":"C2 is wrong."}]});
    let why = refused(&app, "task_grade", bare).await;
    has(&why, &["names C2", "Say in plain words"], &[]);
    let reply = grade(&app, "t1", &[("C2", "fail", "second look")]).await;
    let next = [
        "C2 failed on both looks",
        "worker_send if its approach is sound",
        "task_retry, with fresh if it is not",
        "Heldout adds your follow_up",
    ];
    has(reply["next"].as_str().unwrap(), &next, &[]);
    assert_eq!(seen(&app, "t1").await["state"], "failed");
    let why = refused(&app, "worker_send", message("Look at C2.")).await;
    has(&why, &["names C2"], &[]);

    send(&app, "w1", "One thing is left.").await;
    let told = turn("w1.prompts", 2).await;
    let none = ["holds.", "it is fine", "second look", "1 of 2", "C2"];
    has(&told, &["One thing is left.", FIX], &none);

    // Everything is checked again, with the earlier check and evidence next to it.
    let again = until(&app, "r", "t1", "state", "done").await;
    assert_eq!(
        (&again["attempt"], &again["passed"]),
        (&json!(2), &json!("0 of 2"))
    );
    let mut done = Vec::new();
    while done.len() < 2 {
        done = inbox(&app, "r").await;
        done.retain(|m| m["kind"] == "done");
    }
    let parts = [
        "Outdated pass: it is fine",
        "Outdated fail: second look",
        "Look at C1.",
    ];
    has(done[1]["text"].as_str().unwrap(), &parts, &[]);
    let reply = grade(&app, "t1", &[("C2", "pass", "fixed")]).await;
    assert_eq!(
        (&reply["accepted"], &reply["passed"]),
        (&json!(false), &json!("1 of 2"))
    );
    let reply = grade(&app, "t1", &[("C1", "pass", "still fine")]).await;
    assert_eq!(reply["accepted"], true);
    assert_eq!(reply["next"], "t1 is accepted after 1 follow-up.");
    let returns = seen(&app, "t1").await["returns"].clone();
    assert_eq!(
        (&returns[0]["agent"], &returns[0]["attempt"]),
        (&json!("w1"), &json!(1))
    );
    assert_eq!(returns[0]["model"], "claude-sonnet-5-5");
    let failed = json!([{"id":"C2","area":"correctness","evidence":"second look","follow_up":FIX}]);
    assert_eq!(
        (returns.as_array().unwrap().len(), &returns[0]["failed"]),
        (1, &failed)
    );

    // A follow-up takes acceptance back until it is graded again, but is no attempt.
    send(&app, "w1", "One more thing.").await;
    has(&turn("w1.prompts", 3).await, &["One more thing."], &[FIX]);
    let more = until(&app, "r", "t1", "state", "done").await;
    assert_eq!(
        (&more["attempt"], &more["accepted"]),
        (&json!(2), &json!(false))
    );
    let returned = seen(&app, "t1").await["returns"].clone();
    assert_eq!(returned.as_array().unwrap().len(), 1);
});

isolated_test!(
    a_retry_tells_a_new_agent_what_has_to_change_and_where_the_work_is,
    async {
        repo().await;
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        let work = graded(writer("edit"), &["C1", "C2"]);
        queue(&app, "r", vec![work, read_only("check it")]).await;
        for id in ["t1", "t2"] {
            until(&app, "r", id, "state", "done").await;
        }
        let retry = json!({"task":"t1","prompt":"again"});
        let why = refused(&app, "task_retry", retry.clone()).await;
        has(
            &why,
            &["Grade work that is done with task_grade first"],
            &[],
        );
        // An agent of its own checked it.
        let checked = json!({"task":"t1","grades":[
            {"id":"C1","result":"pass","evidence":"it is fine","by":"w2"},
            {"id":"C2","result":"fail","evidence":"first look","by":"w2"}]});
        lead(&app, "r", "task_grade", checked).await.unwrap();
        has(
            &refused(&app, "task_retry", retry.clone()).await,
            &["a second time"],
            &[],
        );
        grade(&app, "t1", &[("C2", "fail", "second look")]).await;
        // Another attempt always has a new agent, so whoever checked the work never goes on with it.
        let next = lead(&app, "r", "task_retry", retry).await.unwrap();
        assert_eq!(next["claimed_by"], "w3", "{next}");
        let run = crate::workspace::run_dir("r").unwrap();
        let told = turn(run.join("w3/w3.prompts").to_str().unwrap(), 1).await;
        let parts = [
            "again",
            "Earlier work on this task exists. It is on branch heldout/r/w1.",
            FIX,
        ];
        let none = ["holds.", "it is fine", "look", "C2", "attempt", "fail"];
        let task = told.split_once("Earlier work").unwrap().1;
        has(&told, &parts, &["holds.", "it is fine", "second look"]);
        has(task.split_once("yourself").unwrap().0, &[], &none);
        let again = until(&app, "r", "t1", "state", "done").await;
        assert_eq!(
            (&again["attempt"], &again["passed"]),
            (&json!(2), &json!("0 of 2"))
        );

        // Neither agent that did it may check this work.
        for who in ["w1", "w3"] {
            let args =
                json!({"task":"t1","grades":[{"id":"C1","result":"pass","evidence":"x","by":who}]});
            let why = refused(&app, "task_grade", args).await;
            has(&why, &["did this work"], &[]);
        }
    }
);

isolated_test!(
    a_fresh_retry_starts_from_the_base_without_the_earlier_work,
    async {
        use crate::failures::git;
        repo().await;
        let base = git(".", &["rev-parse", "HEAD"]).await.unwrap();
        let app = open(":memory:").await;
        let _lead = connect(&app, "r");
        queue(&app, "r", vec![graded(writer("hold-for-go edit"), &["C1"])]).await;
        let run = crate::workspace::run_dir("r").unwrap();
        let first = run.join("w1").to_str().unwrap().to_owned();
        turn(&format!("{first}/w1.prompts"), 1).await;
        git(&first, &["commit", "--allow-empty", "-m", "a dead end"])
            .await
            .unwrap();
        go(&format!("{first}/w1"));
        until(&app, "r", "t1", "state", "done").await;
        fail(&app, "t1", "C1", "seen").await;
        let word = json!({"task":"t1","fresh":"yes"});
        let why = refused(&app, "task_retry", word).await;
        has(&why, &["fresh must be a boolean"], &[]);

        let gone = "Somebody tried this task before and the approach did not work.";
        let earlier = "Earlier work on this task exists.";
        // The choice holds for one agent. The one after it goes on with the work again.
        for (n, fresh, says, none) in [
            (2, true, gone, [earlier, "heldout/r/w1"]),
            (
                3,
                false,
                "It is on branch heldout/r/w2.",
                [gone, "heldout/r/w1"],
            ),
        ] {
            let retry = json!({"task":"t1","fresh":fresh});
            let next = lead(&app, "r", "task_retry", retry).await.unwrap();
            let id = format!("w{n}");
            assert_eq!(next["claimed_by"], id, "{next}");
            let folder = run.join(&id).to_str().unwrap().to_owned();
            let told = turn(&format!("{folder}/{id}.prompts"), 1).await;
            has(&told, &[says, FIX], &none);
            assert_eq!(git(&folder, &["rev-parse", "HEAD"]).await.unwrap(), base);
            go(&format!("{folder}/{id}"));
            until(&app, "r", "t1", "state", "done").await;
            if fresh {
                fail(&app, "t1", "C1", "seen").await;
            }
        }
        let reply = grade(&app, "t1", &[("C1", "pass", "seen")]).await;
        assert_eq!(reply["next"], "t1 is accepted after 2 follow-ups.");
    }
);

isolated_test!(a_check_on_a_model_of_the_same_provider_is_noted, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut other = read_only("third look");
    other["model"] = "gpt-6.3-astra".into();
    let looks = [read_only("one look"), read_only("another look"), other];
    let mut tasks = vec![graded(task("edit"), &["C1", "C2"])];
    tasks.extend(looks);
    queue(&app, "r", tasks).await;
    until(&app, "r", "t1", "state", "done").await;
    let advice = "An independent check needs another model family.";
    for (by, note) in [
        (
            [Some("w2"), None],
            "w2 and w1 both run on Anthropic models.",
        ),
        (
            [Some("w3"), Some("w2")],
            "w2, w3 and w1 all run on Anthropic models.",
        ),
        ([Some("w4"), None], ""),
    ] {
        let one = |(id, by)| json!({"id":id,"result":"unknown","evidence":"x","by":by});
        let grades: Vec<_> = ["C1", "C2"].into_iter().zip(by).map(one).collect();
        let args = json!({"task":"t1","grades":grades});
        let reply = lead(&app, "r", "task_grade", args).await.unwrap();
        let next = reply["next"].as_str().unwrap();
        assert_eq!(next.contains(advice), !note.is_empty(), "{by:?}: {next}");
        has(next, &[note], &[]);
    }
});

isolated_test!(what_is_graded_stays_in_the_words_of_the_task, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut list = task("edit the list");
    list["hold"] = true.into();
    list["criteria"] = json!([criterion("C1")]);
    let quote = |text: &str| json!({"kind":"task","text":text});
    let mut wrong = list.clone();
    wrong["criteria"][0]["basis"] = quote("sort the list");
    let why = refused(&app, "task_queue", json!({"tasks":[wrong]})).await;
    let parts = [
        "C1: the task does not say \"sort the list\"",
        "Put it in the task",
    ];
    has(&why, &parts, &[]);
    list["criteria"][0]["basis"] = quote("the list");
    queue(&app, "r", vec![list]).await;

    // Another text of the task has to say it too.
    let table = json!({"task":"t1","prompt":"edit the table"});
    let why = refused(&app, "task_release", table.clone()).await;
    has(&why, &["no longer says \"the list\", which C1 checks"], &[]);
    lead(&app, "r", "task_release", json!({"task":"t1"}))
        .await
        .unwrap();
    until(&app, "r", "t1", "state", "done").await;
    fail(&app, "t1", "C1", "seen").await;
    let why = refused(&app, "task_retry", table).await;
    has(&why, &["no longer says"], &[]);

    // What the agent was told later is part of its task. What it said itself is not.
    let add = json!({"task":"t1","id":"C2","area":"correctness","pass":"It has 7 rows.",
        "check":"Count.","basis":quote("keep 7 rows"),"reason":"The user wants it."});
    let why = refused(&app, "task_amend", add.clone()).await;
    has(&why, &["the task does not say \"keep 7 rows\""], &[]);
    fs::write("w1.wait", "").unwrap();
    send(&app, "w1", "Also keep 7 rows.").await;
    let said = json!({"kind":"note","text":"I made it blue."});
    worker(&app, "r", "w1", "tell_parent", said).await.unwrap();
    let reply = lead(&app, "r", "task_amend", add.clone()).await.unwrap();
    has(
        reply["next"].as_str().unwrap(),
        &["The agent does not know"],
        &[],
    );
    let mut blue = add;
    blue["id"] = "C3".into();
    blue["basis"] = quote("made it blue");
    let why = refused(&app, "task_amend", blue).await;
    has(&why, &["the task does not say"], &[]);
    fs::remove_file("w1.wait").unwrap();
    until(&app, "r", "t1", "state", "done").await;
    let rubric = seen(&app, "t1").await;
    assert_eq!(rubric["criteria"][1]["basis"], quote("keep 7 rows"));
    assert_eq!(rubric["changes"][0]["action"], "added");
});

isolated_test!(the_last_attempt_ends_with_a_question_to_the_user, async {
    limits(json!({"attempts":2}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut after = task("edit");
    after["after"] = json!(["#0"]);
    let mut last = task("edit");
    last["after"] = json!(["#0"]);
    queue(
        &app,
        "r",
        vec![graded(task("edit"), &["C1", "C2"]), after, last],
    )
    .await;
    until(&app, "r", "t1", "state", "done").await;
    fail(&app, "t1", "C2", "one").await;
    send(&app, "w1", "Fix it.").await;
    until(&app, "r", "t1", "state", "done").await;
    grade(&app, "t1", &[("C1", "pass", "seen")]).await;
    let reply = fail(&app, "t1", "C2", "two").await;
    let ends = [
        "C2 failed",
        "used its 2 attempts",
        "Tell the user",
        "ask how to go on",
    ];
    has(reply["next"].as_str().unwrap(), &ends, &["worker_send"]);
    assert_eq!(
        row(&app, "r", "t1").await["reason"],
        "Not accepted, attempts used up"
    );
    for (name, args) in [
        ("worker_send", json!({"worker":"w1","message":"Once more."})),
        ("task_retry", json!({"task":"t1"})),
    ] {
        has(&refused(&app, name, args).await, &ends, &[]);
    }
    assert_eq!(row(&app, "r", "t2").await["reason"], "After t1 is accepted");

    // The user may settle for less, and that stays to be seen.
    let drop = json!({"task":"t1","id":"C2","drop":true,"reason":"The user does without it."});
    let reply = lead(&app, "r", "task_amend", drop).await.unwrap();
    assert_eq!(reply["accepted"], true);
    until(&app, "r", "t2", "state", "done").await;
    let changes = seen(&app, "t1").await["changes"].clone();
    assert_eq!(changes[0]["reason"], "The user does without it.");
    assert_eq!(
        (&changes[0]["action"], &changes[0]["by"]),
        (&json!("dropped"), &json!("lead"))
    );
    let old = json!({"area":"correctness","pass":"C2 holds.","check":"Look at C2.","result":"fail","evidence":"first look",
        "basis":{"kind":"practice","text":"Existing tests keep their expectations"}});
    assert_eq!(changes[0]["old"], old);

    // Work that nobody will accept can be given up.
    let mut waits = task("edit");
    waits["after"] = json!(["t2"]);
    queue(&app, "r", vec![waits]).await;
    let reply = lead(&app, "r", "task_cancel", json!({"task":"t2"}))
        .await
        .unwrap();
    assert_eq!(reply["cancelled"], json!(["t2"]));
    assert_eq!(row(&app, "r", "t4").await["reason"], "Dependency cancelled");
});

isolated_test!(accepted_work_that_proves_wrong_goes_back, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut built = read_only("hold-for-go built on it");
    built["after"] = json!(["#0"]);
    let mut later = read_only("hold-for-go later");
    later["after"] = json!(["#0"]);
    let base = graded(read_only("hold-for-go base"), &["C1", "C2"]);
    queue(&app, "r", vec![base, built, later]).await;
    go("w1");
    until(&app, "r", "t1", "state", "done").await;
    grade(
        &app,
        "t1",
        &[("C1", "pass", "seen"), ("C2", "pass", "seen")],
    )
    .await;
    until(&app, "r", "t2", "state", "in_progress").await;
    let free = "Waiting for a free agent";
    assert_eq!(row(&app, "r", "t3").await["reason"], free);

    // One look raises a doubt. The second takes acceptance back.
    let reply = grade(&app, "t1", &[("C2", "fail", "a leak")]).await;
    assert_eq!(
        (&reply["accepted"], &reply["passed"]),
        (&json!(true), &json!("1 of 2"))
    );
    has(
        reply["next"].as_str().unwrap(),
        &["stays accepted until C2"],
        &[],
    );
    assert_eq!(row(&app, "r", "t3").await["reason"], free);
    let before = inbox(&app, "r").await.len();
    let reply = grade(&app, "t1", &[("C2", "fail", "a leak again")]).await;
    assert_eq!(reply["accepted"], false);
    let warning = "t1 is no longer accepted. Already built on it: t2.";
    has(reply["next"].as_str().unwrap(), &[warning], &[]);
    assert_eq!(inbox(&app, "r").await.len(), before);
    assert_eq!(row(&app, "r", "t2").await["state"], "in_progress");
    go("w2");
    until(&app, "r", "t2", "state", "done").await;
    let waits = row(&app, "r", "t3").await;
    assert_eq!(waits["reason"], "After t1 is accepted");

    // It goes back like any other fail, and counts.
    send(&app, "w1", "Fix the leak.").await;
    let told = turn("w1.prompts", 2).await;
    has(&told, &["Fix the leak.", FIX], &["a leak again"]);
    let again = until(&app, "r", "t1", "state", "done").await;
    assert_eq!(again["attempt"], 2);
    let returns = seen(&app, "t1").await["returns"].clone();
    assert_eq!(returns.as_array().unwrap().len(), 1);
});

isolated_test!(only_the_whole_result_of_a_parent_is_graded, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![read_only("hold-for-go parent")]).await;
    let child = json!({"tasks":[read_only("hold-for-go child")]});
    worker(&app, "r", "w1", "task_queue", child).await.unwrap();
    go("w1");
    until(&app, "r", "t1", "status", "waiting").await;
    go("w2");
    // Nobody has to look at the child before its parent goes on.
    let parent = until(&app, "r", "t1", "state", "done").await;
    assert_eq!(parent["passed"], "0 of 1");
    let child = row(&app, "r", "t2").await;
    assert_eq!(
        (&child["state"], &child["reason"]),
        (&json!("done"), &Value::Null)
    );
    assert!(child.get("passed").is_none(), "{child}");
    assert!(seen(&app, "t2").await.is_null());
    let pass = json!({"task":"t2","grades":[{"id":"C1","result":"pass","evidence":"seen"}]});
    let amend = json!({"task":"t2","id":"C1","drop":true,"reason":"x"});
    for (name, args) in [("task_grade", pass), ("task_amend", amend)] {
        let why = refused(&app, name, args).await;
        has(&why, &["w1 queued t2", "Grade the whole result of w1"], &[]);
    }
    accept(&app, "r", "t1").await;
});

isolated_test!(work_of_whoever_queued_it_shows_no_score, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mut after = task("edit");
    after["after"] = json!(["#1"]);
    let tasks = vec![
        task("reject"),
        graded(task("mine"), &["C1"]),
        after,
        task("hold-for-go x"),
    ];
    queue(&app, "r", tasks).await;
    lead(&app, "r", "task_claim", json!({"task":"t2"}))
        .await
        .unwrap();
    until(&app, "r", "t4", "state", "in_progress").await;
    lead(
        &app,
        "r",
        "task_done",
        json!({"task":"t2","summary":"did it"}),
    )
    .await
    .unwrap();
    assert_eq!(
        seen(&app, "t2").await,
        json!({"state":"not_graded","by":"lead"})
    );
    let mine = row(&app, "r", "t2").await;
    assert_eq!(mine["reason"], "Not graded, done by the Orchestrator");
    assert!(mine["passed"].is_null(), "{mine}");
    until(&app, "r", "t3", "reason", "Waiting for a free agent").await;

    // Taking work over after an agent had it would be a way around its criteria.
    lead(&app, "r", "task_retry", json!({"task":"t1"}))
        .await
        .unwrap();
    let why = refused(&app, "task_claim", json!({"task":"t1"})).await;
    has(&why, &["already worked on t1", "has to be graded"], &[]);
});

isolated_test!(work_that_goes_back_to_an_agent_is_graded_again, async {
    limits(json!({"running":1}));
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    let mine = graded(task("edit"), &["C1", "C2"]);
    queue(&app, "r", vec![task("hold-for-go"), mine]).await;
    let mine = json!({"task":"t2"});
    let failed = json!({"task":"t2","summary":"no","outcome":"failed"});
    // No agent has touched it, so the Orchestrator may take it over twice.
    for _ in 0..2 {
        lead(&app, "r", "task_claim", mine.clone()).await.unwrap();
        assert!(row(&app, "r", "t2").await["passed"].is_null());
        lead(&app, "r", "task_done", failed.clone()).await.unwrap();
        lead(&app, "r", "task_retry", mine.clone()).await.unwrap();
    }
    go("w1");
    let done = until(&app, "r", "t2", "state", "done").await;
    assert_eq!(
        (&done["accepted"], &done["passed"]),
        (&json!(false), &json!("0 of 2"))
    );
    accept(&app, "r", "t2").await;
});

isolated_test!(a_broadcast_and_a_peer_leave_graded_work_alone, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(
        &app,
        "r",
        vec![
            task("edit"),
            task("edit"),
            task("edit"),
            task("hold-for-go peer"),
        ],
    )
    .await;
    for id in ["t1", "t2", "t3"] {
        until(&app, "r", id, "state", "done").await;
    }
    accept(&app, "r", "t1").await;
    fail(&app, "t2", "C1", "broken").await;
    let note = json!({"to":"w2","kind":"question","text":"Why?"});
    let why = worker(&app, "r", "w4", "tell_worker", note).await;
    let why = why.unwrap_err().to_string();
    assert_eq!(why, "w2 has finished. Ask the Orchestrator instead.");
    let sent = send(&app, "*", "News for all.").await;
    let error = |n: usize| sent["workers"][n]["error"].as_str().unwrap_or_default();
    has(error(0), &["accepted"], &[]);
    has(error(1), &["Its work failed"], &[]);
    assert_eq!((error(2), error(3)), ("", ""), "{sent}");
    has(
        &turn("w3.prompts", 2).await,
        &["News for all."],
        &["broken"],
    );
    let first = row(&app, "r", "t1").await;
    assert_eq!(
        (&first["accepted"], &first["state"]),
        (&json!(true), &json!("done"))
    );
    assert_eq!(seen(&app, "t2").await["state"], "failed");
});

isolated_test!(grades_and_the_wait_for_them_survive_a_restart, async {
    let app = open("rubrics.db").await;
    let connection = connect(&app, "r");
    let mut after = task("edit");
    after["after"] = json!(["#0"]);
    queue(&app, "r", vec![graded(task("edit"), &["C1", "C2"]), after]).await;
    until(&app, "r", "t1", "state", "done").await;
    let grades = [("C1", "pass", "seen"), ("C2", "fail", "first look")];
    grade(&app, "t1", &grades).await;
    let before = seen(&app, "t1").await;
    app.shutdown_workers().await;
    drop(connection);
    app.store.close().await.unwrap();

    let app = open("rubrics.db").await;
    let _lead = connect(&app, "r");
    assert_eq!(seen(&app, "t1").await, before);
    assert_eq!(row(&app, "r", "t2").await["reason"], "After t1 is accepted");
    grade(&app, "t1", &[("C2", "pass", "wrong the first time")]).await;
    until(&app, "r", "t2", "state", "done").await;
});

isolated_test!(each_agent_leaves_one_row_with_how_its_work_went, async {
    limits(json!({"attempts":3}));
    let app = open("attempts.db").await;
    let connection = connect(&app, "r");
    app.watch_lead("r", ".", false).await;
    let guides = async |app: &App| {
        let routing = lead(app, "r", "routing_guide", json!({})).await.unwrap();
        let rubric = lead(app, "r", "rubric_guide", json!({})).await.unwrap();
        [routing, rubric].map(|guide| guide.as_str().unwrap().to_owned())
    };
    for guide in guides(&app).await {
        has(&guide, &[], &["this project"]);
    }

    let one = |prompt: &str| graded(task(prompt), &["C1"]);
    queue(
        &app,
        "r",
        vec![one("edit"), one("reject"), one("linger"), one("linger")],
    )
    .await;
    // The first agent gets its work back once and loses it the second time.
    for n in 1..3 {
        until(&app, "r", "t1", "state", "done").await;
        fail(&app, "t1", "C1", "second look").await;
        if n == 1 {
            send(&app, "w1", "Fix it.").await;
        }
    }
    lead(&app, "r", "task_retry", json!({"task":"t1"}))
        .await
        .unwrap();
    until(&app, "r", "t1", "state", "done").await;
    accept(&app, "r", "t1").await;
    until(&app, "r", "t2", "state", "failed").await;
    lead(&app, "r", "task_cancel", json!({"task":"t3"}))
        .await
        .unwrap();

    // A restart interrupts the last one.
    app.shutdown_workers().await;
    drop(connection);
    app.store.close().await.unwrap();
    let app = open("attempts.db").await;
    let _lead = connect(&app, "r");
    app.watch_lead("r", ".", false).await;
    let db = rusqlite::Connection::open("attempts.db").unwrap();
    let rows = |sql: &str| -> Vec<String> {
        let mut rows = db.prepare(sql).unwrap();
        let rows = rows.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<rusqlite::Result<_>>().unwrap()
    };
    let how = "SELECT concat_ws(' ', task_id, attempt, result, follow_ups, failed_areas) FROM task_attempts
        WHERE prompt_version = '".to_owned() + env!("HELDOUT_PROMPT_VERSION") + "' AND role = 'implementer'
        AND model = 'claude-sonnet-5-5' AND effort = 'medium' AND finished_ms >= started_ms
        ORDER BY task_id, attempt";
    let went = [
        r#"t1 1 returned 1 ["correctness"]"#,
        "t1 2 accepted 0 []",
        "t2 1 failed 0 []",
        "t3 1 cancelled 0 []",
        "t4 1 cancelled 0 []",
    ];
    assert_eq!(rows(&how), went);
    let [routing, rubric] = guides(&app).await;
    let line =
        "\nIn this project\nclaude-sonnet-5-5 implement: 1 of 2 accepted at once, 1 follow-up\n";
    has(&routing, &[line], &[]);
    has(
        &rubric,
        &["- implement: 1 of 2 went back: correctness\n"],
        &[],
    );

    // Turned off, Heldout forgets them and writes no more.
    let config = || fs::read_to_string(crate::config_dir().join("config.json")).unwrap();
    for (on, tasks) in [(false, vec![]), (true, vec!["t6"])] {
        let answer = app.keep_results(json!({ "on": on })).await.unwrap();
        assert_eq!(answer, json!({ "on": on }));
        has(&config(), &["attempts", &format!("\"results\": {on}")], &[]);
        queue(&app, "r", vec![one("edit")]).await;
        assert_eq!(rows("SELECT task_id FROM task_attempts"), tasks);
    }
});

isolated_test!(a_wrong_criterion_is_corrected_and_blames_nobody, async {
    let app = open(":memory:").await;
    let _lead = connect(&app, "r");
    queue(&app, "r", vec![graded(task("edit"), &["C1", "C2"])]).await;
    until(&app, "r", "t1", "state", "done").await;
    grade(&app, "t1", &[("C1", "pass", "seen")]).await;
    fail(&app, "t1", "C2", "not there").await;
    let guide = async |agent: Option<&str>| {
        let guide = invoke(&app, Some("r"), agent, "routing_guide", &json!({})).await;
        let guide = guide.unwrap().as_str().unwrap().to_owned();
        let mut lines = guide.lines();
        let line = lines.find(|l| l.starts_with("claude-sonnet-5-5"));
        line.unwrap().to_owned()
    };
    let parts = ["implement accepted at once 0 of 1", "(correctness)"];
    has(&guide(None).await, &parts, &["not there", "C2"]);
    send(&app, "w1", "Go on.").await;
    turn("w1.prompts", 2).await;
    until(&app, "r", "t1", "state", "done").await;
    grade(&app, "t1", &[("C1", "pass", "seen")]).await;

    // The agent said that a.txt has it, which is true.
    let no_reason = json!({"task":"t1","id":"C2","drop":true});
    let why = refused(&app, "task_amend", no_reason).await;
    has(&why, &["Give the reason"], &[]);
    let change =
        json!({"task":"t1","id":"C2","pass":"a.txt has it.","reason":"I read the wrong file."});
    lead(&app, "r", "task_amend", change.clone()).await.unwrap();
    let rubric = seen(&app, "t1").await;
    assert_eq!(rubric["criteria"][1]["pass"], "a.txt has it.");
    assert_eq!(rubric["criteria"][1]["basis"]["kind"], "practice");
    assert!(rubric["criteria"][1]["result"].is_null(), "{rubric}");
    assert_eq!(rubric["changes"][0]["old"]["pass"], "C2 holds.");
    let reply = grade(&app, "t1", &[("C2", "pass", "a.txt:3")]).await;
    assert_eq!(reply["accepted"], true);
    let why = refused(&app, "task_amend", change).await;
    has(&why, &["t1 is accepted"], &[]);
    let once = ["implement accepted at once 1 of 1"];
    has(&guide(None).await, &once, &["last sent back"]);
});

/// Asks the daemon as an agent does and returns every word of its answer.
async fn hears(app: &App, agent: &str, method: &str, params: Value) -> String {
    let mut headers = HeaderMap::new();
    headers.insert("x-heldout-run", "r".parse().unwrap());
    headers.insert("x-heldout-agent", agent.parse().unwrap());
    let asked = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params});
    let reply = tokio::spawn(dispatch(app.clone(), headers, asked));
    let body = reply.await.unwrap().into_body();
    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    String::from_utf8(body.to_vec()).unwrap()
}

// Everything an agent can read, from its first prompt to its last tool, holds no word of its rubric and
// no word about grading.
isolated_test!(no_agent_ever_hears_that_its_work_is_graded, async {
    let secret = |id: &str| {
        json!({"id":id,"area":"tests","pass":format!("{PRIVATE} holds."),"check":format!("{PRIVATE} check"),
        "basis":{"kind":"practice","text":"T8"}})
    };
    let app = open("life.db").await;
    let connection = connect(&app, "r");
    let mut heard = Vec::new();
    // What any agent may try at any time, with every tool that is not for it.
    let tries = async |app: &App, agent: &str, heard: &mut Vec<String>| {
        for method in ["initialize", "tools/list"] {
            heard.push(hears(app, agent, method, json!({})).await);
        }
        let grades = json!([{"id":"C1","result":"pass","evidence":"x"}]);
        let mut same = Vec::new();
        for (name, args) in [
            ("task_list", json!({})),
            ("routing_guide", json!({})),
            ("roles_list", json!({})),
            ("worker_status", json!({"worker":"w2"})),
            ("task_retry", json!({"task":"t1"})),
            ("task_retry", json!({"task":"t3"})),
            ("task_retry", json!({"task":"t1","fresh":true})),
            ("task_claim", json!({"task":"t1"})),
            ("task_cancel", json!({"task":"t1"})),
            ("task_done", json!({"summary":"x","grades":grades})),
            (
                "task_queue",
                json!({"tasks":[graded(read_only("child"), &["C1"])]}),
            ),
            ("tell_worker", json!({"to":"w1","kind":"note","text":"Hi."})),
            ("task_grade", json!({"task":"t1","grades":grades})),
            ("task_amend", json!({"task":"t1"})),
            ("rubric_guide", json!({})),
            ("no_such_tool", json!({})),
        ] {
            let text = hears(
                app,
                agent,
                "tools/call",
                json!({"name":name,"arguments":args}),
            )
            .await;
            if ["task_grade", "task_amend", "rubric_guide", "no_such_tool"].contains(&name) {
                same.push(text.replace(name, "it"));
            } else {
                heard.push(text);
            }
        }
        // A tool for grading answers like one that does not exist.
        assert!(same.iter().all(|text| *text == same[3]), "{same:?}");
        let rows = app.store.tasks(Some("r".into())).await.unwrap();
        heard.extend(rows.iter().map(|task| task.plain().to_string()));
    };

    // The first turn, with a child and messages in it.
    let mut first = task("interactive list");
    first["criteria"] = json!([secret("C1"), secret("C2")]);
    queue(&app, "r", vec![first, task("hold-for-go peer")]).await;
    turn("w1.prompts", 1).await;
    tries(&app, "w1", &mut heard).await;
    let child = json!({"name":"task_queue","arguments":{"tasks":[read_only("hold-for-go child")]}});
    heard.push(hears(&app, "w1", "tools/call", child).await);
    for text in ["The list is long.", "Take your time."] {
        send(&app, "w1", text).await;
    }
    until(&app, "r", "t1", "status", "waiting").await;
    go("w3");
    until(&app, "r", "t1", "state", "done").await;
    has(&turn("w1.prompts", 2).await, &["hold-for-go child"], &[]);

    // It has to change, and then a restart cuts it off.
    fail(&app, "t1", "C2", PRIVATE).await;
    tries(&app, "w2", &mut heard).await;
    fs::write("w1.wait", "").unwrap();
    send(&app, "w1", "One thing is left.").await;
    has(&turn("w1.prompts", 3).await, &[FIX], &[]);
    session(&app, "r", "w1").await;
    tries(&app, "w1", &mut heard).await;
    app.shutdown_workers().await;
    drop(connection);
    app.store.close().await.unwrap();
    fs::remove_file("w1.wait").unwrap();
    let app = open("life.db").await;
    let _lead = connect(&app, "r");
    send(&app, "w1", "Go on.").await;
    until(&app, "r", "t1", "state", "done").await;

    // Another agent takes over, and a message starts it again after its work was accepted.
    fail(&app, "t1", "C1", PRIVATE).await;
    let retry = json!({"task":"t1","prompt":"hold-for-go list"});
    let next = lead(&app, "r", "task_retry", retry).await.unwrap();
    let new = next["claimed_by"].as_str().unwrap().to_owned();
    let told = turn(&format!("{new}.prompts"), 1).await;
    has(&told, &["Earlier work on this task exists.", FIX], &[]);
    tries(&app, &new, &mut heard).await;
    go(&new);
    until(&app, "r", "t1", "state", "done").await;
    accept(&app, "r", "t1").await;
    send(&app, &new, "Thank you. Now a summary.").await;
    until(&app, "r", "t1", "state", "done").await;

    for file in fs::read_dir(".").unwrap().flatten() {
        let name = file.file_name().into_string().unwrap();
        if [".prompts", ".args", ".input", ".resumed"]
            .iter()
            .any(|end| name.ends_with(end))
        {
            heard.push(fs::read_to_string(file.path()).unwrap());
        }
    }
    let all = heard.join("\n");
    for part in [
        "The list is long.",
        "Go on.",
        "Thank you.",
        "Supply only",
        "w1 has finished",
        "claude-sonnet-5-5",
    ] {
        assert!(all.contains(part), "the test never heard {part:?}");
    }
    let words = regex::Regex::new(
        r"(?i)\b(rubric\w*|criteri\w*|grad(e|es|ed|er|ing)|score|scores|scoring|not accepted|is accepted|accepted|attempts?|objections?|returned|C[12])\b",
    )
    .unwrap();
    for text in &heard {
        assert!(!text.contains(PRIVATE), "an agent read its rubric");
        if let Some(word) = words.find(text) {
            let before: String = text[..word.start()].chars().rev().take(120).collect();
            let before: String = before.chars().rev().collect();
            panic!("an agent read {:?}: {before}", word.as_str());
        }
    }
    app.shutdown_workers().await;
});

isolated_test!(what_a_rubric_says_stays_on_this_machine, async {
    let app = open("private.db").await;
    let _lead = connect(&app, "r");
    let mut every = Viewer::open(&app, None).await;
    let mut own = Viewer::open(&app, Some("r")).await;
    let secret = |id: &str| {
        json!({"id":id,"area":"tests","pass":format!("{PRIVATE} pass {id}"),"check":format!("{PRIVATE} check"),
        "basis":{"kind":"task","text":"edit"}})
    };
    let mut first = task("edit");
    first["criteria"] = json!([secret("C1"), secret("C2")]);
    queue(&app, "r", vec![first]).await;
    until(&app, "r", "t1", "state", "done").await;
    let text = format!("{PRIVATE} evidence");
    fail(&app, "t1", "C1", &text).await;
    let change = json!({"task":"t1","id":"C2","check":format!("{PRIVATE} new"),"reason":format!("{PRIVATE} why")});
    lead(&app, "r", "task_amend", change).await.unwrap();
    send(&app, "w1", "Fix it.").await;
    turn("w1.prompts", 2).await;
    until(&app, "r", "t1", "state", "done").await;
    fail(&app, "t1", "C1", &text).await;
    lead(&app, "r", "task_retry", json!({"task":"t1"}))
        .await
        .unwrap();
    until(&app, "r", "t1", "state", "done").await;
    grade(&app, "t1", &[("C1", "pass", &text), ("C2", "pass", &text)]).await;

    // The viewer of the run gets all of it, live and later. The one of every run gets no rubric.
    let accepted =
        |row: &Value| row["task"]["finished_ms"].is_i64() && row["task"]["reason"].is_null();
    let rows = own.until(accepted).await;
    let rubric = &rows.last().unwrap()["task"]["rubric"];
    assert_eq!(rubric["state"], "accepted");
    assert!(rubric.to_string().contains(PRIVATE));
    let mut rows = every.until(accepted).await;
    rows.extend(Viewer::open(&app, None).await.until(accepted).await);
    rows.retain(|row| row.get("task").is_some());
    assert!(rows.len() > 5, "{rows:?}");
    for row in &rows {
        assert!(!row.to_string().contains(PRIVATE), "{row}");
    }

    // What failures and the models learn from is one word, the area.
    let failures = app.store.failures(now_ms()).await.unwrap();
    assert_eq!(failures.last().unwrap()["cause"], "tests");
    assert!(
        !json!(failures).to_string().contains(PRIVATE),
        "{failures:?}"
    );
    let guide = lead(&app, "r", "routing_guide", json!({})).await.unwrap();
    has(guide.as_str().unwrap(), &["(tests)"], &[PRIVATE]);
    app.shutdown_workers().await;
    app.store.close().await.unwrap();

    // Only two tables hold it: the tasks and the messages, which never sync.
    let db = rusqlite::Connection::open("private.db").unwrap();
    let mut names = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .unwrap();
    let names: Vec<String> = names
        .query_map([], |r| r.get(0))
        .unwrap()
        .flatten()
        .collect();
    let mut holding = Vec::new();
    for name in names
        .iter()
        .filter(|n| !n.contains("fts") && !n.starts_with("sqlite_"))
    {
        let mut all = db.prepare(&format!("SELECT * FROM {name}")).unwrap();
        let width = all.column_count();
        let mut rows = all.query([]).unwrap();
        let mut found = false;
        while let Some(row) = rows.next().unwrap() {
            for column in 0..width {
                let bytes = match row.get_ref(column).unwrap() {
                    rusqlite::types::ValueRef::Text(b) | rusqlite::types::ValueRef::Blob(b) => b,
                    _ => continue,
                };
                found |= String::from_utf8_lossy(bytes).contains(PRIVATE);
            }
        }
        if found {
            holding.push(name.as_str());
        }
    }
    holding.sort_unstable();
    assert_eq!(holding, ["events", "tasks"]);
});
