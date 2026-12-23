//! A real daemon, a real Orchestrator relay and stub clients, each its own process.
#![cfg(unix)]
use fern::local::{Frames, Session};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    time::{Duration, Instant},
};

/// Names a session, takes the task and works until a file lets it finish or fail. A resumed one answers.
const CLAUDE: &str = r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
echo $$ >> "$FERN_HOME/$FERN_AGENT.pids"
printf '%s' "$FERN_WORKER_TOKEN" > "$FERN_HOME/$FERN_AGENT.token"
printf '%s\n' "$*" > "$FERN_HOME/$FERN_AGENT.args"
echo '{"type":"system","subtype":"init","session_id":"s-'"$FERN_AGENT"'"}'
IFS= read -r record || exit 2
printf '{"isReplay":true,%s\n' "${record#?}"
for last; do [ "$last" = --resume ] && { echo '{"type":"result","result":"went on"}'; exit 0; }; done
while [ ! -f "$FERN_HOME/go" ]; do
  [ -f "$FERN_HOME/$FERN_AGENT.fail" ] && { echo '{"type":"result","result":"no tests ran","is_error":true}'; exit 1; }
  /bin/sleep 0.02
done
echo '{"type":"result","result":"finished"}'
"#;

/// Holds sleep off on Linux. A Mac has the real `caffeinate`.
const INHIBIT: &str = r#"#!/bin/sh
echo $$ >> "$FERN_HOME/inhibit.pids"
exec cat
"#;

struct Home {
    dir: tempfile::TempDir,
    ports: [u16; 2],
}

impl Home {
    fn new() -> Self {
        // The path of a private socket must stay short.
        let dir = tempfile::Builder::new().prefix("fern-").tempdir().unwrap();
        for (name, script) in [("claude", CLAUDE), ("systemd-inhibit", INHIBIT)] {
            let path = dir.path().join(name);
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let free = [(); 2].map(|()| TcpListener::bind("127.0.0.1:0").unwrap());
        let ports = free.map(|port| port.local_addr().unwrap().port());
        Self { dir, ports }
    }

    /// With the stand-in for Claude Code that answers the Orchestrator's messages like the real one.
    fn with_chat() -> Self {
        let home = Self::new();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/stream-fixture.py"
        );
        fs::create_dir(home.path("chat")).unwrap();
        symlink(fixture, home.path("chat/claude")).unwrap();
        let chat =
            r#"[ -n "$FERN_AGENT" ] || [ "$1" = auth ] || exec "$FERN_HOME/chat/claude" "$@""#;
        let script = CLAUDE.replacen('\n', &format!("\n{chat}\n"), 1);
        fs::write(home.path("claude"), script).unwrap();
        home
    }

    /// With a stand-in for Codex too, which reports this quota.
    fn with_codex(used: i64, resets_at: i64) -> Self {
        let home = Self::new();
        let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex.sh");
        symlink(fixture, home.path("codex")).unwrap();
        home.codex_used(used, resets_at);
        home
    }

    fn codex_used(&self, used: i64, resets_at: i64) {
        let quota = json!({"windowDurationMins":300,"usedPercent":used,"resetsAt":resets_at});
        fs::write(self.path("codex-quota"), quota.to_string()).unwrap();
    }

    fn git(&self, args: &[&str]) -> String {
        let who = ["-c", "user.name=Fern", "-c", "user.email=fern@example.org"];
        let run = Command::new("git")
            .args(who)
            .args(args)
            .current_dir(self.dir.path())
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(run.status.success(), "{run:?}");
        String::from_utf8(run.stdout).unwrap().trim().to_owned()
    }

    /// Makes the folder a repository and returns its first commit.
    fn commit(&self) -> String {
        self.git(&["init", "-q"]);
        self.git(&["commit", "-q", "--allow-empty", "-m", "first"]);
        self.git(&["rev-parse", "HEAD"])
    }

    fn fern(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_fern"));
        command
            .args(args)
            .env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", self.dir.path().display()),
            )
            .env("HOME", self.dir.path())
            .env("FERN_HOME", self.dir.path())
            .env("FERN_HTTP_PORT", self.ports[0].to_string())
            .env("FERN_OTLP_PORT", self.ports[1].to_string())
            .current_dir(self.dir.path());
        command
    }

    fn daemon(&self) -> Process {
        let child = self.fern(&["daemon"]).spawn().unwrap();
        let socket = self.dir.path().join("ipc/desktop.sock");
        soon("the daemon", || {
            std::os::unix::net::UnixStream::connect(&socket).ok()
        });
        Process(child)
    }

    /// One request of the app outside the session.
    fn local(&self, mut body: Value) -> Value {
        let path = self.path("ipc/desktop.sock");
        let mut socket = std::os::unix::net::UnixStream::connect(path).unwrap();
        body["v"] = 1.into();
        let body = body.to_string();
        let len = u32::try_from(body.len()).unwrap().to_be_bytes();
        socket.write_all(&[&len, body.as_bytes()].concat()).unwrap();
        let mut reply = Vec::new();
        socket.read_to_end(&mut reply).unwrap();
        serde_json::from_slice(&reply[4..]).unwrap()
    }

    /// What Settings shows about sleep, after a new choice if there is one.
    fn awake(&self, mode: Option<&str>) -> (String, String) {
        let reply = self.local(json!({"area":"awake","mode":mode}));
        let text = |key: &str| reply["data"][key].as_str().unwrap().to_owned();
        (text("mode"), text("state"))
    }

    /// Whether a process of this daemon holds sleep off.
    fn holds(&self, daemon: u32) -> bool {
        if cfg!(target_os = "linux") {
            return self.pids("inhibit").into_iter().any(alive);
        }
        let list = Command::new("/bin/ps").args(["-axo", "command="]).output();
        let list = String::from_utf8(list.unwrap().stdout).unwrap();
        let holder = format!("/usr/bin/caffeinate -i -w {daemon}");
        list.lines().any(|line| line == holder)
    }

    fn pids(&self, agent: &str) -> Vec<i32> {
        let pids = fs::read_to_string(self.path(&format!("{agent}.pids"))).unwrap_or_default();
        pids.lines().map(|pid| pid.parse().unwrap()).collect()
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }
}

/// Killed at the end of a test, whatever its outcome.
struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

struct Lead {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    _relay: Process,
}

impl Lead {
    fn connect(home: &Home, run: &str) -> Self {
        Self::relay(home.fern(&["mcp", "--run", run]))
    }

    /// The tools of a running agent, over the relay its own client would start.
    fn agent(home: &Home, id: &str) -> Self {
        let token = fs::read_to_string(home.path(&format!("{id}.token"))).unwrap();
        let mut command = home.fern(&["mcp", "--run", "r", "--agent", id]);
        command.env("FERN_WORKER_TOKEN", token);
        Self::relay(command)
    }

