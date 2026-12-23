//! Real worker processes driven through the daemon's own tool route, with every line the ledger
//! accepted. The client is a script and the run gets a clean subprocess, so PATH can never resolve
//! a real client.
use super::*;
use std::{env, fs, os::unix::fs::PermissionsExt, path::Path};

/// Lines the ledger stored, in order. Only the subprocess below adds any.
pub(super) static SAVED: Mutex<Vec<Value>> = Mutex::new(Vec::new());

/// In every title, prompt, explanation and error here, and never allowed in the ledger.
const CANARY: &str = "canary-51ce0b";

/// Stands in for Antigravity. It takes its task from stdin and writes down what it was given. Only
/// the text before the worker note picks what it does, so editing the note can never trigger a case.
const STUB: &str = r#"#!/bin/sh
case "$*" in
  "login --status") exit ;;
  "usage --json") echo '{"command":{"data":{"groups":[]}}}'; exit ;;
esac
/bin/rm -f closed
IFS= read -r record || exit 2
printf '%s\n' "$@" > args
printf '%s\n' "$record" > input
task=${record%%"Do your task yourself"*}
# A lingering client never names a session, so a daemon stop always ends it for good.
case "$task" in *linger*) exec /bin/sleep 30 ;; esac
echo '{"event":"init","conversation_id":"c1"}'
case "$task" in
  *reject*) echo '{"event":"result","result":{"status":"ERROR","error":"canary-51ce0b"}}'; exit 1 ;;
  *overstay*) echo '{"event":"result","result":{"status":"SUCCESS","response":"done"}}'; exec /bin/sleep 30 ;;
esac
# Input that closes before the answer can cost a real client its turn, so it costs this one too.
exec 3<&0
{ /bin/cat <&3 > /dev/null; echo > closed; } &
/bin/sleep 0.2
[ -e closed ] && exit 1
echo '{"event":"result","result":{"status":"SUCCESS","response":"done"}}'
wait
"#;

#[test]
fn isolated_attempts() {
    let home = tempfile::tempdir().unwrap();
    let client = home.path().join("agy");
    fs::write(&client, STUB).unwrap();
    fs::set_permissions(&client, fs::Permissions::from_mode(0o700)).unwrap();
    let output = std::process::Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "workers::lifecycle::attempts",
            "--ignored",
            "--nocapture",
        ])
        .current_dir(home.path())
        .env_clear()
        .env("PATH", home.path())
        .env("HOME", home.path())
        .env("FERN_HOME", home.path())
        // The subprocess makes temporary directories where this process does.
        .env("TMPDIR", env::temp_dir())
        .output()
        .unwrap();
    let printed = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success(), "{printed}");
    assert!(printed.contains("1 passed"), "{printed}");
    // The ledger took every line it was sent.
    assert!(!printed.contains("could not save"), "{printed}");
}

struct Lead<'a>(&'a str, &'a str);

async fn tool(base: &Lead<'_>, name: &str, args: Value) -> Value {
    let request = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args}});
    let response = crate::client()
        .post(format!("{}/mcp", base.0))
        .header("x-fern-token", base.1)
        .header("x-fern-run", "r1")
        .json(&request);
    let reply: Value = response.send().await.unwrap().json().await.unwrap();
    assert_ne!(reply["result"]["isError"], true, "{reply}");
    serde_json::from_str(text(&reply["result"]["content"][0]["text"])).unwrap()
}
async fn start(base: &Lead<'_>, title: &str, task: &str, full: bool) -> Value {
    let args = json!({"kind":"implement","workspace":"shared","title":format!("{CANARY} {title}"),"prompt":format!("{CANARY} {task}"),
        "model":"gemini-4-neon","full_access":full,
        "criteria":[{"id":"C1","area":"tests","pass":format!("{CANARY} holds."),"check":CANARY,
            "basis":{"kind":"task","text":CANARY}}]});
    tool(base, "task_queue", json!({"tasks":[args]})).await["tasks"][0]["worker"].clone()
}
/// The status and reply of a worker once its attempt is over.
async fn settled(base: &Lead<'_>, worker: &Value) -> (String, Value) {
    loop {
        let status = tool(base, "worker_status", json!({"worker":worker})).await;
        if status["status"] != "working" {
            return (text(&status["status"]).into(), status["reply"].clone());
        }
        sleep(Duration::from_millis(10)).await;
    }
}
/// What the client last wrote down, in the directory it shares with this process.
/// Polls with a bound, so a hang says what it waited for.
async fn until(what: &str, mut ready: impl FnMut() -> bool) {
    let bound = async {
        while !ready() {
            sleep(Duration::from_millis(10)).await;
        }
    };
    if timeout(Duration::from_secs(15), bound).await.is_err() {
        panic!("waited 15 s for {what}: {:?}", SAVED.lock().unwrap());
    }
}

fn given(file: &str) -> String {
    fs::read_to_string(file).unwrap()
}

