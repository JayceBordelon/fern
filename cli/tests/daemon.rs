//! A real daemon, a real Orchestrator relay and stub clients, each its own process.
#![cfg(unix)]
use heldout::local::{Frames, Session};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    os::unix::{
        fs::{PermissionsExt, symlink},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    time::{Duration, Instant},
};

/// Names a session, takes the task and works until a file lets it finish or fail. A resumed one answers.
const CLAUDE: &str = r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
echo $$ >> "$HELDOUT_HOME/$HELDOUT_AGENT.pids"
printf '%s' "$HELDOUT_WORKER_TOKEN" > "$HELDOUT_HOME/$HELDOUT_AGENT.token"
printf '%s\n' "$*" > "$HELDOUT_HOME/$HELDOUT_AGENT.args"
echo '{"type":"system","subtype":"init","session_id":"s-'"$HELDOUT_AGENT"'"}'
IFS= read -r record || exit 2
: > "$HELDOUT_HOME/$HELDOUT_AGENT.read"
printf '{"isReplay":true,%s\n' "${record#?}"
for last; do [ "$last" = --resume ] && { echo '{"type":"result","result":"went on"}'; exit 0; }; done
while [ ! -f "$HELDOUT_HOME/go" ]; do
  # The daemon of a test is killed, so only the folder says that the test is over.
  [ -d "$HELDOUT_HOME" ] || exit 1
  [ -f "$HELDOUT_HOME/$HELDOUT_AGENT.fail" ] && { echo '{"type":"result","result":"no tests ran","is_error":true}'; exit 1; }
  /bin/sleep 0.02
done
echo '{"type":"result","result":"finished"}'
"#;

/// Holds sleep off on Linux. A Mac has the real `caffeinate`.
const INHIBIT: &str = r#"#!/bin/sh
echo $$ >> "$HELDOUT_HOME/inhibit.pids"
exec cat
"#;

/// The server is asked about a sign-in once a day, so this one never reaches the network.
const SIGNED_IN: &str =
    r#"{"email":"heldout@example.org","refresh_token":"r","checked_ms":4102444800000}"#;

struct Home {
    dir: tempfile::TempDir,
    ports: [u16; 2],
}

impl Home {
    fn new() -> Self {
        // The path of a private socket must stay short.
        let dir = tempfile::Builder::new()
            .prefix("heldout-")
            .tempdir()
            .unwrap();
        for (name, script) in [("claude", CLAUDE), ("systemd-inhibit", INHIBIT)] {
            let path = dir.path().join(name);
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let free = [(); 2].map(|()| TcpListener::bind("127.0.0.1:0").unwrap());
        let ports = free.map(|port| port.local_addr().unwrap().port());
        fs::write(dir.path().join("session.json"), SIGNED_IN).unwrap();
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
        let chat = r#"[ -n "$HELDOUT_AGENT" ] || [ "$1" = auth ] || exec "$HELDOUT_HOME/chat/claude" "$@""#;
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
        let who = [
            "-c",
            "user.name=Heldout",
            "-c",
            "user.email=heldout@example.org",
        ];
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

    fn heldout(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_heldout"));
        command
            .args(args)
            .env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", self.dir.path().display()),
            )
            .env("HOME", self.dir.path())
            .env("HELDOUT_HOME", self.dir.path())
            .env("HELDOUT_HTTP_PORT", self.ports[0].to_string())
            .env("HELDOUT_OTLP_PORT", self.ports[1].to_string())
            .current_dir(self.dir.path());
        command
    }

    fn daemon(&self) -> Process {
        self.started(self.heldout(&["daemon"]))
    }

    fn api(&self) -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .unix_socket(self.path("ipc/api.sock"))
            .build()
            .unwrap()
    }

