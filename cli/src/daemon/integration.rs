//! Daemon tests in a private folder with a clean environment, so PATH can never resolve a real harness.
use super::*;
use crate::client;
use std::{env, ffi::OsString, fs, os::unix::fs::PermissionsExt};

/// A stand-in for the claude executable. Only the text before the worker note picks what it does,
/// so editing the note can never trigger a case.
const STUB: &str = r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
echo '{"type":"system","subtype":"init","session_id":"test-session"}'
resumed=
for last; do [ "$last" = --resume ] && resumed=1; done
IFS= read -r record || exit 2
replay() { printf '{"isReplay":true,%s\n' "${1#?}"; }
replay "$record"
task=${record%%"Do your task yourself"*}
if [ "$resumed" ] && [ "$HELDOUT_AGENT" ]; then printf '%s\n' "$record" >> "$HELDOUT_AGENT.resumed"; fi
case "$resumed:$task" in
  1:*linger*) exec /bin/sleep 30 ;;
  1:*)
    while [ -f "$HELDOUT_AGENT.wait" ]; do /bin/sleep 0.02; done
    echo '{"type":"result","result":"corrected"}' ;;
  *interactive*)
    IFS= read -r first || exit 3
    IFS= read -r second || exit 4
    replay "$first"
    replay "$second"
    printf '%s\n' "$record" "$first" "$second" > "$HELDOUT_AGENT.input"
    echo '{"type":"result","result":"received"}'
    if IFS= read -r after; then exit 5; fi
    echo closed > "$HELDOUT_AGENT.closed" ;;
  *crossing*)
    IFS= read -r next || exit 3
    echo '{"type":"user","message":{"content":[{"type":"tool_result","content":"ignored"}]}}'
    echo '{"type":"user","message":{"role":"user","content":"Check the project"},"parent_tool_use_id":"toolu_subagent"}'
    echo '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Subagent prompt"}]}}'
    echo '{"type":"user","isReplay":true,"parent_tool_use_id":"toolu_subagent","message":{"content":"nested replay"}}'
    echo '{"type":"result","result":"first turn"}'
    while [ ! -f echo-now ]; do /bin/sleep 0.02; done
    replay "$next"
    echo '{"type":"system","subtype":"init","session_id":"test-session"}'
    echo '{"type":"result","result":"second turn"}'
    if IFS= read -r after; then exit 5; fi
    echo closed > "$HELDOUT_AGENT.closed"
    while [ ! -f exit-now ]; do /bin/sleep 0.02; done
    echo left > "$HELDOUT_AGENT.left"
    exit 7 ;;
  *background*)
    (while [ ! -f release ]; do /bin/sleep 0.02; done; echo finished > background.txt) &
    task_pid=$!
    echo '{"type":"result","result":"STARTED"}'
    if IFS= read -r after; then exit 5; fi
    echo closed > "$HELDOUT_AGENT.closed"
    wait "$task_pid"
    echo '{"type":"result","result":"FINISHED"}' ;;
  *undelivered*)
    IFS= read -r next || exit 3
    echo '{"type":"result","result":"permission denied","is_error":true}'
    exit 1 ;;
  *descendant*)
    /bin/sleep 60 &
    echo $! > "$HELDOUT_AGENT.child"
    "$FIXTURE_BIN" --exact daemon::integration::delivery::tool_in_a_private_group &
    wait ;;
  *orphan*) /bin/sleep 30 & echo '{"type":"result","result":"child exited"}' ;;
  *hold-for-go*)
    while [ ! -f "$HELDOUT_AGENT.go" ]; do /bin/sleep 0.02; done
    echo '{"type":"result","result":"went"}' ;;
  *linger*) exec /bin/sleep 30 ;;
  *reject*) echo '{"type":"result","result":"permission denied","is_error":true}'; exit 1 ;;
  *) echo '{"type":"result","result":"first"}' ;;
esac
"#;
/// What a worker says in the signals test. No output of the test process may ever contain it.
const CANARY: &str = "canary-9d41f7";