#[tokio::test]
#[ignore = "isolated_attempts starts it"]
async fn attempts() {
    assert_eq!(env::var_os("PATH"), env::var_os("FERN_HOME"));
    timeout(Duration::from_secs(30), async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Daemon::new(
            crate::store::Store::open(":memory:".as_ref())
                .await
                .unwrap(),
            HashMap::new(),
            None,
        );
        let connection = app
            .connect_lead("r1", false, std::process::id() as i32)
            .unwrap();
        let routes = crate::daemon::routes(app.clone());
        let lead = Lead(&base, &connection.secret);
        tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        let finished = ("idle".to_owned(), json!("done"));

        // Start and resume both use the terminal sandbox and take the task over
        // stdin, which closes only once the answer is in.
        let edit = start(&lead, "edit", "edit", false).await;
        assert_eq!(settled(&lead, &edit).await, finished);
        assert!(given("args").contains("--effort\nmedium\n"));
        assert!(given("args").contains("--sandbox\n"));
        assert!(!given("args").contains("--dangerously"));
        assert!(!given("args").contains(CANARY));
        assert!(!given("input").contains("canary-51ce0b holds."));
        assert!(Path::new("closed").exists());
        let follow_up = json!({"worker":edit,"message":format!("{CANARY} again")});
        tool(&lead, "worker_send", follow_up).await;
        assert_eq!(settled(&lead, &edit).await, finished);
        assert!(given("args").contains("--conversation\nc1\n"));
        assert!(given("args").contains("--sandbox\n"));
        assert!(!given("args").contains("--dangerously"));
        assert!(!given("args").contains(CANARY));
        let report =
            json!({"worker":edit,"kind":"incomplete","blame":"worker","explanation":CANARY});
        tool(&lead, "report_failure", report).await;
        // A report holds the task but neither its criteria nor the answer to a follow-up.
        let report = app.workers.with("r1", "w1", |w| w.report(true)).unwrap();
        assert!(report["prompt"].to_string().contains(CANARY));
        assert!(report["reply"].is_null(), "{report}");
        assert!(
            !report.to_string().contains("canary-51ce0b holds."),
            "{report}"
        );

        // Full access lifts the policy. This one answers but never leaves, so Fern ends it and
        // keeps the answer.
        let full = start(&lead, "full", "overstay", true).await;
        assert_eq!(settled(&lead, &full).await, finished);
        assert!(given("args").contains("--dangerously-skip-permissions\n"));

        // A failure, the retry the driver stops, and a worker still running when the user stops Fern.
        let failing = start(&lead, "fix", "reject", false).await;
        assert_eq!(
            settled(&lead, &failing).await,
            ("failed".into(), Value::Null)
        );
        let again = json!({"task":"t3","prompt":format!("{CANARY} linger"),"effort":"high"});
        let retry = tool(&lead, "task_retry", again).await["claimed_by"].clone();
        let status = tool(&lead, "worker_status", json!({"worker":retry})).await;
        assert_eq!(status["effort"], "high");
        assert_eq!(status["effort_source"], "explicit");
        until("the retry to reach the harness at high effort", || {
            fs::read_to_string("args").is_ok_and(|args| args.contains("--effort\nhigh\n"))
        })
        .await;
        tool(&lead, "worker_stop", json!({"worker":retry})).await;
        start(&lead, "wait", "linger", false).await;
        let stop = crate::client()
            .post(format!("{base}/stop"))
            .header("x-fern-stop", "1");
        assert_eq!(stop.send().await.unwrap().status(), 204);
        until("the ledger line for the user's stop", || {
            SAVED.lock().unwrap().last().unwrap()["source"] == "user"
        })
        .await;
    })
    .await
    .unwrap();

    let saved = SAVED.lock().unwrap().clone();
    let story: Vec<_> = saved
        .iter()
        .map(|line| ["agent_id", "source", "kind", "status"].map(|field| text(&line[field])))
        .collect();
    assert_eq!(
        story,
        [
            ["w1", "orchestrator", "worker.started", "running"],
            ["w1", "orchestrator", "worker.access", "restricted"],
            ["w1", "worker", "worker.completed", "succeeded"],
            ["w1", "orchestrator", "worker.followed_up", "running"],
            ["w1", "orchestrator", "worker.access", "restricted"],
            ["w1", "worker", "worker.completed", "succeeded"],
            ["w1", "orchestrator", "worker.failure_reported", "failed"],
            ["w2", "orchestrator", "worker.started", "running"],
            ["w2", "orchestrator", "worker.access", "full"],
            ["w2", "worker", "worker.completed", "succeeded"],
            ["w3", "orchestrator", "worker.started", "running"],
            ["w3", "orchestrator", "worker.access", "restricted"],
            ["w3", "worker", "worker.failed", "failed"],
            ["w4", "orchestrator", "worker.retried", "running"],
            ["w4", "orchestrator", "worker.access", "restricted"],
            ["w4", "orchestrator", "worker.cancelled", "cancelled"],
            ["w5", "orchestrator", "worker.started", "running"],
            ["w5", "orchestrator", "worker.access", "restricted"],
            ["w5", "user", "worker.cancelled", "cancelled"],
        ]
    );

    // An attempt's first line carries its id, and every later line of the attempt points back to it.
    let (opened, later): (Vec<_>, Vec<_>) =
        saved.iter().partition(|line| line["status"] == "running");
    assert!(
        opened
            .iter()
            .all(|line| line["event_id"] == line["attempt_id"])
    );
    assert!(
        later
            .iter()
            .all(|line| line["parent_id"] == line["attempt_id"])
    );
    let attempts: HashSet<_> = saved.iter().map(|line| text(&line["attempt_id"])).collect();
    assert_eq!((attempts.len(), opened.len()), (6, 6));
    // The follow-up comes after the first attempt and the retry after the one that failed.
    let earlier: Vec<_> = opened
        .iter()
        .map(|line| {
            opened
                .iter()
                .position(|other| line["parent_id"] == other["event_id"])
        })
        .collect();
    assert_eq!(earlier, [None, Some(0), None, None, Some(3), None]);
    assert!(!json!(saved).to_string().contains(CANARY));
}