    fn relay(mut command: Command) -> Self {
        let mut relay = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        Self {
            input: relay.stdin.take().unwrap(),
            output: BufReader::new(relay.stdout.take().unwrap()),
            _relay: Process(relay),
        }
    }

    fn call(&mut self, name: &str, args: Value) -> Value {
        let text = self
            .ask(name, args)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        serde_json::from_str(&text).unwrap()
    }

    /// The text a tool returned, or the one it refused with.
    fn ask(&mut self, name: &str, args: Value) -> Result<String, String> {
        let call = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":name,"arguments":args}});
        writeln!(self.input, "{call}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        let text = reply["result"]["content"][0]["text"].as_str();
        let text = text.unwrap_or_else(|| panic!("{name}: {reply}"));
        match reply["result"]["isError"] == true {
            true => Err(text.into()),
            false => Ok(text.into()),
        }
    }

    fn task(&mut self, id: &str) -> Value {
        let list = self.call("task_list", json!({}));
        let tasks = list["tasks"].as_array().unwrap();
        tasks.iter().find(|t| t["task"] == id).unwrap().clone()
    }

    fn until(&mut self, id: &str, state: &str) -> Value {
        soon(&format!("{id} to be {state}"), || {
            Some(self.task(id)).filter(|task| task["state"] == state)
        })
    }
}

fn soon<T>(what: &str, mut found: impl FnMut() -> Option<T>) -> T {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(15) {
        if let Some(found) = found() {
            return found;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("never saw {what}");
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the process still exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[test]
fn a_killed_daemon_leaves_no_agent_running_and_starts_none_again() {
    let home = Home::new();
    let daemon = home.daemon();
    let mut lead = Lead::connect(&home, "r");
    let task = |title: &str| json!({"title":title,"prompt":title,"kind":"explore","model":"claude-sonnet-5-5"});
    let mut after = task("after both");
    after["after"] = json!(["#0"]);
    let tasks = json!({"tasks":[task("one"), task("two"), after]});
    lead.call("task_queue", tasks);
    let old = ["w1", "w2"].map(|agent| {
        soon("a session", || {
            let status = lead.call("worker_status", json!({"worker":agent}));
            (!status["session"].is_null()).then_some(())
        });
        home.pids(agent)[0]
    });
    // Nothing is told to stop: the daemon is gone from one moment to the next.
    drop(daemon);
    drop(lead);
    assert!(old.iter().all(|&pid| alive(pid)));

    let _daemon = home.daemon();
    soon("the old clients to end", || {
        old.iter().all(|&pid| !alive(pid)).then_some(())
    });
    let mut lead = Lead::connect(&home, "r");
    for id in ["t1", "t2"] {
        let task = lead.task(id);
        assert_eq!(task["state"], "cancelled", "{task}");
        assert_eq!(task["reason"], "Interrupted by a restart", "{task}");
    }
    let waiting = lead.task("t3");
    assert_eq!(waiting["state"], "queued", "{waiting}");
    let told = lead.call("worker_wait", json!({"timeout_s":0}));
    let ended = told.as_array().unwrap().iter();
    let ended: Vec<_> = ended.filter(|m| m["kind"] == "done").collect();
    assert_eq!(ended.len(), 2, "{told}");
    for row in ended {
        assert_eq!(row["status"], "stopped", "{row}");
        assert_eq!(row["text"], "Interrupted by a restart.", "{row}");
    }
    assert_eq!((home.pids("w1").len(), home.pids("w2").len()), (1, 1));

    // Only the Orchestrator starts them again: with what they know, or from the beginning.
    lead.call("worker_send", json!({"worker":"w1","message":"Go on."}));
    lead.until("t1", "done");
    lead.until("t3", "in_progress");
    lead.call("task_retry", json!({"task":"t2"}));
    let again = lead.until("t2", "in_progress");
    // A restart is no failure, so the attempt does not count.
    assert_eq!(
        (&again["attempt"], &again["effort"]),
        (&json!(1), &json!("medium"))
    );
    fs::write(home.path("go"), "").unwrap();
    lead.until("t2", "done");
    lead.until("t3", "done");
}

#[test]
fn sleep_waits_for_the_last_agent_but_not_for_a_killed_daemon() {
    let home = Home::new();
    let task = |title: &str| json!({"title":title,"prompt":title,"kind":"explore","model":"claude-sonnet-5-5"});
    let start = || {
        let daemon = home.daemon();
        let mut lead = Lead::connect(&home, "r");
        lead.call("task_queue", json!({"tasks":[task("one"), task("two")]}));
        (daemon, lead)
    };
    let (daemon, lead) = start();
    let pid = daemon.0.id();
    let working = ("open".to_owned(), "Awake: 2 agents working.".to_owned());
    soon("both agents", || {
        (home.awake(None) == working).then_some(())
    });
    assert!(home.holds(pid));
    assert_eq!(home.awake(Some("off")).0, "off");
    soon("sleep", || (!home.holds(pid)).then_some(()));
    home.awake(Some("open"));
    soon("the choice", || home.holds(pid).then_some(()));
    drop((lead, daemon));
    soon("sleep after a kill", || (!home.holds(pid)).then_some(()));

    let daemon = home.daemon();
    home.awake(Some("off"));
    drop(daemon);
    let daemon = home.daemon();
    assert_eq!(home.awake(None).0, "off");
    home.awake(Some("open"));
    drop(daemon);
    let (daemon, _lead) = start();
    let pid = daemon.0.id();
    soon("the next agents", || home.holds(pid).then_some(()));
    fs::write(home.path("go"), "").unwrap();
    soon("sleep after the last agent", || {
        (!home.holds(pid)).then_some(())
    });
    assert!(home.awake(None).1.starts_with("Nothing is running."));
}

#[test]
fn a_chosen_model_reaches_the_client_and_only_its_queuer_changes_it() {
    let now = std::time::SystemTime::UNIX_EPOCH.elapsed().unwrap();
    let reset = now.as_secs() as i64 + 3600;
    let home = Home::with_codex(20, reset);
    let _daemon = home.daemon();
    let mut lead = Lead::connect(&home, "r");
    let task = |title: &str, model: &str, effort: Value| {
        json!({"title":title,"prompt":format!("hold-for-go {title}"),
        "kind":"explore","model":model,"effort":effort})
    };
    let args = |agent: &str| {
        soon("the arguments of a client", || {
            let args = fs::read_to_string(home.path(&format!("{agent}.args"))).ok();
            args.filter(|args| args.ends_with('\n'))
        })
    };

    // A refusal queues nothing and says what can start. The second choice goes through.
    let mut second = task("second", "gpt-6-luna", Value::Null);
    second["after"] = json!(["#0"]);
    let wrong = json!({"tasks":[task("first", "gemini-4-neon", Value::Null), second]});
    let error = lead.ask("task_queue", wrong).unwrap_err();
    let why = "Nothing was queued. \"first\": gemini-4-neon: Antigravity is not installed.";
    assert!(error.starts_with(why), "{error}");
    assert!(error.contains("gpt-6.2-sol"), "{error}");
    assert_eq!(lead.call("task_list", json!({}))["tasks"], json!([]));
    let tasks = json!({"tasks":[task("first", "gpt-6.2-sol", json!("high")), second,
        task("other", "gpt-6.2-sol", Value::Null)]});
    lead.call("task_queue", tasks);
    let first = args("w1");
    assert!(first.contains("-m gpt-6.2-sol "), "{first}");
    assert!(first.contains("model_reasoning_effort=\"high\""), "{first}");

    // The quota ends while the second one waits.
    home.codex_used(100, reset);
    let refresh = Command::new("/usr/bin/curl")
        .args(["-sf", "-X", "POST", "-H", "x-fern-refresh: 1"])
        .arg(format!("http://127.0.0.1:{}/usage/refresh", home.ports[0]))
        .output();
    assert!(refresh.unwrap().status.success());
    fs::write(home.path("w1.go"), "").unwrap();
    lead.until("t1", "done");
    soon("the reason", || {
        let reason = lead.task("t2")["reason"].to_string();
        reason.contains("quota used up until").then_some(())
    });
    // A note waits for others, and the end of an agent sends them all.
    fs::write(home.path("w2.go"), "").unwrap();
    lead.until("t3", "done");
    let told = lead.call("worker_wait", json!({"timeout_s":5})).to_string();
    assert_eq!(
        told.matches("cannot start on their model").count(),
        1,
        "{told}"
    );
    assert!(told.contains("gpt-6-luna: quota used up until"), "{told}");
    assert_eq!(lead.task("t2")["state"], "queued");
    let error = lead.ask(
        "task_release",
        json!({"task":"t1","model":"claude-opus-5-6"}),
    );
    assert_eq!(error.unwrap_err(), "t1 is done and cannot be changed.");
    let other = json!({"task":"t2","model":"claude-sonnet-5-5","effort":"max"});
    lead.call("task_release", other);
    lead.until("t2", "in_progress");
    let second = args("w3");
    assert!(second.contains("--model claude-sonnet-5-5"), "{second}");
    assert!(second.contains("--effort max"), "{second}");

    // It fails. The result says on what, and the retry runs on the same.
    fs::write(home.path("w3.fail"), "").unwrap();
    lead.until("t2", "failed");
    let told = lead.call("worker_wait", json!({"timeout_s":5})).to_string();
    let why = "Failed on claude-sonnet-5-5 at max effort: no tests ran";
    assert!(told.contains(why), "{told}");
    let guide = lead.ask("routing_guide", json!({})).unwrap();
    assert!(guide.contains("failed explore 0m ago ("), "{guide}");
    lead.call("task_retry", json!({"task":"t2"}));
    lead.until("t2", "in_progress");
    let third = args("w4");
    assert!(third.contains("--model claude-sonnet-5-5"), "{third}");
    assert!(third.contains("--effort max"), "{third}");

    // Its agent chooses for its own child.
    let mut agent = Lead::agent(&home, "w4");
    assert!(agent.ask("routing_guide", json!({})).is_ok());
    let mut child = task("child", "claude-haiku-5-5", Value::Null);
    let model = child.as_object_mut().unwrap().remove("model").unwrap();
    let error = agent
        .ask("task_queue", json!({"tasks":[child]}))
        .unwrap_err();
    assert!(error.contains("\"child\": name its model."), "{error}");
    child["model"] = model;
    agent.call("task_queue", json!({"tasks":[child]}));
    let fourth = args("w5");
    assert!(fourth.contains("--model claude-haiku-5-5"), "{fourth}");
    assert!(fourth.contains("--effort medium"), "{fourth}");
    let status = lead.call("worker_status", json!({"worker":"w5"}));
    assert_eq!(status["reason"], "Chosen by w4");
    fs::write(home.path("go"), "").unwrap();
    lead.until("t4", "done");
    lead.until("t2", "done");
}

/// One window of the app.
struct Window {
    session: Session,
    frames: Frames,
    /// The `session` frame it opened with.
    first: Value,
    seen: Vec<Value>,
}

impl Window {
    async fn open(home: &Home) -> Self {
        let session = Session::new(home.dir.path());
        let body = json!({"op":"open","workspace":home.dir.path()});
        let mut frames = session.open(&body).await.unwrap();
        let first = next(&mut frames).await;
        assert_eq!(first["type"], "session");
        Self {
            session,
            frames,
            first,
            seen: Vec::new(),
        }
    }

    async fn call(&self, body: Value) -> Result<Value, Value> {
        self.session.call(&body).await
    }

    async fn send(&self, id: &str, text: &str) {
        let sent = self.call(json!({"op":"send","id":id,"text":text})).await;
        assert_eq!(sent, Ok(json!({})), "{text}");
    }

    /// The next event of this type. What came before it is in `seen`.
    async fn until(&mut self, kind: &str) -> Value {
        loop {
            let event = tokio::time::timeout(Duration::from_secs(10), self.frames.next()).await;
            let Ok(Some(event)) = event else {
                panic!("never saw {kind}, but {:#?}", self.seen);
            };
            self.seen.push(event.clone());
            if event["type"] == kind {
                return event;
            }
        }
    }

    fn rows(&self) -> Vec<&Value> {
        self.first["rows"].as_array().unwrap().iter().collect()
    }
}

async fn next(frames: &mut Frames) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(10), frames.next()).await;
    frame.expect("an event").expect("a running daemon")
}

fn types<'a>(rows: impl IntoIterator<Item = &'a Value>) -> Vec<&'a str> {
    rows.into_iter()
        .filter_map(|r| r["type"].as_str())
        .collect()
}