    fn started(&self, mut daemon: Command) -> Process {
        let child = daemon.spawn().unwrap();
        let socket = self.dir.path().join("ipc/desktop.sock");
        // It takes connections a moment before it is private, and until then a client refuses it.
        soon("the daemon", || {
            let private = socket.metadata().ok()?.permissions().mode() & 0o077 == 0;
            let open = std::os::unix::net::UnixStream::connect(&socket).is_ok();
            (private && open).then_some(())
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
        let mut tasks = Vec::new();
        loop {
            let mut len = [0; 4];
            socket.read_exact(&mut len).unwrap();
            let mut frame = vec![0; u32::from_be_bytes(len) as usize];
            socket.read_exact(&mut frame).unwrap();
            let mut row: Value = serde_json::from_slice(&frame).unwrap();
            if let Some(task) = row.get_mut("task") {
                tasks.push(task.take());
            } else {
                if !tasks.is_empty() {
                    row["data"] = tasks.into();
                }
                return row;
            }
        }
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
        Self::relay(home.heldout(&["mcp", "--run", run]))
    }

    /// The tools of a running agent, over the relay its own client would start.
    fn agent(home: &Home, run: &str, id: &str) -> Self {
        let token = fs::read_to_string(home.path(&format!("{id}.token"))).unwrap();
        let mut command = home.heldout(&["mcp", "--run", run, "--agent", id]);
        command.env("HELDOUT_WORKER_TOKEN", token);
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

    /// Grades the only criterion of a finished task as passed.
    fn accept(&mut self, id: &str) {
        let grade = json!({"id":"C1","result":"pass","evidence":"seen"});
        let reply = self.call("task_grade", json!({"task":id,"grades":[grade]}));
        assert_eq!(reply["accepted"], true, "{reply}");
    }

    fn until(&mut self, id: &str, state: &str) -> Value {
        soon(&format!("{id} to be {state}"), || {
            Some(self.task(id)).filter(|task| task["state"] == state)
        })
    }
}

fn criteria() -> Value {
    json!([{"id":"C1","area":"tests","pass":"It is done.","check":"Look at it.",
        "basis":{"kind":"practice","text":"T8"}}])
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
    let task = |title: &str| {
        json!({"title":title,"prompt":title,"kind":"explore","model":"claude-sonnet-5-5",
            "criteria":criteria()})
    };
    let mut after = task("after both");
    after["after"] = json!(["#0"]);
    let tasks = json!({"tasks":[task("one"), task("two"), after]});
    lead.call("task_queue", tasks);
    let old = ["w1", "w2"].map(|agent| {
        soon("a session", || {
            let status = lead.call("worker_status", json!({"worker":agent}));
            // Without its task the client would end together with the daemon.
            let read = home.path(&format!("{agent}.read")).exists();
            (read && !status["session"].is_null()).then_some(())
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
    lead.accept("t1");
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

/// What the app does when its connection to the daemon ends, after each way a daemon can end.
#[tokio::test]
async fn the_app_starts_a_daemon_again_unless_the_user_stopped_it() {
    if env::var_os("TEST_HELDOUT_STOPPED").is_none() {
        let home = Home::new();
        let mut test = Command::new(env::current_exe().unwrap());
        let vars = home.heldout(&[]);
        test.env_clear();
        test.envs(
            vars.get_envs()
                .filter_map(|(name, value)| Some((name, value?))),
        );
        test.env("TEST_HELDOUT_STOPPED", "1");
        test.args([
            "--exact",
            "the_app_starts_a_daemon_again_unless_the_user_stopped_it",
        ]);
        let ended = test.output().unwrap();
        // The app's daemon is no child of the test.
        home.heldout(&["stop"]).output().unwrap();
        assert!(ended.status.success(), "{ended:?}");
        return;
    }
    heldout::configure_ports().unwrap();
    let home = heldout::state_dir();
    let engine = home.join("engine");
    let script = format!(
        "#!/bin/sh\necho $$ > {}\nexec {} \"$@\"\n",
        home.join("daemon.pid").display(),
        env!("CARGO_BIN_EXE_heldout")
    );
    fs::write(&engine, script).unwrap();
    fs::set_permissions(&engine, fs::Permissions::from_mode(0o700)).unwrap();
    // macOS checks a new program at its first start, which can take longer than the app waits.
    let checked = Command::new(&engine).arg("--version").status();
    assert!(checked.unwrap().success());
    let path = env::var_os("PATH").unwrap();
    // A busy computer can need more than one try.
    let start = async || {
        for _ in 0..3 {
            if let Ok(ready) = heldout::transport::ensure_desktop_daemon(&engine, &path).await {
                return ready;
            }
            if heldout::transport::stopped() {
                break;
            }
        }
        false
    };
    let stop = || {
        let url = format!("{}/stop", heldout::daemon_url());
        heldout::local::http()
            .post(url)
            .header("x-heldout-stop", "1")
            .header(
                "x-heldout-home",
                home.canonicalize().unwrap().to_str().unwrap(),
            )
    };
    // A daemon can answer on its port while its private API is out of reach.
    assert!(start().await);
    let api = home.join("ipc/api.sock");
    let hidden = home.join("ipc/hidden.sock");
    for stale in [false, true] {
        fs::rename(&api, &hidden).unwrap();
        if stale {
            drop(std::os::unix::net::UnixListener::bind(&api).unwrap());
            fs::set_permissions(&api, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let desktop = heldout::transport::ensure_desktop_daemon(&engine, &path)
            .await
            .unwrap_err();
        let cli = heldout::transport::stop().await.unwrap_err();
        fs::rename(&hidden, &api).unwrap();
        assert_eq!(desktop.to_string(), cli.to_string());
        assert!(desktop.to_string().contains("older Heldout"));
        assert!(desktop.to_string().contains("heldout stop"));
        assert!(heldout::local::ready().await);
    }
    for (end, again) in [
        ("killed", true),
        ("replaced by an update", true),
        ("stopped over HTTP", false),
        ("heldout stop", false),
        ("heldout stop, but it had crashed", false),
    ] {
        assert!(start().await, "before {end}");
        let session = Session::new(&home);
        let mut frames = session.open(&json!({"op":"open"})).await.unwrap();
        let kill = || {
            let pid = fs::read_to_string(home.join("daemon.pid")).unwrap();
            // SAFETY: this only sends a signal to the daemon that this test started.
            assert_eq!(unsafe { libc::kill(pid.trim().parse().unwrap(), 9) }, 0);
        };
        let heldout = || {
            let mut heldout = Command::new(env!("CARGO_BIN_EXE_heldout"));
            assert!(heldout.arg("stop").status().unwrap().success());
        };
        match end {
            "killed" => kill(),
            "replaced by an update" => {
                let idle = stop().header("x-heldout-if-idle", heldout::VERSION);
                idle.send().await.unwrap();
            }
            "stopped over HTTP" => {
                stop().send().await.unwrap();
            }
            "heldout stop" => heldout(),
            _ => {
                kill();
                heldout();
            }
        }
        while frames.next().await.is_some() {}
        // The last answers of a daemon on its way out do not count.
        while heldout::local::http()
            .get(format!("{}/health", heldout::daemon_url()))
            .send()
            .await
            .is_ok()
        {}
        if end == "killed" {
            assert!(api.exists(), "restart with a stale socket");
        }
        assert_eq!(start().await, again, "{end}");
        assert_eq!(heldout::transport::stopped(), !again, "{end}");
        heldout::transport::clear_stopped();
    }
}

/// The ports alone do not say whose daemon answers there.
#[tokio::test]
async fn only_the_daemon_of_its_own_folder_stops() {
    let (home, other) = (Home::new(), Home::new());
    let mut daemon = home.daemon();
    let [http, otlp] = home.ports.map(|port| port.to_string());
    let ports = [("HELDOUT_HTTP_PORT", &http), ("HELDOUT_OTLP_PORT", &otlp)];
    for args in [&["stop"][..], &["daemon", "stop"]] {
        let refused = other.heldout(args).envs(ports).output().unwrap();
        assert_eq!(refused.status.code(), Some(1), "{refused:?}");
        let error = String::from_utf8(refused.stderr).unwrap();
        let folder = other.dir.path().canonicalize().unwrap();
        assert!(error.contains(folder.to_str().unwrap()), "{error}");
        assert!(error.contains(&format!("port {http}")), "{error}");
        assert!(!other.path("stopped").exists() && !home.path("stopped").exists());
    }
    // An update of another folder leaves it alone as well.
    let update = home
        .api()
        .post(format!("http://127.0.0.1:{http}/stop"))
        .header("x-heldout-stop", "1")
        .header("x-heldout-if-idle", heldout::VERSION)
        .header("x-heldout-home", other.dir.path().to_str().unwrap());
    assert_eq!(update.send().await.unwrap().status(), 421);
    assert!(daemon.0.try_wait().unwrap().is_none());

    // The same folder under another name is the same folder.
    let link = other.path("link");
    symlink(home.dir.path(), &link).unwrap();
    let mut stop = home.heldout(&["stop"]);
    let stopped = stop.env("HELDOUT_HOME", &link).output().unwrap();
    assert!(stopped.status.success(), "{stopped:?}");
    assert!(daemon.0.wait().unwrap().success());
}

#[test]
fn a_daemon_that_starts_during_a_shutdown_waits_for_its_end() {
    let home = Home::new();
    // This client ignores SIGTERM, so the daemon ends it only after the whole grace period.
    let stubborn = CLAUDE.replacen('\n', "\n[ \"$1\" = auth ] || trap '' TERM\n", 1);
    fs::write(home.path("claude"), stubborn).unwrap();
    let mut old = home.daemon();
    let mut lead = Lead::connect(&home, "r");
    let task = json!({"title":"one","prompt":"one","kind":"explore","model":"claude-sonnet-5-5",
        "criteria":criteria()});
    lead.call("task_queue", json!({"tasks":[task]}));
    soon("a session", || {
        let status = lead.call("worker_status", json!({"worker":"w1"}));
        (!status["session"].is_null()).then_some(())
    });
    let stop = home.heldout(&["daemon", "stop"]).output().unwrap();
    assert!(stop.status.success(), "{stop:?}");
    assert!(old.0.try_wait().unwrap().is_none(), "the shutdown is over");

    let _new = Process(home.heldout(&["daemon"]).spawn().unwrap());
    soon("its port", || {
        std::net::TcpStream::connect(("127.0.0.1", home.ports[0])).ok()
    });
    // Whoever starts Heldout meanwhile gets the new daemon and no error.
    let mut client = home.heldout(&["tasks", "--run", "r"]);
    let client = client.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let health = format!("http://127.0.0.1:{}/health", home.ports[0]);
    // The private socket appears after the lock is free. Check the first health response.
    let answer = soon("the new daemon's health", || {
        let answer = Command::new("/usr/bin/curl")
            .arg("--unix-socket")
            .arg(home.path("ipc/api.sock"))
            .args(["-sf", &health])
            .output()
            .unwrap();
        answer.status.success().then_some(answer)
    });
    let ended = old.0.try_wait().unwrap();
    assert!(ended.is_some(), "two daemons use one database: {answer:?}");
    let list = client.unwrap().wait_with_output().unwrap();
    assert!(list.status.success(), "{list:?}");
    let task: Value = serde_json::from_slice(&list.stdout).unwrap();
    assert_eq!(task["state"], "cancelled", "{task}");
}

#[test]
fn sleep_waits_for_the_last_agent_but_not_for_a_killed_daemon() {
    let home = Home::new();
    let task = |title: &str| {
        json!({"title":title,"prompt":title,"kind":"explore","model":"claude-sonnet-5-5",
            "criteria":criteria()})
    };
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
        "kind":"explore","model":model,"effort":effort,"criteria":criteria()})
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
        .arg("--unix-socket")
        .arg(home.path("ipc/api.sock"))
        .args(["-sf", "-X", "POST", "-H", "x-heldout-refresh: 1"])
        .arg(format!("http://127.0.0.1:{}/usage/refresh", home.ports[0]))
        .output();
    assert!(refresh.unwrap().status.success());
    fs::write(home.path("w1.go"), "").unwrap();
    lead.until("t1", "done");
    lead.accept("t1");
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
    let mut agent = Lead::agent(&home, "r", "w4");
    assert!(agent.ask("routing_guide", json!({})).is_ok());
    let mut child = task("child", "claude-haiku-5-5", Value::Null);
    child.as_object_mut().unwrap().remove("criteria");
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
        Self::through(home.dir.path(), home).await
    }

    /// The daemon hears from whoever holds the socket in this folder.
    async fn through(socket: &Path, home: &Home) -> Self {
        let session = Session::new(socket);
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

    // The diff below an edit compares with the workspace from before the first message.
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
    let db = rusqlite::Connection::open(home.path("heldout.db")).unwrap();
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
        let mut reply = home.api().get(url).send().await.unwrap();
        // The stream stays open after it has sent what the store holds.
        let wait = Duration::from_millis(500);
        while let Ok(Ok(Some(part))) = tokio::time::timeout(wait, reply.chunk()).await {
            assert!(!String::from_utf8_lossy(&part).contains("CANARY"), "{path}");
        }
    }
}

#[tokio::test]
async fn a_daemon_goes_on_without_the_run_whose_shell_started_it() {
    let home = Home::with_chat();
    symlink(home.path("chat/claude"), home.path("agy")).unwrap();
    let shell = home.path("run");
    fs::create_dir_all(shell.join("tmp")).unwrap();
    let mut daemon = home.heldout(&["daemon"]);
    daemon.current_dir(&shell).env("HELDOUT_RUN", "gone");
    for name in ["TMPDIR", "CLAUDE_CODE_TMPDIR"] {
        daemon.env(name, shell.join("tmp"));
    }
    let _daemon = home.started(daemon);
    fs::remove_dir_all(&shell).unwrap();

    let mut window = Window::open(&home).await;
    let route = json!({"op":"route","model":"gemini-4-neon"});
    assert_eq!(window.call(route).await, Ok(json!({})));
    window.send("m1", "Hi").await;
    let done = window.until("done").await;
    assert_eq!(done["status"], "completed", "{done}");
    let task = json!({"title":"one","prompt":"one","kind":"explore","model":"claude-sonnet-5-5",
        "criteria":criteria()});
    fs::write(home.path("go"), "").unwrap();
    let mut lead = Lead::connect(&home, "r");
    lead.call("task_queue", json!({"tasks":[task]}));
    lead.until("t1", "done");
}

#[test]
fn a_daemon_outlives_the_folder_it_was_started_in() {
    let home = Home::new();
    let start = home.path("start");
    fs::create_dir(&start).unwrap();
    let mut daemon = home.heldout(&["daemon"]);
    daemon.current_dir(&start);
    let _daemon = home.started(daemon);
    fs::remove_dir(&start).unwrap();
    fs::write(home.path("go"), "").unwrap();
    let mut lead = Lead::connect(&home, "r");
    let task = json!({"title":"one","prompt":"one","kind":"explore","model":"claude-sonnet-5-5",
        "criteria":criteria()});
    lead.call("task_queue", json!({"tasks":[task]}));
    lead.until("t1", "done");
}

#[test]
fn a_relative_folder_for_heldout_is_the_one_where_the_daemon_was_started() {
    let home = Home::new();
    let relative = |args: &[&str]| {
        let mut command = home.heldout(args);
        command.env("HELDOUT_HOME", ".");
        command
    };
    let _daemon = home.started(relative(&["daemon"]));
    let mut lead = Lead::relay(relative(&["mcp", "--run", "r"]));
    assert_eq!(lead.call("task_list", json!({}))["tasks"], json!([]));
}

#[tokio::test]
async fn a_damaged_database_does_not_keep_the_session_from_opening() {
    let home = Home::with_chat();
    fs::write(home.path("heldout.db"), "no database".repeat(1000)).unwrap();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let note = window.rows()[0]["text"].as_str().unwrap();
    let aside = home.path("heldout.db.broken-1");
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
    // Without a sign-in no chat starts, neither here nor in a terminal.
    fs::remove_file(home.path("session.json")).unwrap();
    for op in ["send", "again", "resume"] {
        let refused = session.call(&json!({"op":op,"id":"m1","text":"!ls"})).await;
        assert_eq!(refused.unwrap_err()["code"], "signed_out", "{op}");
    }
    let relay = home.heldout(&["mcp", "--run", "r"]).output().unwrap();
    let said = String::from_utf8(relay.stderr).unwrap();
    assert!(said.contains("Sign in with Google first."), "{said}");
    fs::write(home.path("session.json"), SIGNED_IN).unwrap();
    drop(frames);

    let mut window = Window::open(&home).await;
    let route = |key: &str, value: &str| {
        let mut body = json!({"op":"route"});
        body[key] = value.into();
        body
    };
    let closed = window.call(json!({"op":"models"})).await.unwrap()["closed"].take();
    assert_eq!(closed["gpt-6.3-astra"], "Codex is not installed");
    assert_eq!(closed["claude-opus-5-6"], Value::Null);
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
        (switch("gpt-6.3-astra"), "invalid"),
        (json!({"op":"switch","now":true}), "gone"),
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

#[tokio::test]
async fn a_handoff_and_its_result_stay_until_the_user_sends_or_dismisses_it() {
    let home = Home::with_chat();
    // This Codex never answers.
    let codex = home.path("codex");
    let script = "#!/bin/sh\n[ $1 = --version ] && echo 2.1.354 || /bin/cat > /dev/null\n";
    fs::write(&codex, script).unwrap();
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o755)).unwrap();
    let _daemon = home.daemon();
    let ok = Ok(json!({}));
    // What a window hears about handoffs before its next turn ends, short.
    let heard = async |id: &str| {
        let mut window = Window::open(&home).await;
        window.send(id, "Hi").await;
        window.until("done").await;
        window.seen.retain(|event| event["type"] == "handoff");
        window.seen
    };
    let act = |request: &Value, action: &str| json!({"op":"handoff","request":request,"action":action,"client":"codex"});
    let mut window = Window::open(&home).await;
    window.send("m1", "connector").await;
    let ask = window.until("handoff").await;
    window.until("done").await;
    assert_eq!(heard("m2").await, std::slice::from_ref(&ask));

    // Codex never gets past the check, and a window that opens now shows the whole call.
    let request = &ask["request"];
    assert_eq!(window.call(act(request, "approve")).await, ok);
    while window.until("handoff").await["state"] != "checking" {}
    let mut checking = ask.clone();
    checking["state"] = "checking".into();
    checking["client"] = "codex".into();
    assert_eq!(heard("m3").await, [checking]);
    // The call can already have an effect, so neither an update nor /restart ends it.
    let update = home
        .api()
        .post(format!("http://127.0.0.1:{}/stop", home.ports[0]))
        .header("x-heldout-stop", "1")
        .header(
            "x-heldout-home",
            home.dir.path().canonicalize().unwrap().to_str().unwrap(),
        )
        .header("x-heldout-if-idle", heldout::VERSION);
    assert_eq!(update.send().await.unwrap().status(), 409);
    let refused = window.call(json!({"op":"restart"})).await.unwrap_err();
    assert_eq!(refused["message"], "A handoff is running. Stop it first.");

    // The end of the client's process ends the handoff, and says so.
    assert_eq!(window.call(json!({"op":"replace"})).await, ok);
    let first = window.until("handoff").await;
    let how = ["state", "status", "reason"].map(|key| first[key].as_str().unwrap());
    assert_eq!(how, ["done", "not_run", "stopped"]);

    // The result outlives every window and the next process, whose requests have other numbers.
    drop(window);
    for id in ["m4", "m5"] {
        assert_eq!(heard(id).await, std::slice::from_ref(&first));
    }
    let mut window = Window::open(&home).await;
    window.until("handoff").await;
    window.send("m6", "connector").await;
    let ask = window.until("handoff").await;
    assert_ne!(&ask["request"], request);
    window.until("done").await;
    assert_eq!(window.call(act(&ask["request"], "decline")).await, ok);
    let second = window.until("handoff").await;
    assert_eq!(second["reason"], "declined");
    assert_eq!(heard("m7").await, [first.clone(), second.clone()]);

    // An open request ends with its process too.
    window.send("m8", "connector").await;
    let third = window.until("handoff").await["request"].clone();
    window.until("done").await;
    assert_eq!(window.call(json!({"op":"replace"})).await, ok);
    let third_done = window.until("handoff").await;
    assert_eq!(
        (&third_done["request"], &third_done["reason"]),
        (&third, &json!("stopped"))
    );

    assert_eq!(window.call(act(&second["request"], "dismiss")).await, ok);
    assert_eq!(window.call(act(&third, "dismiss")).await, ok);
    window
        .send(first["id"].as_str().unwrap(), "Handoff update")
        .await;
    assert_eq!(heard("m9").await, [Value::Null; 0]);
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
    // Two are open in an editor. Saving the second does not let go of the first.
    for id in ["m2", "m3"] {
        assert_eq!(window.call(json!({"op":"edit","id":id})).await, ok);
    }
    waits(&mut window, &both, json!("editing")).await;
    let saved = json!({"op":"edit","id":"m3","text":"Saw 3"});
    assert_eq!(window.call(saved).await, ok);
    waits(&mut window, &both, json!("editing")).await;
    let cancel = json!({"op":"edit","id":"m2","cancel":true});
    assert_eq!(window.call(cancel).await, ok);
    waits(&mut window, &both, json!("approval")).await;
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

#[tokio::test]
async fn follow_ups_become_one_message_and_stay_if_the_model_fails() {
    let home = Home::with_chat();
    let daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    window.send("m1", "approve").await;
    window.until("resolved").await;
    let asked = window.until("approval").await;
    window.send("m2", "Saw two").await;
    window.send("m3", "Saw three").await;
    let both = json!({"op":"join","ids":["m2","m3"]});
    let state = async |window: &mut Window, state: &str| loop {
        let event = window.until("waiting").await;
        if event["join"]["state"] == state {
            return event;
        }
    };

    // The model cannot answer, so both stay as they are and the window gets the reason.
    fs::write(home.path("join-fails"), "").unwrap();
    assert_eq!(window.call(both.clone()).await, ok);
    let failed = state(&mut window, "failed").await;
    assert_eq!(failed["join"]["reason"], "Usage limit reached.");
    assert_eq!(failed["hold"], "approval");
    assert_eq!(failed["items"][1]["text"], "Saw three");
    fs::remove_file(home.path("join-fails")).unwrap();

    // It gets the two texts and nothing else. Meanwhile nothing goes out.
    fs::write(home.path("join-waits"), "").unwrap();
    assert_eq!(window.call(both.clone()).await, ok);
    assert_eq!(state(&mut window, "writing").await["hold"], "joining");
    let allow = json!({"op":"answer","request":asked["request"],"allow":true});
    assert_eq!(window.call(allow).await, ok);
    window.until("done").await;
    fs::remove_file(home.path("join-waits")).unwrap();
    let ready = state(&mut window, "ready").await;
    assert_eq!(ready["join"]["text"], "Saw two and Saw three");
    assert_eq!(ready["join"]["model"], "claude-haiku-5-5");
    let got = fs::read_to_string(home.path("joined.json")).unwrap();
    let got: Value = serde_json::from_str(&got).unwrap();
    let messages = json!([{"text":"Saw two","images":0,"corrects":null},
        {"text":"Saw three","images":0,"corrects":null}]);
    assert_eq!(got["messages"], messages);
    assert_eq!(got["files"], json!([]));
    let args: Vec<_> = got["args"].as_array().unwrap().iter().collect();
    let tools = args.iter().position(|arg| *arg == "--tools").unwrap();
    assert_eq!(args[tools + 1], "");

    // Its text goes out only once the user takes it.
    let take = json!({"op":"join","id":"j1","text":"Saw both"});
    assert_eq!(window.call(take).await, ok);
    let turn = window.until("turn").await;
    assert_eq!(
        (&turn["text"], &turn["joined"]),
        (&json!("Saw both"), &json!(2))
    );
    window.until("done").await;

    // A joined message outlives the daemon, and so does the way back.
    window.send("m4", "hold").await;
    window.until("delta").await;
    window.send("m5", "Saw five").await;
    waits(&mut window, &["m5 steering"], json!("steering")).await;
    window.send("m6", "Saw six").await;
    window.send("m7", "Saw seven").await;
    let join = json!({"op":"join","ids":["m6","m7"]});
    assert_eq!(window.call(join).await, ok);
    state(&mut window, "ready").await;
    let take = json!({"op":"join","id":"j2","text":"Saw both"});
    assert_eq!(window.call(take).await, ok);
    drop(daemon);
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let split = json!({"op":"split","id":"j2"});
    assert_eq!(window.call(split).await, ok);
    let items = ["m5 unconfirmed", "m6 queued", "m7 queued"];
    waits(&mut window, &items, json!("ended")).await;
}

/// The turns of the conversation: who began each one, and its messages.
/// A chat with a stand-in for every client, each signed in and with quota left.
fn with_clients() -> Home {
    let home = Home::with_chat();
    fs::write(home.path("chat/quota"), "").unwrap();
    let quota = r#"{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.75}]}]}}}"#;
    for (name, other) in [("codex", ""), ("agy", quota)] {
        symlink(home.path("chat/claude"), home.path("chat").join(name)).unwrap();
        let script = format!(
            "#!/bin/sh\ncase \"$*\" in\n  login*) exit 0 ;;\n  --version|*stream*|*app-server*) \
             exec \"$HELDOUT_HOME/chat/{name}\" \"$@\" ;;\nesac\necho '{other}'\n"
        );
        fs::write(home.path(name), script).unwrap();
        fs::set_permissions(home.path(name), fs::Permissions::from_mode(0o700)).unwrap();
    }
    home
}

fn switch(model: &str) -> Value {
    json!({"op":"switch","model":model})
}

/// Waits until the change of the model is at this step.
async fn at_step(window: &mut Window, step: Value) {
    while window.until("switching").await["state"] != step {}
}

/// An agent that waits, and the number of its question.
fn asks(home: &Home, run: &str, text: &str) -> Value {
    let question = json!({"kind":"question","text":text});
    Lead::agent(home, run, "w1").call("tell_parent", question)["seq"].clone()
}

#[tokio::test]
async fn another_model_takes_over_and_gets_every_message_once() {
    let home = with_clients();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    let run = window.first["run"].as_str().unwrap().to_owned();
    window.send("m1", "Hi").await;
    window.until("done").await;
    let mut lead = Lead::connect(&home, &run);
    let task = json!({"title":"Check","prompt":"Check","kind":"explore",
        "model":"claude-sonnet-5-5","criteria":criteria()});
    lead.call("task_queue", json!({"tasks":[task]}));
    soon("the token", || home.path("w1.token").exists().then_some(()));

    // The turn goes on, and what the user writes from now on is for the next model.
    fs::write(home.path("brief-waits"), "").unwrap();
    window.send("m2", "hold").await;
    window.until("delta").await;
    assert_eq!(window.call(switch("gemini-4-neon")).await, ok);
    at_step(&mut window, json!("waits")).await;
    window.send("m3", "First").await;
    window.send("m4", "Second").await;
    waits(&mut window, &["m3 queued", "m4 queued"], json!("switching")).await;
    for body in [
        switch("gpt-6.3-astra"),
        json!({"op":"route","effort":"low"}),
        json!({"op":"restart"}),
    ] {
        assert_eq!(
            window.call(body.clone()).await.unwrap_err()["code"],
            "busy",
            "{body}"
        );
    }
    let now = json!({"op":"switch","now":true});
    assert_eq!(window.call(now).await, ok);
    assert_eq!(window.until("done").await["status"], "interrupted");
    at_step(&mut window, json!("writes")).await;
    let asked = asks(&home, &run, "Which one?");
    fs::remove_file(home.path("brief-waits")).unwrap();

    let line = window.until("switch").await;
    let names = ["from", "to", "text"].map(|key| line[key].as_str().unwrap());
    let text = "The port is 90. The key is [key removed].";
    assert_eq!(names, ["claude-opus-5-6", "gemini-4-neon", text]);
    assert_eq!(line["why"], Value::Null);
    let mut from = Vec::new();
    for _ in 0..4 {
        let turn = window.until("turn").await;
        assert_eq!(turn["model"], "gemini-4-neon");
        from.push([turn["from"].clone(), turn["text"].clone()]);
        assert_eq!(window.until("done").await["status"], "completed");
    }
    let turns = [
        ["switch", ""],
        ["user", "First"],
        ["user", "Second"],
        ["agents", ""],
    ];
    assert_eq!(json!(from), json!(turns));
    let opening = fs::read_to_string(home.path("start.txt")).unwrap();
    assert!(opening.contains("Opus 5.6 led it until now."), "{opening}");
    assert!(
        opening.contains(text) && opening.contains("right after this one"),
        "{opening}"
    );

    // The agent never stopped, and nobody gets its question again.
    assert_eq!(lead.call("worker_wait", json!({"timeout_s":0})), json!([]));
    assert_eq!(lead.task("t1")["state"], "in_progress");
    let answer = json!({"worker":"w1","message":"The first","re":asked});
    lead.call("worker_send", answer);
    let route = json!({"op":"route","effort":"low"});
    assert_eq!(window.call(route).await, ok);

    // It is one chat, and nothing of the briefing request is in it.
    let window = Window::open(&home).await;
    assert_eq!(window.first["run"], run);
    assert_eq!(window.first["model"], "gemini-4-neon");
    let lines: Vec<_> = types(window.rows())
        .into_iter()
        .filter(|kind| *kind != "item")
        .collect();
    let expected = "turn done turn done switch turn done turn done turn done turn done";
    assert_eq!(lines.join(" "), expected);
    let rows = json!(window.rows()).to_string();
    assert_eq!(rows.matches("The port is 90.").count(), 1, "{rows}");
    assert!(!rows.contains("The user has chosen"), "{rows}");
}

#[tokio::test]
async fn the_next_model_starts_from_a_record_if_the_last_one_cannot_write() {
    let home = with_clients();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    let run = window.first["run"].as_str().unwrap().to_owned();
    window.send("m1", "Move the port to 90").await;
    window.until("done").await;
    let mut lead = Lead::connect(&home, &run);
    let task = json!({"title":"Check the port","prompt":"Check","kind":"explore",
        "model":"claude-sonnet-5-5","criteria":criteria()});
    lead.call("task_queue", json!({"tasks":[task]}));
    soon("the token", || home.path("w1.token").exists().then_some(()));
    let asked = asks(&home, &run, "Which host?");
    window.until("done").await;

    fs::write(home.path("brief-fails"), "").unwrap();
    assert_eq!(window.call(switch("gpt-6.3-astra")).await, ok);
    let line = window.until("switch").await;
    assert_eq!(line["why"], "Usage limit reached.");
    let text = line["text"].as_str().unwrap();
    for part in [
        "> Move the port to 90",
        "> Claude **fixture**",
        "- t1 · Check the port · Sonnet 5.5 · in progress · w1",
        &format!("- w1 (#{asked}): Which host?"),
    ] {
        assert!(text.contains(part), "{part} in {text}");
    }
    window.until("done").await;
    let opening = fs::read_to_string(home.path("start.txt")).unwrap();
    assert!(
        opening.contains("It could not write a briefing") && opening.contains(text),
        "{opening}"
    );

    // The user does not have to wait for it either.
    fs::remove_file(home.path("brief-fails")).unwrap();
    fs::write(home.path("brief-waits"), "").unwrap();
    assert_eq!(window.call(switch("claude-opus-5-6")).await, ok);
    at_step(&mut window, json!("writes")).await;
    let now = json!({"op":"switch","now":true});
    assert_eq!(window.call(now).await, ok);
    let line = window.until("switch").await;
    assert_eq!(line["why"], "You skipped the briefing.");
    assert!(
        line["text"]
            .as_str()
            .unwrap()
            .contains("## The briefing that"),
        "{line}"
    );
    assert_eq!(window.until("done").await["status"], "completed");
}

#[tokio::test]
async fn a_model_that_cannot_start_leaves_the_chat_to_the_one_before() {
    let home = with_clients();
    let _daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    window.send("m1", "Hi").await;
    window.until("done").await;

    fs::write(home.path("start-fails"), "").unwrap();
    fs::write(home.path("brief-waits"), "").unwrap();
    assert_eq!(window.call(switch("gpt-6.3-astra")).await, ok);
    window.send("m2", "resumed").await;
    fs::remove_file(home.path("brief-waits")).unwrap();
    let note = window.until("note").await;
    let text =
        "Astra 6.3 could not take over: Usage limit reached. Opus 5.6 still leads this chat.";
    assert!(note["text"].as_str().unwrap().ends_with(text), "{note}");
    waits(&mut window, &["m2 queued"], json!("failed")).await;
    let starts = fs::read_to_string(home.path("start.txt")).unwrap();
    assert_eq!(starts.matches("</heldout>").count(), 2, "{starts}");
    // The model before has its session, with everything in it.
    assert_eq!(window.call(json!({"op":"resume"})).await, ok);
    assert_eq!(window.until("turn").await["model"], "claude-opus-5-6");
    assert_eq!(window.until("done").await["status"], "completed");

    // So it does if the user takes the change back.
    fs::write(home.path("brief-waits"), "").unwrap();
    assert_eq!(window.call(switch("gpt-6.3-astra")).await, ok);
    at_step(&mut window, json!("writes")).await;
    window.send("m3", "resumed").await;
    let cancel = json!({"op":"switch","cancel":true});
    assert_eq!(window.call(cancel).await, ok);
    assert_eq!(window.until("turn").await["id"], "m3");
    assert_eq!(window.until("done").await["status"], "completed");

    // What cannot start now is refused at once, with the reason.
    let refused = window.call(switch("gemini-4-argon")).await.unwrap_err();
    assert!(
        refused["message"]
            .as_str()
            .unwrap()
            .contains("cannot start now"),
        "{refused}"
    );
}

#[tokio::test]
async fn a_restart_during_a_change_of_the_model_leaves_the_one_before() {
    for (step, file) in [("writes", "brief-waits"), ("starts", "start-waits")] {
        let home = with_clients();
        let daemon = home.daemon();
        let mut window = Window::open(&home).await;
        let ok = Ok(json!({}));
        window.send("m1", "Hi").await;
        window.until("done").await;
        fs::write(home.path(file), "").unwrap();
        assert_eq!(window.call(switch("gpt-6.3-astra")).await, ok);
        at_step(&mut window, json!(step)).await;
        window.send("m2", "resumed").await;
        drop(daemon);
        fs::remove_file(home.path(file)).unwrap();

        let _daemon = home.daemon();
        let mut window = Window::open(&home).await;
        assert_eq!(window.first["model"], "claude-opus-5-6", "{step}");
        let note = window.rows().last().unwrap()["text"].clone();
        let text =
            "The daemon restarted before Astra 6.3 took over. Opus 5.6 still leads this chat.";
        assert_eq!(note, text);
        waits(&mut window, &["m2 queued"], json!("ended")).await;
        assert_eq!(window.call(json!({"op":"resume"})).await, ok);
        assert_eq!(window.until("turn").await["model"], "claude-opus-5-6");
        assert_eq!(window.until("done").await["status"], "completed", "{step}");
        let rows = Window::open(&home).await;
        assert!(!types(rows.rows()).contains(&"switch"), "{step}");
    }
}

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
    let task = json!({"title":"Check","prompt":"Check","kind":"explore",
        "model":"claude-sonnet-5-5","criteria":criteria()});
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

/// What a viewer of this run hears until it hears `last`.
async fn hears(viewer: &mut reqwest::Response, last: &str) -> String {
    let mut heard = String::new();
    while !heard.contains(last) {
        let part = tokio::time::timeout(Duration::from_secs(10), viewer.chunk()).await;
        let Ok(Ok(Some(part))) = part else {
            panic!("never heard {last}, but {heard}");
        };
        heard.push_str(&String::from_utf8_lossy(&part));
    }
    heard
}

#[tokio::test]
async fn a_question_stops_waiting_on_the_user_once_the_orchestrator_has_a_reply() {
    // Antigravity takes no follow-up, so the reply opens the next turn.
    for (model, work) in [
        ("claude-opus-5-6", "steer"),
        ("gpt-6.3-astra", "hold"),
        ("gemini-4-neon", "hold"),
    ] {
        let home = Home::with_chat();
        for other in ["codex", "agy"] {
            symlink(home.path("chat/claude"), home.path(other)).unwrap();
        }
        let _daemon = home.daemon();
        let mut window = Window::open(&home).await;
        let ok = Ok(json!({}));
        let route = json!({"op":"route","model":model});
        assert_eq!(window.call(route).await, ok);
        let run = window.first["run"].as_str().unwrap().to_owned();
        let mut lead = Lead::connect(&home, &run);
        let task = json!({"title":"Check","prompt":"Check","kind":"explore",
            "model":"claude-sonnet-5-5","criteria":criteria()});
        lead.call("task_queue", json!({"tasks":[task]}));
        soon("the token", || home.path("w1.token").exists().then_some(()));
        let question = json!({"kind":"question","text":"Which one?"});
        let asked = Lead::agent(&home, &run, "w1").call("tell_parent", question)["seq"].clone();
        lead.call("worker_wait", json!({"timeout_s":0}));
        let refer = json!({"agent":"w1","seq":asked});
        lead.call("refer_to_user", refer.clone());

        let url = format!("http://127.0.0.1:{}/stream?run={run}", home.ports[0]);
        let mut viewer = home.api().get(&url).send().await.unwrap();
        let (marked, question) = (r#""referred":true"#, r#""kind":"question""#);
        hears(&mut viewer, marked).await;
        window.send("m1", "Saw the first").await;
        let row = hears(&mut viewer, question).await;
        assert!(!row.contains(marked), "{model}: {row}");
        window.until("done").await;

        // The Orchestrator marks it once more, and this time the reply comes while a turn runs.
        window.send("m2", work).await;
        if work == "hold" {
            window.until("delta").await;
        }
        lead.call("refer_to_user", refer);
        hears(&mut viewer, marked).await;
        window.send("m3", "more").await;
        if model == "gemini-4-neon" {
            waits(&mut window, &["m3 queued"], json!("busy")).await;
            assert_eq!(window.call(json!({"op":"stop"})).await, ok);
            waits(&mut window, &["m3 queued"], json!("stopped")).await;
            assert_eq!(window.call(json!({"op":"resume"})).await, ok);
        }
        let row = hears(&mut viewer, question).await;
        assert!(!row.contains(marked), "{model}: {row}");

        // A window that opens later sees neither the card nor the note, and the agent still waits.
        let mut late = home.api().get(&url).send().await.unwrap();
        let replay = hears(&mut late, question).await;
        assert!(!replay.contains(marked), "{model}: {replay}");
        let later = Window::open(&home).await;
        let said = later.rows().into_iter().filter(|r| !r["images"].is_null());
        let said: Vec<_> = said.map(|r| r["text"].as_str().unwrap()).collect();
        assert_eq!(said, ["Saw the first", work, "more"], "{model}");
        let answer = json!({"worker":"w1","message":"The first","re":asked});
        lead.call("worker_send", answer);
    }
}

#[tokio::test]
async fn the_queue_goes_on_while_the_client_of_the_session_is_idle() {
    const PAUSED: [&str; 2] = [r#""paused":"No"#, r#""reason":"Paused""#];
    let home = Home::with_chat();
    symlink(home.path("chat/claude"), home.path("agy")).unwrap();
    // One agent at a time, so that a task still waits when the daemon ends.
    fs::write(home.path("config.json"), r#"{"limits":{"running":1}}"#).unwrap();
    let daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    let route = json!({"op":"route","model":"gemini-4-neon"});
    assert_eq!(window.call(route).await, ok);
    let run = window.first["run"].as_str().unwrap().to_owned();
    let watch = || {
        let url = format!("http://127.0.0.1:{}/stream?run={run}", home.ports[0]);
        async { home.api().get(url).send().await.unwrap() }
    };
    let state = |id: &str, state: &str| {
        soon(&format!("{id} to be {state}"), || {
            let tasks = home.local(json!({"area":"tasks","run":run}))["data"].take();
            let mut tasks = tasks.as_array()?.iter();
            let task = tasks.find(|t| t["task_id"] == id)?;
            (task["state"] == state).then(|| task.clone())
        })
    };
    let task = |title: &str| {
        json!({"title":title,"prompt":title,"kind":"explore","model":"claude-sonnet-5-5",
            "criteria":criteria()})
    };

    // The process of Antigravity ends with each turn, and its relay with it.
    window.send("m1", "Hi").await;
    window.until("done").await;
    let mut lead = Lead::connect(&home, &run);
    lead.call("task_queue", json!({"tasks":[task("parent")]}));
    lead.until("t1", "in_progress");
    drop(lead);
    let scratch = home
        .path("Heldout/workspace/runs")
        .join(&run)
        .join("tmp/notes");
    fs::write(&scratch, "").unwrap();
    let mut viewer = watch().await;
    soon("the token", || home.path("w1.token").exists().then_some(()));
    let mut child = task("child");
    child.as_object_mut().unwrap().remove("criteria");
    Lead::agent(&home, &run, "w1").call("task_queue", json!({"tasks":[child]}));
    fs::write(home.path("go"), "").unwrap();
    // The parent goes on with the result, and the Orchestrator hears of it.
    let turn = window.until("turn").await;
    assert_eq!(turn["cause"][0]["from"], "w1", "{turn}");
    window.until("done").await;
    assert_eq!(state("t2", "done")["created_by"], "w1");
    assert_eq!(state("t1", "done")["result"], "went on");
    let heard = hears(&mut viewer, "went on").await;
    assert!(!PAUSED.iter().any(|text| heard.contains(text)), "{heard}");
    assert!(scratch.exists(), "agents still share it");

    // The next daemon starts nothing before the user is back.
    fs::remove_file(home.path("go")).unwrap();
    let mut lead = Lead::connect(&home, &run);
    lead.call("task_queue", json!({"tasks":[task("cut"), task("next")]}));
    lead.until("t3", "in_progress");
    drop(daemon);
    drop(lead);
    let _daemon = home.daemon();
    let window = Window::open(&home).await;
    let mut viewer = watch().await;
    let heard = hears(&mut viewer, PAUSED[0]).await;
    assert!(!heard.contains(r#""paused":null"#), "{heard}");
    assert_eq!(state("t4", "queued")["reason"], "Paused");
    window.send("m2", "Hi").await;
    hears(&mut viewer, r#""paused":null"#).await;
    state("t4", "in_progress");
    fs::write(home.path("go"), "").unwrap();
    state("t4", "done");

    // Nobody leads the run of a closed session.
    let mut viewer = watch().await;
    hears(&mut viewer, r#""paused":null"#).await;
    let start = Instant::now();
    while let Err(busy) = window.call(json!({"op":"restart"})).await {
        assert_eq!(busy["code"], "busy", "{busy}");
        assert!(start.elapsed() < Duration::from_secs(10), "{busy}");
    }
    hears(&mut viewer, PAUSED[0]).await;
    soon("the end of its files", || (!scratch.exists()).then_some(()));
}

#[tokio::test]
async fn the_session_goes_on_after_its_client_its_session_file_or_the_daemon_is_gone() {
    // Each stand-in works on the text until it gets an answer or is stopped.
    let clients = [
        ("claude", "claude-opus-5-6", "hold", "delta", "Claude Code"),
        ("codex", "gpt-6.3-astra", "approve", "approval", "Codex"),
        ("agy", "gemini-4-neon", "hold", "delta", "Antigravity"),
    ];
    for (client, model, work, working, name) in clients {
        let home = Home::with_chat();
        let stub = fs::read_link(home.path("chat/claude")).unwrap();
        for other in ["codex", "agy"] {
            symlink(&stub, home.path(other)).unwrap();
        }
        let mut daemon = home.daemon();
        let mut window = Window::open(&home).await;
        let ok = Ok(json!({}));
        let folder = home.path("atlas");
        fs::create_dir(&folder).unwrap();
        let route = json!({"op":"route","model":model,"workspace":folder});
        assert_eq!(window.call(route).await, ok, "{client}");
        let db = rusqlite::Connection::open(home.path("heldout.db")).unwrap();
        let process = || -> i32 {
            let state = "SELECT state ->> '$.process[0]' FROM sessions";
            db.query_row(state, [], |row| row.get(0)).unwrap()
        };

        // The client is killed from outside, or the user restarts it.
        window.send("m1", work).await;
        window.until(working).await;
        window.send("w1", "Saw it").await;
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
        // What waited stays until the user decides.
        while waiting(&mut window).await.1 != json!("failed") {}
        let remove = json!({"op":"remove","id":"w1"});
        assert_eq!(window.call(remove).await, ok);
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
            trouble["message"].as_str().unwrap().contains("atlas"),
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
    let snapshot = format!("refs/heldout/{run}");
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

    // Claude Code never reported the end of this subagent, which is no agent of Heldout.
    let start = json!({"hook_event_name":"SubagentStart","session_id":"s","agent_id":"a1",
        "agent_type":"Explore"});
    let mut hook = home.heldout(&["hook", "--run", &run]);
    let mut hook = hook.stdin(Stdio::piped()).spawn().unwrap();
    write!(hook.stdin.take().unwrap(), "{start}").unwrap();
    assert!(hook.wait().unwrap().success());
    let db = rusqlite::Connection::open(home.path("heldout.db")).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    let count = |rows: &str| -> i64 {
        let count = format!("SELECT count(*) FROM {rows} = ?1");
        db.query_row(&count, [&run], |row| row.get(0)).unwrap()
    };
    assert_eq!(count("agents WHERE run_id"), 2);

    let mut lead = Lead::connect(&home, &run);
    let task = |title: &str| {
        json!({"title":title,"prompt":title,"kind":"implement","model":"claude-sonnet-5-5",
            "criteria":criteria()})
    };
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
    // The older one arrives last.
    for (number, text) in [(2, "Half a sent"), (1, "Half")] {
        let draft = json!({"op":"draft","text":text,"number":number});
        assert_eq!(window.call(draft).await, ok);
    }
    let process: i32 = db
        .query_row("SELECT state ->> '$.process[0]' FROM sessions", [], |row| {
            row.get(0)
        })
        .unwrap();
    // Agent View has an Orchestrator and a run of its own, beside the session and not in its way.
    let view = "r00000000000000000000000000000001";
    let mut beside = Lead::connect(&home, view);
    assert_eq!(beside.call("task_list", json!({}))["tasks"], json!([]));
    assert_eq!(restart(&window).await, ok);

    let next = window.until("session").await;
    assert_ne!(next["run"], *run);
    assert_eq!(beside.call("task_list", json!({}))["tasks"], json!([]));
    drop(beside);
    let view = home.path(&format!("workspace/runs/{view}/tmp"));
    soon("its folder to be empty", || (!view.exists()).then_some(()));
    let runs: i64 = db
        .query_row("SELECT count(*) FROM sessions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(runs, 2, "the old session and the new one");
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
    assert_eq!(home.git(&["for-each-ref", "refs/heldout"]), "");
    soon("the computer to sleep", || {
        let state = home.awake(Some("open")).1;
        state.starts_with("Nothing is running.").then_some(())
    });
    let closed =
        "sessions JOIN session_log USING (run) WHERE closed_ms > 0 AND type = 'turn' AND run";
    assert!(count(closed) > 1);

    assert_eq!(lead.task("t3")["state"], "cancelled");

    // Only the closed session holds a message so far, and it can be read.
    let chats = window.call(json!({"op":"chats"})).await.unwrap()["chats"].take();
    let chats = chats.as_array().unwrap();
    assert_eq!(chats.len(), 1, "{chats:?}");
    assert_eq!(
        (&chats[0]["run"], &chats[0]["title"], &chats[0]["workspace"]),
        (&json!(run), &json!("hold"), &window.first["workspace"])
    );
    assert!(chats[0]["closed_ms"].as_i64() >= chats[0]["at_ms"].as_i64());
    let page = window.call(json!({"op":"page","run":run})).await.unwrap();
    assert_eq!(page["rows"][0]["text"], "hold");

    // With `cancel`, nothing has to be finished before.
    let run = next["run"].as_str().unwrap().to_owned();
    fs::remove_file(home.path("go")).unwrap();
    let mut lead = Lead::connect(&home, &run);
    lead.call(
        "task_queue",
        json!({"tasks":[task("First"), task("Second"), task("Third")]}),
    );
    for id in ["t1", "t2"] {
        lead.until(id, "in_progress");
    }
    assert_eq!(refused(&window).await[0], "agents");
    assert_eq!(window.call(json!({"op":"restart","cancel":true})).await, ok);
    assert_ne!(window.until("session").await["run"], *run);
    for id in ["t1", "t2", "t3"] {
        assert_eq!(lead.task(id)["state"], "cancelled");
    }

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
    assert!(
        text.contains("stays in heldout.db for 30 more days"),
        "{text}"
    );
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

/// Asks again after the client was replaced and after a restart, and answers each earlier request late.
/// `count` is how many requests come before one stays open.
async fn answers_late(model: &str, text: &str, kind: &str, count: usize) {
    let home = Home::with_chat();
    let stub = fs::read_link(home.path("chat/claude")).unwrap();
    symlink(stub, home.path("codex")).unwrap();
    let mut daemon = home.daemon();
    let mut window = Window::open(&home).await;
    let ok = Ok(json!({}));
    let route = json!({"op":"route","model":model});
    assert_eq!(window.call(route).await, ok, "{text}");
    let answer = |request: &Value| match kind {
        "handoff" => json!({"op":"handoff","request":request,"action":"decline"}),
        _ => json!({"op":"answer","request":request,"allow":true,"choice":"session"}),
    };
    let closed = json!({"code":"gone","message":"This request has closed."});
    let mut old = Vec::new();
    for round in 0..3 {
        window.send(&format!("m{round}"), text).await;
        let mut asked = Value::Null;
        for _ in 0..count {
            asked = window.until(kind).await["request"].take();
        }
        for late in &old {
            let refused = window.call(answer(late)).await;
            assert_eq!(refused, Err(closed.clone()), "{text}, round {round}");
        }
        match round {
            0 => assert_eq!(window.call(json!({"op":"replace"})).await, ok),
            1 => {
                drop((window, daemon));
                daemon = home.daemon();
                window = Window::open(&home).await;
            }
            _ => assert_eq!(window.call(answer(&asked)).await, ok, "{text}"),
        }
        old.push(asked);
    }
}

#[tokio::test]
async fn an_answer_reaches_only_the_request_it_was_given_for() {
    let mut cases = tokio::task::JoinSet::new();
    for (model, text, kind, count) in [
        ("claude-opus-5-6", "approve", "approval", 2),
        ("claude-opus-5-6", "questions", "questions", 2),
        ("claude-opus-5-6", "connector", "handoff", 1),
        ("gpt-6.3-astra", "one line", "approval", 1),
    ] {
        cases.spawn(answers_late(model, text, kind, count));
    }
    cases.join_all().await;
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
        assert_eq!(tools["servers"]["servers"][0]["name"], "heldout", "{tools}");
        if client == "codex" {
            // The list of tools can come after it.
            let early = window.seen.iter().find(|e| e["type"] == "approval");
            let asked = match early.cloned() {
                Some(asked) => asked,
                None => window.until("approval").await,
            };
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
            // Codex takes a follow-up too, and can acknowledge it after the turn. Then nothing works any more.
            window.send("m2", "hold").await;
            window.until("delta").await;
            window.send("m3", "late").await;
            assert_eq!(window.until("said").await["id"], "m3");
            assert_eq!(window.until("done").await["status"], "completed");
            soon("the computer to sleep", || {
                let state = home.awake(Some("open")).1;
                state.starts_with("Nothing is running.").then_some(())
            });
            // One that Codex acknowledged but did not read before Stop is not lost.
            window.send("m5", "hold").await;
            window.until("delta").await;
            window.send("m6", "unread").await;
            waits(&mut window, &["m6 steering"], json!("steering")).await;
            assert_eq!(window.call(json!({"op":"stop"})).await, ok);
            waits(&mut window, &["m6 queued"], json!("stopped")).await;
            assert_eq!(window.until("done").await["status"], "interrupted");
            assert_eq!(window.call(json!({"op":"remove","id":"m6"})).await, ok);
            // What was allowed ends with its process.
            window.send("m4", "crash").await;
            assert_eq!(window.until("grants").await["items"], json!([]));
            assert_eq!(window.until("done").await["status"], "failed");
        }
    }
}

/// The program of the app beside the one of its daemon, as in the release. It is a copy of this test,
/// which passes everything on to the daemon.
struct App {
    socket: PathBuf,
    _program: Process,
}

const BESIDE: &str = "bin/heldout-desktop";

impl Home {
    /// With programs that a command can run, and a shell file that alone names their folder.
    fn with_app() -> Self {
        let home = Self::with_chat();
        fs::create_dir(home.path("bin")).unwrap();
        fs::copy(env!("CARGO_BIN_EXE_heldout"), home.path("bin/heldout")).unwrap();
        fs::copy(env::current_exe().unwrap(), home.path(BESIDE)).unwrap();
        fs::create_dir(home.path("tools")).unwrap();
        let rc = format!(
            "echo Welcome back\nPATH=\"$PATH:{}/tools\"\n",
            home.dir.path().display()
        );
        for name in [".zshrc", ".bashrc", ".bash_profile"] {
            fs::write(home.path(name), &rc).unwrap();
        }
        home
    }

    /// The short PATH of an app that starts from the Finder, and the user's own shell.
    fn app_daemon(&self) -> Process {
        let own = self.heldout(&["daemon"]);
        let mut daemon = Command::new(self.path("bin/heldout"));
        let shells = ["/bin/zsh", "/bin/bash"];
        let shell = shells.iter().find(|shell| Path::new(shell).exists());
        daemon
            .arg("daemon")
            .env_clear()
            .envs(
                own.get_envs()
                    .filter_map(|(key, value)| Some((key, value?))),
            )
            .env("SHELL", shell.unwrap())
            .current_dir(self.dir.path());
        self.started(daemon)
    }

    fn app(&self, name: &str, mut command: Command) -> App {
        let folder = self.path(name);
        let program = command
            .args(["--exact", "passes_everything_on", "--ignored"])
            .env("HELDOUT_TEST_WINDOW", &folder)
            .env("HELDOUT_TEST_DAEMON", self.path("ipc/desktop.sock"))
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let program = Process(program);
        let socket = folder.join("ipc/desktop.sock");
        soon("the app", || UnixStream::connect(&socket).ok());
        App {
            socket: folder,
            _program: program,
        }
    }
}

#[test]
#[ignore = "The program of the app in the tests of commands."]
fn passes_everything_on() {
    let folder = PathBuf::from(env::var_os("HELDOUT_TEST_WINDOW").unwrap()).join("ipc");
    let daemon = env::var_os("HELDOUT_TEST_DAEMON").unwrap();
    fs::create_dir_all(&folder).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
    // Nobody else ends the one that an agent started.
    let own = folder.clone();
    std::thread::spawn(move || {
        while own.exists() {
            std::thread::sleep(Duration::from_millis(100));
        }
        std::process::exit(0);
    });
    // A socket gets its rights a moment after its name.
    let listener = UnixListener::bind(folder.join("new")).unwrap();
    fs::set_permissions(folder.join("new"), fs::Permissions::from_mode(0o600)).unwrap();
    fs::rename(folder.join("new"), folder.join("desktop.sock")).unwrap();
    for window in listener.incoming() {
        let window = window.unwrap();
        // The daemon can be between two starts.
        let Ok(daemon) = UnixStream::connect(&daemon) else {
            continue;
        };
        let ends = [(&window, &daemon), (&daemon, &window)];
        for (from, to) in ends.map(|(a, b)| (a.try_clone().unwrap(), b.try_clone().unwrap())) {
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut &from, &mut &to);
                let _ = to.shutdown(std::net::Shutdown::Write);
            });
        }
    }
}

fn command(id: &str, text: &str) -> Value {
    json!({"op":"command","id":id,"text":text})
}

/// The rows of commands in what a window shows after it opened.
fn commands(window: &Window) -> Vec<Value> {
    let rows = window.rows().into_iter();
    rows.filter(|row| row["type"] == "command")
        .cloned()
        .collect()
}

/// Waits until the command is over.
async fn over(window: &mut Window) -> Value {
    loop {
        let row = window.until("command").await;
        if !matches!(row["status"].as_str(), Some("running" | "stopping")) {
            return row;
        }
    }
}

/// Everything the running command printed so far, up to these words.
async fn prints(window: &mut Window, words: &str) -> String {
    let mut all = String::new();
    while !all.contains(words) {
        all += window.until("output").await["text"].as_str().unwrap();
    }
    all
}

#[tokio::test]
async fn only_the_window_of_the_app_starts_a_command() {
    let home = Home::with_app();
    let _daemon = home.app_daemon();
    let ran = home.path("ran");
    let touch = format!("!touch {}", ran.display());

    // Any process of the user can open the socket. This test is one of them.
    let mut other = Window::open(&home).await;
    for body in [command("c1", &touch), json!({"op":"draft","text":touch})] {
        assert_eq!(other.call(body).await.unwrap_err()["code"], "window");
    }
    // A message is only a message, whoever sent it and however it starts.
    other.send("m1", &touch).await;
    assert_eq!(other.until("turn").await["text"], touch.as_str());
    other.until("done").await;

    // An agent in a sandbox could start a copy of the app.
    let sandbox: &[&str] = match cfg!(target_os = "macos") {
        true => &["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"],
        false => &["setpriv", "--no-new-privs"],
    };
    let mut confined = Command::new(sandbox[0]);
    confined.args(&sandbox[1..]).arg(home.path(BESIDE));
    let confined = home.app("s", confined);
    let window = Window::through(&confined.socket, &home).await;
    let refused = window.call(command("c2", &touch)).await.unwrap_err();
    assert_eq!(refused["code"], "window");

    // An agent without a sandbox starts the program of the app itself.
    let app = format!(
        "[ -z \"$HELDOUT_AGENT\" ] || HELDOUT_TEST_WINDOW=\"$HELDOUT_HOME/w\" HELDOUT_TEST_DAEMON=\"$HELDOUT_HOME/ipc/desktop.sock\" \\
        \"$HELDOUT_HOME/{BESIDE}\" --exact passes_everything_on --ignored > /dev/null 2>&1 < /dev/null &"
    );
    let script = fs::read_to_string(home.path("claude")).unwrap();
    fs::write(
        home.path("claude"),
        script.replacen('\n', &format!("\n{app}\n"), 1),
    )
    .unwrap();
    let mut lead = Lead::connect(&home, "r");
    let task = json!({"title":"one","prompt":"one","kind":"explore","model":"claude-sonnet-5-5",
        "criteria":criteria()});
    lead.call("task_queue", json!({"tasks":[task]}));
    soon("the agent", || home.path("w1.read").exists().then_some(()));
    let copy = home.path("w/ipc/desktop.sock");
    soon("its copy of the app", || UnixStream::connect(&copy).ok());
    let copy = Session::new(&home.path("w"));
    let refused = copy.call(&command("c3", &touch)).await.unwrap_err();
    assert!(
        refused["message"].as_str().unwrap().starts_with("An agent"),
        "{refused}"
    );
    // It has its tools and the port.
    let mut agent = Lead::agent(&home, "r", "w1");
    for name in ["command", "session"] {
        assert!(agent.ask(name, command("c3", &touch)).is_err(), "{name}");
    }
    let http = home.api();
    for path in ["command", "session", "hook", "mcp", "message"] {
        let url = format!("http://127.0.0.1:{}/{path}", home.ports[0]);
        let mut body = command("c4", &touch);
        body["area"] = "session".into();
        let reply = http.post(url).json(&body).send().await.unwrap();
        assert!(!reply.status().is_success(), "{path}: {}", reply.status());
    }
    assert!(!ran.exists());
    fs::write(home.path("go"), "").unwrap();

    let app = home.app("a", Command::new(home.path(BESIDE)));
    let mut window = Window::through(&app.socket, &home).await;
    assert_eq!(commands(&window), Vec::<Value>::new());
    assert_eq!(window.call(command("c5", &touch)).await, Ok(json!({})));
    assert_eq!(over(&mut window).await["code"], 0);
    assert!(ran.exists());
}

#[tokio::test]
async fn a_command_runs_like_in_the_terminal_of_the_user_and_stays_in_the_chat() {
    let home = Home::with_app();
    let tool = home.path("tools/greet");
    fs::write(&tool, "#!/bin/sh\necho \"hello from $PWD\"\n").unwrap();
    fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
    let daemon = home.app_daemon();
    let app = home.app("a", Command::new(home.path(BESIDE)));
    let mut window = Window::through(&app.socket, &home).await;
    let folder = home.dir.path().canonicalize().unwrap();
    let folder = folder.display();

    // With and without a blank, and only the first character counts.
    for (id, text) in [("c1", "!greet"), ("c2", "! greet")] {
        assert_eq!(window.call(command(id, text)).await, Ok(json!({})));
        let row = over(&mut window).await;
        let shown = [
            &row["command"],
            &row["output"],
            &row["code"],
            &row["status"],
        ];
        assert_eq!(
            json!(shown),
            json!(["greet", format!("hello from {folder}\n"), 0, "ended"])
        );
        window.until("done").await;
    }
    for text in ["!", "!  \n", "", " !greet", "greet", "> !greet"] {
        let refused = window.call(command("c3", text)).await.unwrap_err();
        assert_eq!(refused["code"], "invalid", "{text:?}");
    }

    // The link is there while the command waits, also in a window that opens later. A question gets
    // no answer, and what goes to both outputs keeps its order.
    fs::write(home.path("wait"), "").unwrap();
    let script = "!echo https://example.org/device\nwhile [ -f wait ]; do sleep 0.05; done\n\
        read name || echo nobody >&2\necho out; echo err >&2; echo out; (exit 3)";
    assert_eq!(window.call(command("c4", script)).await, Ok(json!({})));
    prints(&mut window, "https://example.org/device\n").await;
    drop(window);
    let mut window = Window::through(&app.socket, &home).await;
    let row = commands(&window).pop().unwrap();
    let shown = [&row["status"], &row["output"]];
    assert_eq!(
        json!(shown),
        json!(["running", "https://example.org/device\n"])
    );
    // The app repeats a request that got no answer.
    assert_eq!(window.call(command("c4", script)).await, Ok(json!({})));
    fs::remove_file(home.path("wait")).unwrap();
    let row = over(&mut window).await;
    let output = "https://example.org/device\nnobody\nout\nerr\nout\n";
    assert_eq!(json!([&row["code"], &row["output"]]), json!([3, output]));
    window.until("done").await;

    // The daemon is gone from one moment to the next, and the command with it once it is back.
    let count = home.path("count");
    let script = "!echo $$ >> count; echo started; sh -c 'sleep 60 & echo $! >> count; wait'; echo late >> count";
    assert_eq!(window.call(command("c5", script)).await, Ok(json!({})));
    prints(&mut window, "started").await;
    let pids = soon("both processes", || {
        let pids = fs::read_to_string(&count).ok()?;
        let pids: Vec<i32> = pids.lines().map(|pid| pid.parse().unwrap()).collect();
        (pids.len() == 2).then_some(pids)
    });
    // A window hears of output before the disk does.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    drop(daemon);
    let _daemon = home.app_daemon();
    let window = Window::through(&app.socket, &home).await;
    soon("the command to end", || {
        pids.iter().all(|&pid| !alive(pid)).then_some(())
    });
    let rows = commands(&window);
    let last = rows.last().unwrap();
    let shown = [&last["status"], &last["output"]];
    assert_eq!(json!(shown), json!(["interrupted", "started\n"]));
    let all: Vec<_> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
    assert_eq!(all, ["c1", "c2", "c4", "c5"]);
    assert_eq!(rows[2]["output"], output);
    assert_eq!(window.call(command("c5", script)).await, Ok(json!({})));
    assert_eq!(fs::read_to_string(&count).unwrap().lines().count(), 2);
}

#[tokio::test]
async fn escape_and_the_end_of_the_daemon_stop_everything_that_a_command_started() {
    let home = Home::with_app();
    let mut daemon = home.app_daemon();
    let app = home.app("a", Command::new(home.path(BESIDE)));
    let mut window = Window::through(&app.socket, &home).await;
    // Some have a process group of their own, no living parent or no ear for the first two signals.
    let script = "!sleep 61 & echo $! >> pids; (sleep 62 & echo $! >> pids)\n\
        sh -c 'trap \"\" INT TERM; echo $$ >> pids; while :; do sleep 0.1; done' & \n\
        echo $$ >> pids; echo ready; wait; sleep 63; touch late";
    for (id, how) in [("c1", "stopped"), ("c2", "interrupted")] {
        let _ = fs::remove_file(home.path("pids"));
        assert_eq!(window.call(command(id, script)).await, Ok(json!({})));
        prints(&mut window, "ready").await;
        let pids = soon("all processes", || {
            let pids = fs::read_to_string(home.path("pids")).ok()?;
            let pids: Vec<i32> = pids.lines().map(|pid| pid.parse().unwrap()).collect();
            (pids.len() == 4).then_some(pids)
        });
        assert!(pids.iter().all(|&pid| alive(pid)));
        if how == "stopped" {
            // No turn starts for it.
            assert_eq!(
                window.call(json!({"op":"stop_command"})).await,
                Ok(json!({}))
            );
            assert_eq!(over(&mut window).await["status"], how);
            assert!(!types(&window.seen).contains(&"turn"), "{:#?}", window.seen);
            let late = window.call(json!({"op":"stop_command"})).await.unwrap_err();
            assert_eq!(late["code"], "gone");
        } else {
            // SAFETY: the daemon is a child that this test has not waited for.
            unsafe { libc::kill(daemon.0.id() as i32, libc::SIGTERM) };
            daemon.0.wait().unwrap();
        }
        // The system still has to collect the dead ones. Anything that lives on outlasts this wait.
        soon("all of them to be gone", || {
            pids.iter().all(|&pid| !alive(pid)).then_some(())
        });
    }
    let _daemon = home.app_daemon();
    let window = Window::through(&app.socket, &home).await;
    let ends: Vec<_> = commands(&window)
        .iter()
        .map(|row| row["status"].clone())
        .collect();
    assert_eq!(ends, ["stopped", "interrupted"]);
    assert!(!home.path("late").exists());
}