#[test]
fn the_stub_acts_on_the_prompt_and_the_resume_flag_and_never_on_the_note() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("claude");
    // Waiting becomes a printed line, so every case ends at once.
    fs::write(&script, STUB.replace("/bin/sleep", "/bin/echo slept")).unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    let run = |resumed: bool, prompt: &str| {
        let mut command = std::process::Command::new(&script);
        command.args(["-p", "--model", "m", "--effort", "low"]);
        // The checks may themselves run under a Heldout worker.
        command.env_remove("HELDOUT_AGENT");
        if resumed {
            command.args(["--resume", "test-session"]);
        }
        // The note trails the prompt, and here it holds every word the stub reacts to.
        let note = "\n\nDo your task yourself, even when it is a lot of work. linger orphan reject --resume";
        use std::io::Write;
        use std::process::Stdio;
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = crate::harness::claude_input(&format!("Preamble.\n\n{prompt}{note}"));
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap()
    };
    for (resumed, prompt, expected) in [
        (false, "edit", r#""result":"first""#),
        (false, "reject", "permission denied"),
        (false, "orphan", "child exited"),
        (false, "linger", "slept 30"),
        (true, "correction", r#""result":"corrected""#),
        (true, "linger again", "slept 30"),
    ] {
        let out = run(resumed, prompt);
        assert!(out.contains("test-session"), "{prompt}: {out}");
        assert!(out.contains(expected), "{prompt}: {out}");
    }
    assert!(!run(false, "edit").contains("slept"));
    assert!(!run(true, "correction").contains("slept"));
}
/// A private folder with the fixture clients of one test, and the whole environment it may see.
fn private_home(test: &str) -> (tempfile::TempDir, Vec<(&'static str, OsString)>) {
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("claude");
    fs::write(&bin, STUB).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    if test.ends_with("failed_workspace_start")
        || test.contains("::queue::")
        || test.ends_with("where_the_work_is")
        || test.contains("::a_fresh_retry_")
        || test.contains("during_the_checkout")
    {
        let git = env::split_paths(&env::var_os("PATH").unwrap())
            .map(|path| path.join("git"))
            .find(|path| path.is_file())
            .unwrap();
        std::os::unix::fs::symlink(git, home.path().join("git")).unwrap();
    }
    if test.contains("::choice::") || test.contains("_same_provider_") {
        choice::clients(home.path());
    } else if test.contains("::queued_")
        || test.ends_with("codex_reconnect")
        || test.ends_with("resume_disk_guard")
        || test.contains("restart_")
    {
        for name in ["agy", "codex"] {
            let exe = home.path().join(name);
            fs::write(&exe, delivery::QUEUED).unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    if test.contains("::replies::") {
        for (name, script) in [("claude", replies::CLAUDE), ("codex", replies::CODEX)] {
            let exe = home.path().join(name);
            fs::write(&exe, script).unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    let mut vars = ["PATH", "HOME", "HELDOUT_HOME"]
        .map(|name| (name, home.path().into()))
        .to_vec();
    // Temporary directories are made where this process makes them.
    vars.push(("TMPDIR", env::temp_dir().into()));
    vars.push(("FIXTURE_BIN", env::current_exe().unwrap().into()));
    vars.push(("HELDOUT_ISOLATED", "1".into()));
    if test.ends_with("low_disk") {
        vars.push(("HELDOUT_MIN_FREE_GB", "999999".into()));
    }
    (home, vars)
}
/// Runs one test in a second process, for a caller that checks what it prints.
fn isolated(test: &str) -> String {
    let (home, vars) = private_home(test);
    let output = std::process::Command::new(env::current_exe().unwrap())
        .args(["--exact", test, "--include-ignored", "--nocapture"])
        .current_dir(home.path())
        .env_clear()
        .envs(vars)
        .output()
        .unwrap();
    let printed = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success(), "{printed}");
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    printed
}
/// Moves this process into the private folder of its test.
fn isolate(test: &str) -> tempfile::TempDir {
    let alone = env::var("NEXTEST_EXECUTION_MODE").is_ok_and(|mode| mode == "process-per-test");
    assert!(
        alone,
        "Run cargo nextest. {test} needs a process of its own."
    );
    let (home, vars) = private_home(test);
    env::set_current_dir(home.path()).unwrap();
    // SAFETY: the main thread only waits for this test, which has started no thread yet.
    unsafe {
        env::vars_os().for_each(|(name, _)| env::remove_var(name));
        vars.iter()
            .for_each(|(name, value)| env::set_var(name, value));
    }
    home
}
/// A daemon test in its own private folder, in the process that cargo nextest gives it.
macro_rules! isolated_test {
    ($name:ident, $body:expr) => {
        #[test]
        fn $name() {
            let _home = isolate(concat!(module_path!(), "::", stringify!($name)));
            // The runtime ends its clients before their folder goes.
            let mut runtime = tokio::runtime::Builder::new_current_thread();
            let runtime = runtime.enable_all().build().unwrap();
            runtime.block_on($body);
        }
    };
}
#[test]
fn isolated_worker_signals() {
    // Neither the daemon nor the test may print a word a worker said.
    assert!(!isolated("daemon::integration::signals").contains(CANARY));
}

fn pid(app: &App, worker: &str) -> Option<i32> {
    let workers = app.workers.list();
    let worker = workers.iter().find(|w| w["id"] == worker).unwrap();
    worker["pid"].as_i64().map(|pid| pid as i32)
}
/// Waits until the daemon has seen the end of a process it started.
async fn reaped(pid: i32) {
    // SAFETY: signal 0 only asks whether the process still exists.
    while unsafe { libc::kill(pid, 0) } == 0 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
/// Moves the clock on by a tenth of a second and lets everything that is due run. A timer may be
/// due up to a millisecond late.
async fn tick() {
    tokio::time::pause();
    tokio::time::advance(Duration::from_millis(101)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    tokio::time::resume();
}

/// Queues one task as the Orchestrator and returns what `task_queue` said about it. Nothing new
/// starts without an Orchestrator, so one is connected for the call if none is.
async fn queue_one(app: &App, run: &str, task: &Value) -> Result<Value> {
    let lead = (!app.lead_connected(run))
        .then(|| app.connect_lead(run, true, std::process::id() as i32))
        .transpose()?;
    let args = json!({"tasks":[task]});
    let reply = invoke(app, Some(run), None, "task_queue", &args).await;
    drop(lead);
    Ok(reply?["tasks"][0].clone())
}

// Run three fixture processes through the tools and participant stream.
isolated_test!(crew_list, async {
    let app = Daemon::new(
        Store::open(":memory:".as_ref()).await.unwrap(),
        HashMap::new(),
        None,
    );
    let mut viewer = Viewer::open(&app, Some("crew")).await;
    for (role, prompt) in [
        ("researcher", "linger on research"),
        ("coder", "linger on coding"),
        ("reviewer", "review"),
    ] {
        let request = json!({"kind":"implement","workspace":"shared","role":role,
            "title":prompt,"prompt":prompt,"model":"claude-sonnet-5-5"});
        queue_one(&app, "crew", &request).await.unwrap();
    }
    invoke(
        &app,
        Some("crew"),
        Some("w2"),
        "worker_state",
        &json!({"state":"waiting","reason":"Waiting for logs"}),
    )
    .await
    .unwrap();
    let mut rows = viewer
        .until(|r| r["event"]["agent_id"] == "w3" && r["event"]["kind"] == "agent_end")
        .await;
    invoke(
        &app,
        Some("crew"),
        Some("w1"),
        "say",
        &json!({"text":"I found the bug."}),
    )
    .await
    .unwrap();
    rows.extend(viewer.until(spoke("I found the bug.")).await);
    assert_eq!(said(&rows), ["I found the bug."]);
    assert_eq!(reports(&rows)[0]["reason"], "Waiting for logs");
    let (_, replay, _) = app.store.replay_start(Some("crew".into())).await.unwrap();
    for (id, role) in [("w1", "researcher"), ("w2", "coder"), ("w3", "reviewer")] {
        let live = rows.iter().find(|m| m["agent"]["agent_id"] == id).unwrap();
        let saved = replay.iter().find(|m| m["agent_id"] == id).unwrap();
        for agent in [&live["agent"], saved] {
            assert_eq!(agent["role"], role);
            assert_eq!(agent["effort"], "medium");
            assert_eq!(agent["effort_source"], "default");
        }
    }
    for who in ["w1", "w2"] {
        invoke(
            &app,
            Some("crew"),
            None,
            "worker_stop",
            &json!({"worker":who}),
        )
        .await
        .unwrap();
    }
});
async fn rpc_at(base: &str, token: &str, name: &str, args: Value) -> Value {
    let response=client().post(format!("{base}/mcp")).header("x-heldout-run","r1").header("x-heldout-token",token)
        .json(&json!({"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":name,"arguments":args}}))
        .send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap();
    assert_ne!(response["result"]["isError"], true, "{response}");
    serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}
async fn status_at(base: &str, token: &str, id: &str) -> Value {
    loop {
        let v = rpc_at(base, token, "worker_status", json!({"worker":id})).await;
        if v["status"] != "working" {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
isolated_test!(loopback, async {
    assert_eq!(env::var_os("PATH"), env::var_os("HELDOUT_HOME"));
    tokio::time::timeout(Duration::from_secs(12),async{
        let http=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let logs=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base=format!("http://{}",http.local_addr().unwrap());
        let app=Daemon::new(Store::open(":memory:".as_ref()).await.unwrap(),HashMap::new(),None);
        let server=tokio::spawn(serve(app.clone(),logs,http,async{Ok(())}));
        for query in ["to=lead", "to=lead&run=", "to=lead&run=bad%2Frun"] {
            assert_eq!(client().get(format!("{base}/stream?{query}")).send().await.unwrap().status(),400);
        }
        let desktop=app.connect_lead("r1",true,std::process::id() as i32).unwrap();
        let before = app.publish.receiver_count();
        let mut live=client().get(format!("{base}/stream?run=r1&to=lead")).send().await.unwrap();
        assert!(live.chunk().await.unwrap().is_some());
        app.record(|_|Ok(vec![messages::message("other","w1","lead","note","wrong run"),
            messages::message("r1","lead","w1","note","wrong recipient"),
            messages::message("r1","w1","lead","question","live")])).await.unwrap();
        let data=live.chunk().await.unwrap().unwrap();
        let row:Value=serde_json::from_slice(&data).unwrap();
        assert_eq!(row["msg"]["text"],"live");
        assert_eq!(row["msg"]["run"],"r1");
        assert_eq!(app.publish.receiver_count(),before+1);
        let mut other=client().get(format!("{base}/stream?run=r2&to=lead")).send().await.unwrap();
        assert_eq!(other.status(),200);
        assert!(other.chunk().await.unwrap().is_some());
        drop(app.connect_lead("r3",false,std::process::id() as i32).unwrap());
        assert!(app.connect_lead("r2",false,std::process::id() as i32).is_err());
        drop(other);
        assert_eq!(client().get(format!("{base}/stream?run=r1&to=lead")).send().await.unwrap().status(),409);
        drop(desktop);
        assert!(app.connect_lead("r1",false,std::process::id() as i32).is_err());
        drop(live);
        while app.publish.receiver_count()!=before {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let lead=app.connect_lead("r1",false,std::process::id() as i32).unwrap();
        let token = &lead.secret;
        assert_eq!(client().get(format!("{base}/stream?run=r1&to=lead")).send().await.unwrap().status(),409);
        let initialized:Value=client().post(format!("{base}/mcp"))
            .header("x-heldout-run","r1").header("x-heldout-token",token)
            .json(&json!({"id":7,"method":"initialize"})).send().await.unwrap().json().await.unwrap();
        let instructions=initialized["result"]["instructions"].as_str().unwrap();
        assert!(instructions.len()<=512);
        assert!(instructions.contains("Use worker_wait") && instructions.contains("worker_status only"));
        assert!(!instructions.contains("automatically"));
        assert_eq!(rpc_at(&base,token,"task_list",json!({})).await,json!({"tasks":[]}));
        let request=|prompt:&str|json!({"kind":"implement","workspace":"shared","effort":"low","title":prompt,"prompt":prompt,"model":"claude-sonnet-5-5","criteria":[criterion("C1")]});
        let queue=|prompt:&str|json!({"tasks":[request(prompt)]});
        let w=rpc_at(&base,token,"task_queue",queue("edit")).await["tasks"][0].clone();
        assert_eq!(w["worker"],"w1");
        let first=status_at(&base,token,"w1").await;
        let milestone=json!({"agent":"w1","done":1,"total":2,"label":"Checking","title":"  Read   tests "});
        assert!(call(&app,Some("r2"),None,"milestones",&milestone).await.is_err());
        assert_eq!(call(&app,Some("r1"),Some("w1"),"milestones",&milestone).await.unwrap(),"w1: 1/2");
        assert_eq!(status_at(&base,token,"w1").await["title"],"Read tests");
        assert_eq!(first["reply"],"first","{first}");
        assert_eq!(w["effort"],"low");
        assert_eq!(w["effort_source"],"explicit");
        assert_eq!(first["access"],json!({"full":true,"internet":true}));
        // The reply reads the task and then its worker, which may finish before or between the two.
        let mut reply=w.clone();
        let timed=["status","state","reason"].map(|field|reply.as_object_mut().unwrap().remove(field).unwrap());
        assert!(timed==[json!("working"),json!("in_progress"),Value::Null]
            || timed==[json!("idle"),json!("in_progress"),Value::Null]
            || timed==[json!("idle"),json!("done"),json!("Not accepted yet")],"{w}");
        assert_eq!(reply,json!({"worker":"w1","title":"edit","task":"t1",
            "position":1,"role":"implementer",
            "harness":"claude","model":"claude-sonnet-5-5","effort":"low","effort_source":"explicit",
            "access":{"full":true,"internet":true},"workspace":{"path":env::current_dir().unwrap(),"branch":null,"base":null}}));
        assert_eq!(first["session"],"test-session");
        let workspace=crate::local::workspace_id(&env::current_dir().unwrap()).unwrap();
        let history=app.store.ledger(json!({"op":"search","workspace_id":workspace,
            "profile_id":"local","run_id":"r1","agent_id":"w1"})).await.unwrap();
        let events=history["items"].as_array().unwrap();
        let start=events.iter().find(|e| e["kind"]=="worker.started").unwrap();
        assert_eq!(start["source"],"orchestrator");
        assert_eq!(start["model"],"claude-sonnet-5-5");
        let done=events.iter().find(|e| e["kind"]=="worker.completed").unwrap();
        assert_eq!(done["parent_id"],start["event_id"]);
        assert_eq!(done["source"],"worker");
        assert!(!history.to_string().contains("test-session"));
        assert_eq!(rpc_at(&base,token,"task_list",json!({})).await,json!({"tasks":[{
            "worker":"w1","title":"Read tests","model":"claude-sonnet-5-5","status":"idle",
            "task":"t1","kind":"implement","state":"done","position":1,"created_by":"lead",
            "parent_task_id":null,"after":[],"held":false,"attempt":1,"reason":"Not accepted yet","claimed_by":"w1",
            "accepted":false,"passed":"0 of 1",
            "harness":"claude","role":"implementer","effort":"low","effort_source":"explicit",
            "access":w["access"],"workspace":w["workspace"],
            "progress":{"done":1,"total":2},"stage":"Checking","estimated_usd":null
        }]}));
        assert!(call(&app,Some("other"),None,"worker_status",&json!({"worker":"w1"})).await.is_err());
        let failure=rpc_at(&base,token,"report_failure",json!({"worker":"w1","blame":"orchestrator","kind":"incomplete","explanation":"missing detail"})).await;
        assert_eq!(failure["recorded"],true);
        let usage=|key:&str|json!({"event":{"run_id":"r1","agent_id":"w1","kind":"usage",
            "harness":"claude-code","dkey":key,"tok_in":1000,"tok_out":0}});
        app.record(|_|Ok(vec![usage("first"),usage("first")])).await.unwrap();
        rpc_at(&base,token,"worker_send",json!({"worker":"w1","message":"correction"})).await;
        assert_eq!(status_at(&base,token,"w1").await["reply"],"corrected");
        app.record(|_|Ok(vec![usage("second")])).await.unwrap();
        rpc_at(&base,token,"task_queue",queue("reject")).await;
        assert_eq!(status_at(&base,token,"w2").await["status"],"failed");
        rpc_at(&base,token,"task_queue",queue("linger")).await;
        check_protocol(&app,&base,token).await;
        let stop=||client().post(format!("{base}/stop")).header("x-heldout-stop","1")
            .header("x-heldout-home",crate::transport::home()).header("x-heldout-if-idle",VERSION);
        assert_eq!(stop().send().await.unwrap().status(),409);
        let result=rpc_at(&base,token,"worker_stop",json!({"worker":"w3"})).await;
        assert_eq!(result["status"],"stopped");
        let tasks=rpc_at(&base,token,"task_list",json!({})).await;
        assert!(tasks["tasks"][0]["progress"].is_null());
        assert!(tasks["tasks"][0]["stage"].is_null());
        assert_eq!(tasks["tasks"][0]["estimated_usd"],0.004);
        assert_eq!(tasks["tasks"][1]["status"],"failed");
        assert_eq!(tasks["tasks"][2]["status"],"stopped");
        let mut missing=usage("unpriced");
        missing["event"]["tok_out"]=Value::Null;
        app.record(|_|Ok(vec![missing,usage("third")])).await.unwrap();
        assert!(rpc_at(&base,token,"task_list",json!({})).await["tasks"][0]["estimated_usd"].is_null());
        // A grandchild inheriting both pipes cannot keep a finished worker alive.
        rpc_at(&base,token,"task_queue",queue("orphan")).await;
        let done=status_at(&base,token,"w4").await;
        assert_eq!(done["reply"], "child exited");
        assert_eq!(done["status"], "idle");
        assert!(app.workers.list().iter().all(|w|w["pid"].is_null()));
        assert_eq!(stop().send().await.unwrap().status(),204);
        server.await.unwrap().unwrap();
    }).await.unwrap();
});

async fn check_protocol(app: &App, base: &str, token: &str) {
    let desktop = app
        .connect_lead("desktop", true, std::process::id() as i32)
        .unwrap();
    let worker = app.workers.test_token("r1", "w3");
    let worker_pid = app
        .workers
        .list()
        .into_iter()
        .find(|w| w["id"] == "w3")
        .unwrap()["pid"]
        .as_i64()
        .unwrap() as i32;
    assert!(app.connect_lead("another", false, worker_pid).is_err());
    let request = |run, token: &str, agent: Option<&str>| {
        let mut req = client()
            .post(format!("{base}/mcp"))
            .header("x-heldout-run", run)
            .header("x-heldout-token", token);
        if let Some(id) = agent {
            req = req.header("x-heldout-agent", id);
        }
        req
    };
    for (run, key, agent) in [
        ("r1", worker.as_str(), None),
        ("r1", worker.as_str(), Some("w1")),
        ("r2", worker.as_str(), Some("w3")),
        ("r1", token, Some("w3")),
        ("other", token, None),
        ("r1", "", None),
    ] {
        let denied = request(run, key, agent)
            .json(&json!({"id":1,"method":"tools/call",
            "params":{"name":"worker_stop","arguments":{"worker":"w3"}}}))
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), 403);
    }
    let call = |name: &str| json!({"id":2,"method":"tools/call","params":{"name":name,"arguments":{"kind":"question","text":"verified"}}});
    let send = |name: &str| request("r1", &worker, Some("w3")).json(&call(name)).send();
    let denied: Value = send("queue_extend").await.unwrap().json().await.unwrap();
    assert_eq!(denied["result"]["isError"], true);
    let sent: Value = send("tell_parent").await.unwrap().json().await.unwrap();
    assert_ne!(sent["result"]["isError"], true);
    let rows = app
        .worker_wait("r1", &json!({"timeout_s":0}))
        .await
        .unwrap();
    assert!(
        rows.as_array()
            .unwrap()
            .iter()
            .any(|m| m["from"] == "w3" && m["text"] == "verified")
    );
    let wait = json!({"id":1,"method":"tools/call","params":{"name":"worker_wait","arguments":{"timeout_s":0}}});
    let refused: Value = request("desktop", &desktop.secret, None)
        .json(&wait)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(refused["result"]["isError"], true);

    for (run, key, agent) in [
        ("desktop", desktop.secret.as_str(), None),
        ("r1", token, None),
        ("r1", &worker, Some("w3")),
    ] {
        // A caller-supplied Desktop header cannot grant a terminal or worker a handoff.
        let handoff: Value = request(run, key, agent)
            .header("x-heldout-desktop", "1")
            .json(
                &json!({"jsonrpc":"2.0","id":30,"method":"tools/call","params":{
                "name":"handoff","arguments":{"server":"calendar","operation":"list",
                "resource":"calendar","arguments":{}}}}),
            )
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let result = &handoff["result"];
        if run == "desktop" {
            let body: Value =
                serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(body["status"], "asked");
        } else {
            assert_eq!(result["isError"], true);
        }
        let list: Value = request(run, key, agent)
            .json(&json!({"jsonrpc":"2.0","id":31,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let mut names: Vec<_> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["name"].as_str().unwrap())
            .collect();
        names.sort_unstable();
        if agent.is_some() {
            assert_eq!(
                names,
                [
                    "commit",
                    "milestones",
                    "note_search",
                    "roles_list",
                    "routing_guide",
                    "say",
                    "task_cancel",
                    "task_claim",
                    "task_done",
                    "task_list",
                    "task_queue",
                    "task_release",
                    "task_retry",
                    "tell_parent",
                    "tell_worker",
                    "worker_state",
                    "worker_status"
                ]
            );
        } else {
            let init: Value = request(run, key, agent)
                .json(&json!({"id":32,"method":"initialize"}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let instructions = init["result"]["instructions"].as_str().unwrap();
            assert!(instructions.len() <= 512);
            assert_eq!(instructions.contains("automatically"), run == "desktop");
            assert_eq!(instructions.contains("worker_wait"), run != "desktop");
            let start = list["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["name"] == "task_queue")
                .unwrap();
            assert!(
                start["description"]
                    .as_str()
                    .unwrap()
                    .starts_with(instructions)
            );
            let mut expected = vec![
                "milestones",
                "note_delete",
                "note_save",
                "note_search",
                "report_failure",
                "roles_list",
                "routing_guide",
                "queue_extend",
                "refer_to_user",
                "rubric_guide",
                "task_amend",
                "task_cancel",
                "task_claim",
                "task_done",
                "task_grade",
                "task_list",
                "task_queue",
                "task_release",
                "task_retry",
                "worker_send",
                "worker_status",
                "worker_stop",
                if run == "desktop" {
                    "handoff"
                } else {
                    "worker_wait"
                },
            ];
            if run == "desktop" {
                expected.push("show");
            }
            expected.sort_unstable();
            assert_eq!(names, expected);
        }
    }
    for (path, code) in [("usage", 400), ("usage/refresh", 400), ("stop", 404)] {
        let response = client()
            .post(format!("{base}/{path}"))
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), code, "{path}");
    }
    let quota =
        json!({"version":1,"rows":[{"plan":"Claude","window":"week","used":71,"resets_at":null}]});
    let usage = format!("{base}/usage");
    let response = client()
        .post(&usage)
        .header("x-heldout-claude", "1")
        .json(&quota)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 204);
    let value: Value = client()
        .get(&usage)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(value, quota);
}

/// A subscriber reading the stream the daemon sends it.
struct Viewer(axum::body::BodyDataStream);
impl Viewer {
    async fn open(app: &App, run: Option<&str>) -> Self {
        let query = run.map(|r| Params::from([("run".to_owned(), r.to_owned())]));
        let response = stream(State(app.clone()), Query(query.unwrap_or_default()))
            .await
            .unwrap();
        Self(response.into_body().into_data_stream())
    }
    async fn next(&mut self) -> Value {
        use futures_util::StreamExt;
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(5), self.0.next())
                .await
                .expect("the viewer went quiet")
                .expect("the stream ended")
                .unwrap();
            if chunk.as_ref() != b"\n" {
                return serde_json::from_slice(&chunk).unwrap();
            }
        }
    }
    /// Every record up to and including the first one that `last` accepts.
    async fn until(&mut self, last: impl Fn(&Value) -> bool) -> Vec<Value> {
        let mut rows = Vec::new();
        loop {
            let row = self.next().await;
            let done = last(&row);
            rows.push(row);
            if done {
                return rows;
            }
        }
    }
}
fn said(rows: &[Value]) -> Vec<&str> {
    rows.iter()
        .filter_map(|r| r["speech"]["text"].as_str())
        .collect()
}
fn reports(rows: &[Value]) -> Vec<&Value> {
    rows.iter().filter_map(|r| r.get("worker_state")).collect()
}
fn spoke(text: &'static str) -> impl Fn(&Value) -> bool {
    move |row| row["speech"]["text"] == text
}

fn criterion(id: &str) -> Value {
    json!({"id":id,"area":"correctness","pass":format!("{id} holds."),"check":format!("Look at {id}."),
        "basis":{"kind":"practice","text":"C8"}})
}
/// What the agent said, without what Heldout adds about grading.
fn reply_in(message: &Value) -> &str {
    let text = message["text"].as_str().unwrap();
    text.split_once("\n\nt").map_or(text, |(reply, _)| reply)
}
/// Grades every criterion of a finished task as passed.
async fn accept(app: &App, run: &str, id: &str) -> Value {
    let grade = async |args: Value| {
        let reply = invoke(app, Some(run), None, "task_grade", &args).await;
        reply.unwrap()
    };
    let sheet = grade(json!({"task":id})).await;
    let all = sheet["criteria"].as_array().unwrap().iter();
    let grades: Vec<_> = all
        .map(|c| json!({"id":c["id"],"result":"pass","evidence":"seen"}))
        .collect();
    let reply = grade(json!({"task":id,"grades":grades})).await;
    assert_eq!(reply["accepted"], true, "{reply}");
    reply
}
/// Calls a tool the way the request handler does, in a task of its own. In a debug build the call
/// is a large future, which would crowd the test thread's stack if awaited inline.
async fn invoke(
    app: &App,
    run: Option<&str>,
    agent: Option<&str>,
    name: &str,
    args: &Value,
) -> Result<Value> {
    let (app, run, agent) = (
        app.clone(),
        run.map(str::to_owned),
        agent.map(str::to_owned),
    );
    let (name, mut args) = (name.to_owned(), args.clone());
    // A test that is not about criteria leaves them out. Agents have none to give.
    let items = args.get_mut("tasks").and_then(Value::as_array_mut);
    let items = items.filter(|_| agent.is_none());
    for item in items.into_iter().flatten().filter_map(Value::as_object_mut) {
        item.entry("criteria")
            .or_insert_with(|| json!([criterion("C1")]));
    }
    tokio::spawn(async move { call(&app, run.as_deref(), agent.as_deref(), &name, &args).await })
        .await
        .unwrap()
}

/// Real workers on a stub harness say and report through the tool call path while viewers watch.
/// Nothing needs a socket, so the only processes are the stub workers.
#[tokio::test]
#[ignore = "isolated_worker_signals starts it"]
async fn signals() {
    assert_eq!(env::var_os("PATH"), env::var_os("HELDOUT_HOME"));
    tokio::time::timeout(Duration::from_secs(30), async {
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await.unwrap(),
            HashMap::new(),
            None,
        );
        let say = |run: &'static str, who: &'static str, text: String| {
            let app = app.clone();
            async move { invoke(&app, Some(run), Some(who), "say", &json!({"text":text})).await }
        };
        let report = |run: &'static str, who: &'static str, args: Value| {
            let app = app.clone();
            async move { invoke(&app, Some(run), Some(who), "worker_state", &args).await }
        };
        // One worker in each of two runs. The first ends its turn when told, the second stays.
        for (run, id, prompt) in [("r1", "w1", "hold-for-go"), ("r2", "w1", "linger")] {
            let request = json!({"kind":"implement","workspace":"shared","title":"linger","prompt":prompt,"model":"claude-sonnet-5-5"});
            let started = queue_one(&app, run, &request).await.unwrap();
            assert_eq!(started["worker"], id);
        }
        let mut one = Viewer::open(&app, Some("r1")).await;
        let mut two = Viewer::open(&app, Some("r2")).await;
        let mut all = Viewer::open(&app, None).await;

        // Speech reaches the viewers of its own run, in order, and nobody else.
        let first = format!("{CANARY} one");
        assert_eq!(say("r1", "w1", first.clone()).await.unwrap(), "w1: said");
        // Each of these is refused and publishes nothing: a target in the arguments, a bad line,
        // another run, another worker, a worker nobody started and the driver.
        for args in [
            json!({"text":"x","agent":"w2"}),
            json!({"text":"x","worker":"w2"}),
            json!({"text":"x","run":"r2"}),
            json!({"text":"x","run_id":"r2"}),
            json!({"text":""}),
            json!({"text":"x".repeat(45)}),
            json!({}),
        ] {
            assert!(invoke(&app, Some("r1"), Some("w1"), "say", &args).await.is_err(), "{args}");
        }
        for (run, who) in [("r3", "w1"), ("r1", "w2"), ("r1", "w9")] {
            assert!(say(run, who, "x".into()).await.is_err(), "{run} {who}");
            assert!(report(run, who, json!({"state":"waiting"})).await.is_err());
        }
        for (name, args) in [
            ("say", json!({"text":"x"})),
            ("worker_state", json!({"state":"waiting"})),
        ] {
            assert!(invoke(&app, Some("r1"), None, name, &args).await.is_err());
        }
        for args in [
            json!({"state":"idle"}),
            json!({}),
            json!({"state":"waiting","reason":"x".repeat(121)}),
            json!({"state":"waiting","agent":"w2"}),
        ] {
            assert!(report("r1", "w1", args.clone()).await.is_err(), "{args}");
        }
        for (run, who, text) in [("r2", "w1", "two"), ("r1", "w1", "three"), ("r2", "w1", "four"), ("r1", "w1", "five"), ("r2", "w1", "six")] {
            say(run, who, text.into()).await.unwrap();
        }
        let rows = one.until(spoke("five")).await;
        assert_eq!(said(&rows), [first.as_str(), "three", "five"]);
        let line = rows.iter().find(|r| r.get("speech").is_some()).unwrap();
        assert_eq!(line.as_object().unwrap().len(), 1);
        let body = line["speech"].as_object().unwrap();
        assert_eq!(body.len(), 4, "{body:?}");
        assert_eq!((&body["run_id"], &body["agent_id"]), (&json!("r1"), &json!("w1")));
        assert!(body["ts_ms"].as_i64().unwrap() > 0);
        assert_eq!(said(&two.until(spoke("six")).await), ["two", "four", "six"]);
        let rows = all.until(spoke("six")).await;
        assert_eq!(said(&rows), [first.as_str(), "two", "three", "four", "five", "six"]);

        // A state reaches the same viewers and never another run's.
        let build = format!("{CANARY} build");
        let again = format!("{CANARY} again");
        assert_eq!(report("r1", "w1", json!({"state":"waiting","reason":build})).await.unwrap(), "w1: waiting");
        assert_eq!(report("r1", "w1", json!({"state":"working"})).await.unwrap(), "w1: working");
        report("r1", "w1", json!({"state":"waiting","reason":again})).await.unwrap();
        let waiting = invoke(&app, Some("r1"), None, "task_list", &json!({})).await.unwrap();
        assert_eq!(waiting, json!({"tasks":[{
            "worker":"w1","title":"linger","model":"claude-sonnet-5-5","status":"waiting",
            "task":"t1","kind":"implement","state":"in_progress","position":1,"created_by":"lead",
            "parent_task_id":null,"after":[],"held":false,"attempt":1,"reason":null,"claimed_by":"w1",
            "accepted":false,"passed":"0 of 1",
            "harness":"claude","role":"implementer","effort":"medium","effort_source":"default",
            "access":{"full":true,"internet":true},"workspace":{"path":env::current_dir().unwrap(),"branch":null,"base":null},
            "progress":null,"stage":null,"estimated_usd":null
        }]}));
        let working = invoke(&app, Some("r2"), None, "task_list", &Value::Null).await.unwrap();
        assert_eq!(working["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(working["tasks"][0]["worker"], "w1");
        assert_eq!(working["tasks"][0]["status"], "working");
        say("r2", "w1", "seven".into()).await.unwrap();
        say("r1", "w1", "eight".into()).await.unwrap();
        let rows = one.until(spoke("eight")).await;
        let seen: Vec<_> = reports(&rows)
            .iter()
            .map(|s| (s["state"].as_str().unwrap(), s["reason"].as_str()))
            .collect();
        assert_eq!(seen, [("waiting", Some(build.as_str())), ("working", None), ("waiting", Some(again.as_str()))]);
        let shape = reports(&rows)[0].as_object().unwrap();
        assert_eq!(shape.len(), 5, "{shape:?}");
        assert_eq!((&shape["run_id"], &shape["agent_id"]), (&json!("r1"), &json!("w1")));
        assert!(reports(&two.until(spoke("seven")).await).is_empty());
        assert_eq!(reports(&all.until(spoke("eight")).await).len(), 3);

        // A viewer arriving later is sent the latest state of its run and none of the speech.
        let mut late = Viewer::open(&app, Some("r1")).await;
        say("r1", "w1", "nine".into()).await.unwrap();
        let rows = late.until(spoke("nine")).await;
        assert_eq!(said(&rows), ["nine"]);
        let latest = reports(&rows);
        assert_eq!(latest.len(), 1, "{rows:?}");
        assert_eq!((latest[0]["state"].as_str(), latest[0]["reason"].as_str()), (Some("waiting"), Some(again.as_str())));
        let mut other = Viewer::open(&app, Some("r2")).await;
        say("r2", "w1", "ten".into()).await.unwrap();
        let rows = other.until(spoke("ten")).await;
        assert!(reports(&rows).is_empty() && said(&rows) == ["ten"]);

        // The end of a turn drops the state and refuses anything later.
        queue::go("w1");
        loop {
            let status = invoke(&app, Some("r1"), None, "worker_status", &json!({"worker":"w1"})).await.unwrap();
            if status["status"] == "idle" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(say("r1", "w1", "late".into()).await.is_err());
        assert!(report("r1", "w1", json!({"state":"waiting"})).await.is_err());
        let mut after = Viewer::open(&app, Some("r1")).await;
        let marker = json!({"done":1,"total":2,"label":"marker"});
        invoke(&app, Some("r1"), Some("w1"), "milestones", &marker).await.unwrap();
        let rows = after.until(|r| r["milestone"]["label"] == "marker").await;
        assert!(rows.iter().any(|r| r["event"]["kind"] == "agent_end"));
        assert!(reports(&rows).is_empty() && said(&rows).is_empty(), "{rows:?}");

        // Resuming opens a fresh turn, so the worker can signal again and the old state stays gone.
        let sent = invoke(&app, Some("r1"), None, "worker_send", &json!({"worker":"w1","message":"linger again"})).await.unwrap();
        assert_eq!(sent["status"], "working");
        let mut resumed = Viewer::open(&app, Some("r1")).await;
        assert_eq!(say("r1", "w1", "back".into()).await.unwrap(), "w1: said");
        let second = format!("{CANARY} second turn");
        report("r1", "w1", json!({"state":"waiting","reason":second})).await.unwrap();
        let rows = resumed.until(|r| r["worker_state"]["reason"] == second).await;
        assert_eq!(said(&rows), ["back"]);
        assert_eq!(reports(&rows).len(), 1, "{rows:?}");

        // The turn's end alone refuses signals, even while the process is not yet reaped.
        let agent = json!({"run_id":"r2","agent_id":"w1","role":"implementer","title":"linger","family":"anthropic","model":"claude-sonnet-5-5","effort":"low","access":null,"first_ms":1});
        app.record(|i| Ok(i.worker_end("r2", "w1", "claude-code", None, now_ms()))).await.unwrap();
        assert!(say("r2", "w1", "late".into()).await.is_err());
        assert!(report("r2", "w1", json!({"state":"waiting"})).await.is_err());
        app.record(|i| Ok(i.worker_start(agent, "claude-code", now_ms()))).await.unwrap();
        assert_eq!(say("r2", "w1", "again".into()).await.unwrap(), "w1: said");

        // Nothing a worker said or gave as a reason was stored.
        let (runs, agents, last) = app.store.replay_start(None).await.unwrap();
        let events = app.store.replay_page(0, last, None).await.unwrap();
        assert!(!json!([runs, agents, events]).to_string().contains(CANARY));
        for (run, id) in [("r1", "w1"), ("r2", "w1")] {
            let stopped = invoke(&app, Some(run), None, "worker_stop", &json!({"worker":id})).await.unwrap();
            assert_eq!(stopped["status"], "stopped");
        }
        assert!(app.workers.list().iter().all(|w| w["pid"].is_null()));
        drop((one, two, all, late, other, after, resumed));
        app.store.close().await.unwrap();
    })
    .await
    .unwrap();
}

mod choice;
mod delivery;
mod faults;
mod queue;
mod replies;
mod rubric;