#[tokio::test]
async fn a_turn_goes_on_without_a_window_and_the_next_window_shows_all_of_it() {
    let home = Home::with_chat();
    let head = home.commit();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    assert_eq!(window.rows(), Vec::<&Value>::new());
    let folder = home.dir.path().canonicalize().unwrap();
    assert_eq!(window.first["workspace"], json!(folder));

    // The client asks for a permission, and the window closes before anyone answers.
    // This one takes its first request back.
    window.send("m1", "approve").await;
    let withdrawn = window.until("approval").await;
    let resolved = window.until("resolved").await;
    assert_eq!(resolved["request"], withdrawn["request"]);
    let asked = window.until("approval").await;
    let turn = &window.seen[0];
    assert_eq!((&turn["type"], &turn["id"]), (&json!("turn"), &json!("m1")));
    drop(window);
    let mut window = Window::open(&home).await;
    assert_eq!(types(window.rows()), ["turn"]);
    assert_eq!(window.until("approval").await, asked);
    // A turn that waits for the user does not keep the computer awake.
    let state = |text| (home.awake(Some("open")).1.starts_with(text)).then_some(());
    soon("the computer to sleep", || state("Nothing is running."));
    // The app repeats a request that got no answer. It is still one message.
    window.send("m1", "approve").await;
    let allow = json!({"op":"answer","request":asked["request"],"allow":true});
    assert_eq!(window.call(allow.clone()).await, Ok(json!({})));
    let late = window.call(allow).await.unwrap_err();
    assert_eq!(late["code"], "gone");
    let done = window.until("done").await;
    assert_eq!(
        (&done["status"], &done["accepted"]),
        (&json!("completed"), &json!(true))
    );
    let order = types(&window.seen);
    let place = |kind| order.iter().position(|k| *k == kind).unwrap();
    assert!(place("resolved") < place("item") && place("item") < place("done"));

    // Half an answer is on the page of the next window, and Stop there ends the process.
    window.send("m2", "hold").await;
    let said = window.until("delta").await;
    drop(window);
    let mut window = Window::open(&home).await;
    let rows = window.rows();
    assert_eq!(
        types(rows.clone()),
        ["turn", "item", "usage", "done", "turn", "item"]
    );
    assert_eq!(rows[1]["item"]["text"], "Fixture allow");
    assert_eq!(rows[5]["item"]["text"], said["text"]);
    let tool: i32 = said["text"].as_str().unwrap().parse().unwrap();
    assert!(alive(tool));
    soon("the turn", || state("Awake: Orchestrator working."));
    assert_eq!(window.call(json!({"op":"stop"})).await, Ok(json!({})));
    assert_eq!(window.until("done").await["status"], "interrupted");
    soon("the tool to end", || (!alive(tool)).then_some(()));
    let ended = window.call(json!({"op":"stop"})).await.unwrap_err();
    assert_eq!(ended["code"], "gone");

    // The numbers of the rows go up, and each one is there once.
    let mut window = Window::open(&home).await;
    let seqs: Vec<_> = window.rows().iter().map(|r| r["seq"].as_i64()).collect();
    assert_eq!(seqs, (1..=7).map(Some).collect::<Vec<_>>());

    // The diff viewer compares with the workspace from before the first message.
    let run = window.first["run"].as_str().unwrap().to_owned();
    let trees = home.local(json!({"area":"worktrees","run":run}));
    let lead = &trees["data"]["lead"];
    assert_eq!(
        (&lead["path"], &lead["base"]),
        (&json!(folder), &json!(head))
    );
    assert!(lead["untracked"]["claude"].is_i64(), "{lead}");

    // The Event log has each step, and the tokens of the turn.
    let log = home.local(json!({"area":"ledger","op":"search","profile_id":"local",
        "workspace_id":window.first["workspace_id"],"run_id":run,"limit":100}));
    let log = log["data"]["items"].as_array().unwrap();
    let kinds: Vec<_> = log.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    let steps = "session.opened message.sent session.bound approval.requested approval.resolved \
        approval.requested approval.submitted message.received turn.completed \
        message.sent session.bound message.received turn.cancelled";
    assert_eq!(kinds.join(" "), steps);
    let turn = &log[8];
    assert_eq!((&turn["tok_in"], &turn["tok_out"]), (&json!(7), &json!(3)));

    // A failed write to it is reported once, not for every event.
    let db = rusqlite::Connection::open(home.path("fern.db")).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    let refuse = "CREATE TRIGGER refuse BEFORE INSERT ON events WHEN new.source = 'desktop'
        BEGIN SELECT raise(ABORT, 'refused'); END";
    for (n, step) in [refuse, "SELECT 1", "DROP TRIGGER refuse", refuse]
        .iter()
        .enumerate()
    {
        db.execute_batch(step).unwrap();
        window.seen.clear();
        window.send(&format!("e{n}"), "Saw it").await;
        window.until("done").await;
        let notices = types(&window.seen)
            .iter()
            .filter(|t| **t == "notice")
            .count();
        assert_eq!(notices, [1, 0, 0, 1][n], "{n}: {:#?}", window.seen);
    }
    db.execute_batch("DROP TRIGGER refuse").unwrap();

    // The conversation leaves the daemon only over the private socket.
    window.send("m3", "Saw CANARY").await;
    window.until("done").await;
    assert_eq!(
        window.seen[window.seen.len() - 2]["item"]["text"],
        "Saw CANARY"
    );
    for path in [
        "status",
        "failures",
        "sync",
        "usage",
        &format!("stream?run={run}&files=1"),
    ] {
        let url = format!("http://127.0.0.1:{}/{path}", home.ports[0]);
        let mut reply = reqwest::get(url).await.unwrap();
        // The stream stays open after it has sent what the store holds.
        let wait = Duration::from_millis(500);
        while let Ok(Ok(Some(part))) = tokio::time::timeout(wait, reply.chunk()).await {
            assert!(!String::from_utf8_lossy(&part).contains("CANARY"), "{path}");
        }
    }
}

#[tokio::test]
async fn the_first_start_after_the_update_goes_on_with_the_last_chat() {
    let home = Home::with_chat();
    let daemon = home.daemon();
    let session = Session::new(home.dir.path());
    // The stand-in insists on this one when it resumes.
    let thread = "00000000-0000-4000-a000-000000000002";
    let chat = json!({"op":"adopt","run":"r-old","thread":thread,"workspace":home.dir.path(),
        "driver":"claude","model":"claude-opus-3","effort":"low",
        "read":{"seq":null,"gaps":[],"answered":[]}});
    let with = |key: &str, value: Value| {
        let mut chat = chat.clone();
        chat[key] = value;
        chat
    };
    for (key, value) in [
        ("run", json!("../r")),
        ("thread", json!("last")),
        ("driver", json!("cursor")),
        ("workspace", json!(home.path("missing"))),
        ("read", json!({"seq":"9"})),
    ] {
        let refused = session.call(&with(key, value)).await.unwrap_err();
        assert_eq!(refused["code"], "invalid", "{key}: {refused}");
    }
    // The app asks again if it did not hear the answer. An earlier chat comes too late.
    let other = with("run", json!("r-older"));
    for (chat, adopted) in [(&chat, true), (&chat, true), (&other, false)] {
        let answer = session.call(chat).await;
        assert_eq!(answer, Ok(json!({"adopted":adopted})));
    }
    drop(daemon);
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let first = &window.first;
    assert_eq!(
        (&first["run"], &first["empty"]),
        (&chat["run"], &json!(false))
    );
    // The old model is gone from the catalog, but not its client.
    let model = first["model"].as_str().unwrap();
    assert!(
        model.starts_with("claude-") && model != "claude-opus-3",
        "{model}"
    );
    assert_eq!(first["effort"], "low");
    assert_eq!(types(window.rows()), ["note"]);
    let note = window.rows()[0]["text"].as_str().unwrap();
    assert!(
        note.contains(&format!("claude --resume {thread}")),
        "{note}"
    );
    window.send("m1", "resumed").await;
    assert_eq!(window.until("done").await["status"], "completed");
}

#[tokio::test]
async fn a_damaged_database_does_not_keep_the_session_from_opening() {
    let home = Home::with_chat();
    fs::write(home.path("fern.db"), "no database".repeat(1000)).unwrap();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let note = window.rows()[0]["text"].as_str().unwrap();
    let aside = home.path("fern.db.broken-1");
    assert!(note.contains(aside.to_str().unwrap()), "{note}");
    assert_eq!(
        aside.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(window.first["empty"], true);
    window.send("m1", "Saw it").await;
    assert_eq!(window.until("done").await["status"], "completed");
}

#[tokio::test]
async fn what_the_session_refuses_changes_nothing() {
    let home = Home::with_chat();
    let _daemon = home.daemon();
    let other = home.path("other");
    fs::create_dir(&other).unwrap();
    // No folder was chosen yet.
    let session = Session::new(home.dir.path());
    let mut frames = session.open(&json!({"op":"open"})).await.unwrap();
    assert_eq!(next(&mut frames).await["workspace"], Value::Null);
    let send = |text: &str| json!({"op":"send","id":"m1","text":text});
    let refused = session.call(&send("leave")).await.unwrap_err();
    assert_eq!(refused["code"], "invalid");
    drop(frames);

    let mut window = Window::open(&home).await;
    let route = |key: &str, value: &str| {
        let mut body = json!({"op":"route"});
        body[key] = value.into();
        body
    };
    let codex = route("model", "gpt-6.3-astra");
    let sonnet = route("model", "claude-sonnet-5-6");
    let moved = route("workspace", other.to_str().unwrap());
    let cases = [
        (send(" "), "invalid"),
        (send(&"x".repeat(200_000)), "invalid"),
        (json!({"op":"send","id":"","text":"Hi"}), "invalid"),
        (
            json!({"op":"send","id":"m1","text":"Hi","images":["data:text/html,x"]}),
            "invalid",
        ),
        (route("model", "gpt-1"), "invalid"),
        (route("effort", "none"), "invalid"),
        (route("workspace", "/missing"), "invalid"),
        (json!({"op":"answer","request":1,"allow":true}), "gone"),
        (
            json!({"op":"handoff","request":1,"action":"decline"}),
            "gone",
        ),
        (json!({"op":"unknown"}), "invalid"),
    ];
    for (body, code) in cases {
        let refused = window.call(body.clone()).await.unwrap_err();
        assert_eq!(refused["code"], code, "{body}");
        assert!(
            refused["message"].as_str().unwrap().ends_with('.'),
            "{refused}"
        );
    }
    // While it is empty, everything can change. The model brings its client and its default effort.
    for (body, key, value) in [(&codex, "driver", "codex"), (&sonnet, "driver", "claude")] {
        assert_eq!(window.call(body.clone()).await, Ok(json!({})));
        assert_eq!(window.until("route").await[key], value);
    }

    window.send("m1", "hold").await;
    window.until("delta").await;
    for body in [&sonnet, &moved] {
        assert_eq!(window.call(body.clone()).await.unwrap_err()["code"], "busy");
    }
    window.call(json!({"op":"stop"})).await.unwrap();
    window.until("done").await;
    for body in [&codex, &moved] {
        assert_eq!(
            window.call(body.clone()).await.unwrap_err()["code"],
            "pinned"
        );
    }
    assert_eq!(window.call(route("effort", "low")).await, Ok(json!({})));

    // Nothing of what was refused is there, and the choices are.
    let window = Window::open(&home).await;
    assert_eq!(types(window.rows())[0], "turn");
    let first = &window.first;
    assert_eq!(
        (&first["model"], &first["effort"]),
        (&json!("claude-sonnet-5-6"), &json!("low"))
    );
    assert_ne!(first["workspace"], other.to_str().unwrap());
}

/// The next list of waiting messages, short: each message with its status, and why none goes out.
async fn waiting(window: &mut Window) -> (Vec<String>, Value) {
    let event = window.until("waiting").await;
    let items = event["items"].as_array().unwrap().iter();
    let short = |m: &Value| format!("{} {}", m["id"], m["status"]).replace('"', "");
    (items.map(short).collect(), event["hold"].clone())
}

/// Waits until the list looks like this.
async fn waits(window: &mut Window, items: &[&str], hold: Value) {
    while waiting(window).await != (items.iter().map(|m| m.to_string()).collect(), hold.clone()) {}
}

#[tokio::test]
async fn a_message_goes_into_the_running_turn_or_opens_the_next_one() {
    let home = Home::with_chat();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));

    // Claude takes the first one between two steps. The other one interrupts the turn.
    window.send("m1", "steer").await;
    window.send("m2", "more").await;
    let said = window.until("said").await;
    assert_eq!((&said["id"], &said["text"]), (&json!("m2"), &json!("more")));
    waits(&mut window, &[], Value::Null).await;
    let now = json!({"op":"send","id":"m3","text":"instead","now":true});
    assert_eq!(window.call(now).await, ok);
    assert_eq!(window.until("done").await["status"], "interrupted");
    assert_eq!(window.until("turn").await["id"], "m3");
    assert_eq!(
        window.until("item").await["item"]["text"],
        "Replaced in place"
    );
    assert_eq!(window.until("done").await["status"], "completed");

    // Another process gets the message once more if the first used nothing.
    let learn = json!({"op":"settings","learning":true,"profile_id":"local",
        "workspace_id":window.first["workspace_id"],"area":"memory"});
    assert_eq!(home.local(learn)["ok"], true);
    window.send("c1", "crash").await;
    while window.until("progress").await["phase"] != "retrying" {}
    assert_eq!(window.until("done").await["status"], "failed");
    window.send("c2", "Always use pnpm, not npm.").await;
    window.until("learned").await;
    window.until("done").await;

    // Its answer was already finished when Claude read this one, so it opens the next turn.
    window.send("m4", "late-steer").await;
    window.send("m5", "more").await;
    assert_eq!(window.until("done").await["status"], "completed");
    assert_eq!(window.until("turn").await["id"], "m5");
    assert_eq!(window.until("item").await["item"]["text"], "Second answer");
    window.until("done").await;

    // Claude can answer its own notice first. That is no turn of its own while a message is on its way.
    window.send("b1", "behind").await;
    window.until("done").await;
    let rows = window.seen.iter().rev().filter(|e| !e["seq"].is_null());
    let mut rows: Vec<_> = rows.take_while(|e| e["type"] != "turn").collect();
    rows.reverse();
    let said = rows.iter().filter_map(|row| row["item"]["text"].as_str());
    let said: Vec<_> = said.collect();
    assert_eq!(said, ["Background answer", "User answer"]);
    // Without one, the notice opens a turn. It takes follow-ups like any other.
    window.send("b2", "notify").await;
    window.until("done").await;
    assert_eq!(window.until("turn").await["from"], "background");
    let asked = window.until("approval").await;
    window.send("b3", "more").await;
    waits(&mut window, &["b3 queued"], json!("approval")).await;
    let deny = json!({"op":"answer","request":asked["request"],"allow":false});
    assert_eq!(window.call(deny).await, ok);
    assert_eq!(window.until("said").await["id"], "b3");
    window.until("done").await;

    // Stop leaves in doubt what Claude never confirmed, and holds back only what waited then.
    window.send("m6", "hold").await;
    window.until("delta").await;
    window.send("m7", "Saw seven").await;
    waits(&mut window, &["m7 steering"], json!("steering")).await;
    window.send("m8", "Saw eight").await;
    assert_eq!(window.call(json!({"op":"stop"})).await, ok);
    window.until("done").await;
    waits(
        &mut window,
        &["m7 unconfirmed", "m8 queued"],
        json!("stopped"),
    )
    .await;
    window.send("m9", "Saw nine").await;
    assert_eq!(window.until("turn").await["id"], "m9");
    window.until("done").await;
    assert_eq!(window.call(json!({"op":"again","id":"m7"})).await, ok);
    assert_eq!(window.until("turn").await["id"], "m7");
    window.until("done").await;
    assert_eq!(window.call(json!({"op":"resume"})).await, ok);
    assert_eq!(window.until("turn").await["id"], "m8");
    window.until("done").await;

    let window = Window::open(&home).await;
    let rows = window.rows();
    let ids = rows
        .iter()
        .filter(|r| r["type"] == "said" || r["from"] == "user");
    let ids: Vec<_> = ids.map(|r| r["id"].as_str().unwrap()).collect();
    let order = "m1 m2 m3 c1 c2 m4 m5 b1 b2 b3 m6 m9 m7 m8";
    assert_eq!(ids.join(" "), order);
    let count = |kind| rows.iter().filter(|r| r["type"] == kind).count();
    assert_eq!((count("turn"), count("done")), (13, 13));
}

#[tokio::test]
async fn a_waiting_message_can_change_until_it_leaves_and_outlives_the_daemon() {
    let home = Home::with_chat();
    let daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    window.send("m1", "approve").await;
    window.until("resolved").await;
    let asked = window.until("approval").await;
    window.send("m2", "Saw two").await;
    window.send("m3", "Saw three").await;
    let both = ["m2 queued", "m3 queued"];
    waits(&mut window, &both, json!("approval")).await;
    // The same message twice waits once.
    window.send("m2", "Saw two").await;
    assert_eq!(window.call(json!({"op":"remove","id":"m3"})).await, ok);
    for body in [
        json!({"op":"remove","id":"m3"}),
        json!({"op":"again","id":"m2"}),
    ] {
        assert_eq!(window.call(body).await.unwrap_err()["code"], "gone");
    }
    // It stays while the user changes it. A window that closes gives it back.
    let edit = |text: Value| json!({"op":"edit","id":"m2","text":text});
    assert_eq!(window.call(edit(Value::Null)).await, ok);
    waits(&mut window, &["m2 queued"], json!("editing")).await;
    assert_eq!(window.call(edit(json!("Saw changed"))).await, ok);
    waits(&mut window, &["m2 queued"], json!("approval")).await;
    assert_eq!(window.call(edit(Value::Null)).await, ok);
    let allow = json!({"op":"answer","request":asked["request"],"allow":true});
    assert_eq!(window.call(allow).await, ok);
    window.until("done").await;
    drop(window);
    // It leaves as soon as that window is gone, maybe before the next one opens.
    let mut window = Window::open(&home).await;
    let texts = |rows: Vec<&Value>| rows.iter().any(|row| row["text"] == "Saw changed");
    if !texts(window.rows()) {
        assert_eq!(window.until("turn").await["text"], "Saw changed");
    }
    if !texts(window.rows()) || window.rows().last().unwrap()["type"] != "done" {
        window.until("done").await;
    }

    // 32 can wait. They are still there after a crash, and go out only when the user says so.
    window.send("m5", "hold").await;
    window.until("delta").await;
    for n in 0..32 {
        window.send(&format!("n{n}"), "Saw it").await;
    }
    let more = json!({"op":"send","id":"n32","text":"Saw it"});
    assert_eq!(window.call(more).await.unwrap_err()["code"], "full");
    drop(daemon);
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let (items, hold) = waiting(&mut window).await;
    assert_eq!(
        (items.len(), &*items[0], hold),
        (32, "n0 unconfirmed", json!("ended"))
    );
    for n in 0..31 {
        let gone = json!({"op":"remove","id":format!("n{n}")});
        assert_eq!(window.call(gone).await, ok);
    }
    assert_eq!(window.call(json!({"op":"resume"})).await, ok);
    assert_eq!(window.until("turn").await["id"], "n31");
    window.until("done").await;
}

/// The turns of the conversation: who began each one, and its messages.
fn turns(window: &Window) -> Vec<(&str, &Value)> {
    let rows = window.rows().into_iter().filter(|r| r["type"] == "turn");
    rows.map(|r| (r["from"].as_str().unwrap(), &r["cause"]))
        .collect()
}

#[tokio::test]
async fn an_agent_reaches_the_orchestrator_without_a_window() {
    let home = Home::with_chat();
    let daemon = home.daemon();
    let mut window = Window::open(&home).await;
    window.send("m1", "background").await;
    let process = window.until("item").await["item"]["text"].clone();
    window.until("done").await;
    let run = window.first["run"].as_str().unwrap().to_owned();
    drop(window);

    let mut lead = Lead::connect(&home, &run);
    let task =
        json!({"title":"Check","prompt":"Check","kind":"explore","model":"claude-sonnet-5-5"});
    let task = json!({"tasks":[task]});
    lead.call("task_queue", task.clone());
    fs::write(home.path("go"), "").unwrap();
    lead.until("t1", "done");
    // The same process answers.
    let mut window = Window::open(&home).await;
    if window.rows().last().unwrap()["type"] != "done" || turns(&window).len() == 1 {
        window.until("done").await;
    }
    let window = Window::open(&home).await;
    let cause = json!([{"from":"w1","kind":"done","status":"idle"}]);
    assert_eq!(turns(&window), [("user", &Value::Null), ("agents", &cause)]);
    let rows = window.rows();
    assert_eq!(rows[rows.len() - 2]["item"]["text"], process);
    let unread = lead.call("worker_wait", json!({"timeout_s":0}));
    assert_eq!(unread, json!([]));
    drop(window);

    // This agent ends with the daemon. The Orchestrator hears of it once the user is back.
    fs::remove_file(home.path("go")).unwrap();
    lead.call("task_queue", task);
    lead.until("t2", "in_progress");
    drop(daemon);
    drop(lead);
    let _daemon = home.daemon();
    let mut lead = Lead::connect(&home, &run);
    assert_eq!(lead.task("t2")["state"], "cancelled");
    let mut window = Window::open(&home).await;
    assert_eq!(turns(&window).len(), 2);
    let note = window.rows().last().unwrap()["text"].clone();
    assert_eq!(note, "The daemon restarted. It interrupted 1 agent: w2.");
    window.send("m2", "background").await;
    assert_eq!(window.until("turn").await["id"], "m2");
    let turn = window.until("turn").await;
    assert_eq!(turn["cause"][0]["status"], "stopped", "{turn}");
    window.until("done").await;
}

#[tokio::test]
async fn the_session_goes_on_after_its_client_its_session_file_or_the_daemon_is_gone() {
    // Each stand-in works on the text until it gets an answer or is stopped.
    let clients = [
        ("claude", "claude-opus-5-6", "hold", "delta", "Claude Code"),
        ("codex", "gpt-6.3-astra", "approve", "approval", "Codex"),
    ];
    for (client, model, work, working, name) in clients {
        let home = Home::with_chat();
        let stub = fs::read_link(home.path("chat/claude")).unwrap();
        symlink(stub, home.path("codex")).unwrap();
        let mut daemon = home.daemon();
        let mut window = Window::open(&home).await;
        let ok = Ok(json!({}));
        let folder = home.path("orchid");
        fs::create_dir(&folder).unwrap();
        let route = json!({"op":"route","model":model,"workspace":folder});
        assert_eq!(window.call(route).await, ok, "{client}");
        let db = rusqlite::Connection::open(home.path("fern.db")).unwrap();
        let process = || -> i32 {
            let state = "SELECT state ->> '$.process[0]' FROM sessions";
            db.query_row(state, [], |row| row.get(0)).unwrap()
        };

        // The client is killed from outside, or the user restarts it.
        window.send("m1", work).await;
        window.until(working).await;
        // SAFETY: the stand-in of this test is still running.
        unsafe { libc::kill(process(), libc::SIGKILL) };
        let done = window.until("done").await;
        let died = format!(
            "{name} exited without returning a result. Signal 9. The next message starts a new process."
        );
        assert_eq!(
            (&done["status"], &done["message"]),
            (&json!("failed"), &json!(died))
        );
        window.send("m2", work).await;
        window.until(working).await;
        let old = process();
        assert_eq!(window.call(json!({"op":"replace"})).await, ok);
        assert_eq!(window.until("done").await["status"], "interrupted");
        let note = window.until("note").await["text"].clone();
        assert!(
            note.as_str().unwrap().contains("in a new process"),
            "{note}"
        );
        soon("the client to end", || (!alive(old)).then_some(()));

        // Nobody reads what this one does once its daemon is gone, so the next daemon ends it.
        window.send("m3", work).await;
        window.until(working).await;
        let old = process();
        assert!(alive(old));
        drop(daemon);
        daemon = home.daemon();
        let mut window = Window::open(&home).await;
        soon("the client to end", || (!alive(old)).then_some(()));
        let done = window.rows().pop().unwrap();
        assert_eq!(
            (&done["type"], &done["status"], &done["message"]),
            (
                &json!("done"),
                &json!("interrupted"),
                &json!("The daemon stopped during this turn.")
            )
        );

        // The client lost its session. The message opens a new one, and a line says so.
        fs::write(folder.join("lost"), "").unwrap();
        window.send("m4", "Saw four").await;
        let note = window.until("note").await["text"].clone();
        assert!(
            note.as_str().unwrap().contains("no longer has the session"),
            "{note}"
        );
        assert_eq!(
            window.until("done").await["status"],
            "completed",
            "{client}"
        );
        assert!(!folder.join("lost").exists());

        // Without its folder it cannot go on, and says so before anyone writes a message.
        let away = home.path("away");
        fs::rename(&folder, &away).unwrap();
        let mut window = Window::open(&home).await;
        let trouble = window.until("trouble").await;
        assert_eq!(trouble["offer"], json!(["restart"]));
        assert!(
            trouble["message"].as_str().unwrap().contains("orchid"),
            "{trouble}"
        );
        let send = json!({"op":"send","id":"m5","text":"Saw five"});
        assert_eq!(
            window.call(send.clone()).await.unwrap_err()["code"],
            "invalid"
        );
        fs::rename(&away, &folder).unwrap();
        assert_eq!(window.call(send).await, ok);
        assert_eq!(window.until("trouble").await["message"], Value::Null);
        assert_eq!(window.until("done").await["status"], "completed");

        // The other way out is a new session, which has no folder yet.
        fs::rename(&folder, &away).unwrap();
        assert_eq!(window.call(json!({"op":"restart"})).await, ok);
        let next = window.until("session").await;
        assert_eq!(
            (&next["workspace"], &next["driver"], &next["model"]),
            (&Value::Null, &json!(client), &json!(model))
        );
        drop(daemon);
    }
}

/// `/restart`, once no turn runs. An agent that finished can have opened one.
async fn restart(window: &Window) -> Result<Value, Value> {
    for _ in 0..500 {
        let answer = window.call(json!({"op":"restart"})).await;
        if !matches!(&answer, Err(fault) if fault["code"] == "busy") {
            return answer;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("a turn still runs");
}

#[tokio::test]
async fn restart_waits_for_what_runs_and_then_opens_an_empty_session() {
    let home = Home::with_chat();
    home.commit();
    // An edit of the user from before the first message.
    fs::write(home.path("edited"), "").unwrap();
    home.git(&["add", "edited"]);
    fs::write(home.path("config.json"), r#"{"limits":{"running":2}}"#).unwrap();
    let daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    let run = window.first["run"].as_str().unwrap().to_owned();
    let snapshot = format!("refs/fern/{run}");
    let route = json!({"op":"route","model":"claude-sonnet-5-6","effort":"low"});
    assert_eq!(window.call(route).await, ok);

    window.send("m1", "hold").await;
    window.until("delta").await;
    home.git(&["rev-parse", "--verify", &snapshot]);
    let refused = async |window: &Window| {
        let fault = window.call(json!({"op":"restart"})).await.unwrap_err();
        [&fault["code"], &fault["message"]].map(|text| text.as_str().unwrap().to_owned())
    };
    let turn = ["busy", "A turn is running. Stop it first."];
    assert_eq!(refused(&window).await, turn);
    window.send("m2", "Saw two").await;
    assert_eq!(window.call(json!({"op":"stop"})).await, ok);
    window.until("done").await;
    let message = ["busy", "1 message waits. Send or remove it first."];
    assert_eq!(refused(&window).await, message);
    assert_eq!(window.call(json!({"op":"remove","id":"m2"})).await, ok);

    // Claude Code never reported the end of this subagent, which is no agent of Fern.
    let start = json!({"hook_event_name":"SubagentStart","session_id":"s","agent_id":"a1",
        "agent_type":"Explore"});
    let mut hook = home.fern(&["hook", "--run", &run]);
    let mut hook = hook.stdin(Stdio::piped()).spawn().unwrap();
    write!(hook.stdin.take().unwrap(), "{start}").unwrap();
    assert!(hook.wait().unwrap().success());
    let db = rusqlite::Connection::open(home.path("fern.db")).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    let count = |rows: &str| -> i64 {
        let count = format!("SELECT count(*) FROM {rows} = ?1");
        db.query_row(&count, [&run], |row| row.get(0)).unwrap()
    };
    assert_eq!(count("agents WHERE run_id"), 2);

    let mut lead = Lead::connect(&home, &run);
    let task = |title: &str| json!({"title":title,"prompt":title,"kind":"implement","model":"claude-sonnet-5-5"});
    lead.call(
        "task_queue",
        json!({"tasks":[task("First"), task("Second"), task("Third")]}),
    );
    for id in ["t1", "t2"] {
        lead.until(id, "in_progress");
    }
    let fault = window.call(json!({"op":"restart"})).await.unwrap_err();
    let expected = json!({"code":"agents","message":"Finish or cancel these first.","agents":[
        {"id":"w1","title":"First","state":"working"},
        {"id":"w2","title":"Second","state":"working"},
        {"id":"t3","title":"Third","state":"queued"}]});
    assert_eq!(fault, expected);
    // A task that the Orchestrator does itself ends with it.
    lead.call("task_claim", json!({"task":"t3"}));
    let trees = home.local(json!({"area":"worktrees","run":run}))["data"].clone();
    let folder = |id: &str| PathBuf::from(trees[id]["path"].as_str().expect("a worktree"));
    fs::write(folder("w2").join("left"), "").unwrap();
    fs::write(home.path("go"), "").unwrap();
    for id in ["t1", "t2"] {
        lead.until(id, "done");
    }
    let draft = json!({"op":"draft","text":"Half a sent"});
    assert_eq!(window.call(draft).await, ok);
    let process: i32 = db
        .query_row("SELECT state ->> '$.process[0]' FROM sessions", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(restart(&window).await, ok);

    let next = window.until("session").await;
    assert_ne!(next["run"], *run);
    for key in ["workspace", "driver"] {
        assert_eq!(next[key], window.first[key], "{key}");
    }
    let rest = ["model", "effort", "draft", "empty", "rows"].map(|key| next[key].clone());
    let kept = json!(["claude-sonnet-5-6", "low", "Half a sent", true, []]);
    assert_eq!(json!(rest), kept);
    let note = window.until("note").await["text"].clone();
    let note = note.as_str().unwrap();
    let removed = "Removed 1 worktree, kept the branches. Kept 1 worktree. w2: Uncommitted changes";
    assert!(note.starts_with(removed), "{note}");
    assert!(!folder("w1").exists() && folder("w2").join("left").exists());
    soon("the client to end", || (!alive(process)).then_some(()));
    assert_eq!(home.git(&["for-each-ref", "refs/fern"]), "");
    soon("the computer to sleep", || {
        let state = home.awake(Some("open")).1;
        state.starts_with("Nothing is running.").then_some(())
    });
    let closed =
        "sessions JOIN session_log USING (run) WHERE closed_ms > 0 AND type = 'turn' AND run";
    assert!(count(closed) > 1);

    assert_eq!(lead.task("t3")["state"], "cancelled");

    // The next message starts a client that knows nothing of the old conversation, which is kept.
    window.send("n1", "background").await;
    window.until("done").await;
    let window = Window::open(&home).await;
    assert_eq!(turns(&window), [("user", &Value::Null)]);
    drop((window, lead, daemon));

    // A session that cannot be read says so, and a new one can take its place.
    let broken = "UPDATE sessions SET state = '{' WHERE closed_ms IS NULL";
    assert_eq!(db.execute(broken, []).unwrap(), 1);
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let trouble = window.until("trouble").await;
    assert_eq!(trouble["offer"], json!(["restart"]));
    let text = trouble["message"].as_str().unwrap();
    assert!(text.contains("stays in fern.db for 30 more days"), "{text}");
    let send = json!({"op":"send","id":"n2","text":"Saw it"});
    assert_eq!(window.call(send).await.unwrap_err()["code"], "store");
    let draft = json!({"op":"draft","text":"Typed here"});
    assert_eq!(window.call(draft).await, ok);
    assert_eq!(window.call(json!({"op":"restart"})).await, ok);
    assert_eq!(window.frames.next().await, None);
    let earlier = window.first["run"].take();
    let mut window = Window::open(&home).await;
    assert_ne!(window.first["run"], earlier);
    assert_eq!(
        (&window.first["empty"], &window.first["draft"]),
        (&json!(true), &json!("Typed here"))
    );
    window.send("n2", "Saw it").await;
    assert_eq!(window.until("done").await["status"], "completed");
}

#[tokio::test]
async fn a_window_learns_what_the_client_reaches_and_what_the_user_allowed() {
    let clients = [
        ("claude", "claude-opus-5-6", "approve"),
        ("codex", "gpt-6.3-astra", "one line"),
    ];
    for (client, model, ask) in clients {
        let home = Home::with_chat();
        let stub = fs::read_link(home.path("chat/claude")).unwrap();
        symlink(stub, home.path("codex")).unwrap();
        let _daemon = home.daemon();
        let mut window = Window::open(&home).await;
        let ok = Ok(json!({}));
        let route = json!({"op":"route","model":model});
        assert_eq!(window.call(route).await, ok, "{client}");
        window.send("m1", ask).await;
        let tools = window.until("tools").await;
        assert_eq!(tools["servers"]["harness"], client, "{tools}");
        assert_eq!(tools["servers"]["servers"][0]["name"], "fern", "{tools}");
        if client == "codex" {
            let asked = window.until("approval").await;
            let allow =
                json!({"op":"answer","request":asked["request"],"allow":true,"choice":"session"});
            assert_eq!(window.call(allow).await, ok);
            window.until("done").await;
            // The next window gets both lists again.
            let mut next = Window::open(&home).await;
            let grants = next.until("grants").await;
            let item = json!({"text":asked["command"],"scope":asked["session"]});
            assert_eq!(grants["items"], json!([item]));
            assert_eq!(next.until("tools").await, tools);
            // Codex takes a follow-up too, and can say so after the turn. Then nothing works any more.
            window.send("m2", "hold").await;
            window.until("delta").await;
            window.send("m3", "late").await;
            assert_eq!(window.until("done").await["status"], "completed");
            assert_eq!(window.until("said").await["id"], "m3");
            soon("the computer to sleep", || {
                let state = home.awake(Some("open")).1;
                state.starts_with("Nothing is running.").then_some(())
            });
            // What was allowed ends with its process.
            window.send("m4", "crash").await;
            assert_eq!(window.until("grants").await["items"], json!([]));
            assert_eq!(window.until("done").await["status"], "failed");
        }
    }
}
