//! Runs the real program with stub clients under random load and faults, then checks that no task,
//! message, result or process was lost or doubled. Only `scripts/soak` runs it.
#![cfg(unix)]
use rand::{Rng, SeedableRng, rngs::StdRng, seq::SliceRandom};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env, fs,
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::oneshot,
    time::{sleep, timeout},
};

const RUN: &str = "soak";
/// How many agents may run at once.
const RUNNING: usize = 10;

/// Both clients. A text names what to do: `@<t7:slow>` is the brief of a task, `@<m9:plain>` a
/// message and `@<h9:plain>` one that wakes nobody. What is read and answered goes to one log, in order.
const CLIENT: &str = r##"#!/bin/sh
PATH=/bin:/usr/bin
log() { echo "$*" >> "$SOAK/log"; }
me=${0##*/}
case "$me:$1" in
  claude:auth) echo '{"loggedIn":true}'; exit 0 ;;
  claude:--version) echo '2.1.354 (Claude Code)'; exit 0 ;;
  codex:login) exit 0 ;;
  codex:--version) echo 'codex-cli 0.179.0'; exit 0 ;;
  codex:debug) echo '{"models":[]}'; exit 0 ;;
  codex:app-server)
    read -r init; echo '{"id":1,"result":{}}'; read -r ready; read -r query
    echo '{"id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":20}}}}'
    exit ;;
esac
a=$HELDOUT_AGENT
[ "$a" ] || exit 2
old=$(cat "$SOAK/pids/$a" 2>/dev/null)
if [ "$old" ]; then
  case $(ps -o command= -p "$old") in *"$SOAK/bin/"*) log overlap "$a" "$old" $$ ;; esac
fi
echo $$ > "$SOAK/pids/$a"
echo "$HELDOUT_WORKER_TOKEN" > "$SOAK/tokens/$a.new"
mv "$SOAK/tokens/$a.new" "$SOAK/tokens/$a"
log start "$a" $$

take() {
  rest=$1 said= tokens= act=plain
  while :; do
    case $rest in *'@<'*) ;; *) break ;; esac
    rest=${rest#*'@<'}
    token=${rest%%'>'*}
    case $token in ''|*[!a-z0-9:]*) continue ;; esac
    tokens="$tokens $token" said="$said ans:${token%%:*};" act=${token#*:}
    log read "$a" $$ "${token%%:*}"
  done
}
accept() {
  if [ $me = codex ]; then echo '{"type":"thread.started","thread_id":"s-'"$a"'"}'; return; fi
  [ "$named" ] || echo '{"type":"system","subtype":"init","session_id":"s-'"$a"'"}'
  named=1
  printf '{"isReplay":true,%s\n' "${record#?}"
}
answer() {
  if [ $me = codex ]; then
    echo '{"type":"item.completed","item":{"type":"agent_message","text":"done'"$said"'"}}'
    echo '{"type":"turn.completed"}'
  else
    echo '{"type":"result","result":"done'"$said"'"}'
  fi
  for token in $tokens; do log answered "$a" $$ "${token%%:*}"; done
}
work() {
  case $act in
    kill) kill -9 $$ ;;
    mute) exit 0 ;;
    junk) printf 'not json \377\376\n'; head -c 300000 /dev/zero | tr '\0' x; echo ;;
    squash)
      if [ $me = claude ]; then
        echo '{"type":"system","subtype":"status","status":"compacting"}'
        sleep 0.4
        echo '{"type":"system","subtype":"status","status":null}'
      fi ;;
  esac
  accept
  case $act in
    slow) sleep 0.3 ;;
    long) sleep 1 ;;
    hang) log hang "$a" $$; sleep 1000 ;;
    halt) log halt "$a" $$; kill -STOP $$ ;;
    die) exit 1 ;;
    quit) exit 0 ;;
    twice) answer ;;
    orphan) sleep 3 & ;;
  esac
  answer
}
if [ $me = codex ]; then
  record=$(cat)
  take "$record"
  work
else
  while IFS= read -r record; do take "$record"; work; done
fi
log end "$a" $$
"##;

/// What a brief or a message makes its reader do, and how often.
const ACTS: [(&str, u32); 13] = [
    ("plain", 40),
    ("slow", 20),
    ("long", 12),
    ("junk", 3),
    ("squash", 3),
    ("twice", 3),
    ("orphan", 2),
    ("halt", 3),
    ("hang", 3),
    ("die", 3),
    ("quit", 3),
    ("kill", 3),
    ("mute", 2),
];

fn act(rng: &mut StdRng) -> &'static str {
    ACTS.choose_weighted(rng, |(_, weight)| *weight).unwrap().0
}

struct Relay {
    child: Mutex<tokio::process::Child>,
    input: tokio::sync::Mutex<tokio::process::ChildStdin>,
    waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next: AtomicU64,
}

impl Relay {
    /// `heldout mcp` is what an Orchestrator talks to.
    fn start(soak: &Soak) -> Self {
        let mut command = tokio::process::Command::from(soak.heldout(&["mcp", "--run", RUN]));
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let input = child.stdin.take().unwrap().into();
        let waiting = Arc::new(Mutex::new(HashMap::<u64, oneshot::Sender<Value>>::new()));
        let replies = waiting.clone();
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let reply: Value = serde_json::from_str(&line).unwrap();
                if let Some(to) = reply["id"]
                    .as_u64()
                    .and_then(|id| replies.lock().unwrap().remove(&id))
                {
                    let _ = to.send(reply);
                }
            }
            replies.lock().unwrap().clear();
        });
        Self {
            child: child.into(),
            input,
            waiting,
            next: 1.into(),
        }
    }

    async fn call(&self, name: &str, args: Value) -> Result<Value, String> {
        let id = self.next.fetch_add(1, SeqCst);
        let (reply, answer) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, reply);
        let line = format!("{}\n", request(id, name, args));
        let sent = self.input.lock().await.write_all(line.as_bytes()).await;
        sent.map_err(|e| e.to_string())?;
        let answer = timeout(Duration::from_secs(30), answer).await;
        result(
            answer
                .map_err(|_| format!("{name} took more than 30 s"))?
                .map_err(|_| "The relay ended.")?,
        )
    }

    fn ended(&self) -> bool {
        !matches!(self.child.lock().unwrap().try_wait(), Ok(None))
    }
}

fn request(id: u64, name: &str, args: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":args}})
}

fn result(reply: Value) -> Result<Value, String> {
    let text = reply["result"]["content"][0]["text"].as_str();
    let Some(text) = text.filter(|_| reply["result"]["isError"] != true) else {
        return Err(text.unwrap_or(&reply.to_string()).to_owned());
    };
    Ok(serde_json::from_str(text).unwrap_or_else(|_| text.into()))
}

#[derive(Default)]
struct Watch {
    /// How long `/status` took, and how many times it was unreachable while it should not be.
    status_us: Vec<u64>,
    missed: usize,
    /// How long a new daemon took to restore everything.
    restore_ms: Vec<u64>,
}

/// One task as the ledger has it.
struct Task {
    id: String,
    state: String,
    agent: Option<String>,
    held: bool,
    creator: String,
    reason: String,
    attempt: i64,
    after: Vec<String>,
}

impl Task {
    fn open(&self) -> bool {
        matches!(self.state.as_str(), "queued" | "in_progress")
    }
    /// Done, and nobody has accepted it yet.
    fn ungraded(&self) -> bool {
        self.state == "done" && self.reason.starts_with("Not accepted")
    }
}

fn criteria() -> Value {
    json!([{"id":"C1","area":"tests","pass":"It is done.","check":"Look at it.",
        "basis":{"kind":"practice","text":"T8"}}])
}

/// The tasks that wait for one that failed or was cancelled, and say so.
fn blocked(tasks: &[Task]) -> HashSet<&str> {
    let mut blocked = HashSet::new();
    // Tasks only name earlier ones, so each comes after what it waits for.
    for task in tasks.iter().filter(|t| t.state == "queued") {
        if task.reason.starts_with("Dependency ")
            || task.reason.starts_with("After ")
                && task.after.iter().any(|t| blocked.contains(t.as_str()))
        {
            blocked.insert(task.id.as_str());
        }
    }
    blocked
}

struct Soak {
    home: PathBuf,
    ports: [u16; 2],
    client: reqwest::Client,
    daemon: Mutex<Option<Child>>,
    relay: Mutex<Option<Arc<Relay>>>,
    /// Counts what can interrupt a delivery: the end of a daemon or a relay.
    cuts: AtomicU64,
    down: Arc<AtomicBool>,
    tokens: AtomicU64,
    /// Every message the Orchestrator received, with the number of cuts so far.
    inbox: Mutex<Vec<(i64, u64)>>,
    /// Each time the daemon was down: the last event, and the agents whose tasks were in progress.
    interrupted: Mutex<Vec<(i64, Vec<String>)>>,
}

impl Soak {
    fn new() -> Self {
        let home = tempfile::Builder::new()
            .prefix("soak")
            .tempdir()
            .unwrap()
            .keep();
        for dir in ["bin", "pids", "tokens", "project"] {
            fs::create_dir(home.join(dir)).unwrap();
        }
        for name in ["claude", "codex"] {
            let path = home.join("bin").join(name);
            fs::write(&path, CLIENT).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let git = env::split_paths(&env::var_os("PATH").unwrap())
            .map(|dir| dir.join("git"))
            .find(|path| path.is_file())
            .unwrap();
        std::os::unix::fs::symlink(&git, home.join("bin/git")).unwrap();
        // Asked about once a day, so it never reaches the network.
        let session =
            r#"{"email":"soak@example.org","refresh_token":"r","checked_ms":4102444800000}"#;
        fs::write(home.join("session.json"), session).unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.name", "Soak"],
            &["config", "user.email", "soak@example.org"],
            &["commit", "-q", "--allow-empty", "-m", "start"],
        ] {
            let mut command = Command::new(&git);
            command.args(args).current_dir(home.join("project"));
            assert!(command.env("HOME", &home).status().unwrap().success());
        }
        let ports = [0, 0].map(|_| TcpListener::bind("127.0.0.1:0").unwrap());
        let ports = ports.map(|socket| socket.local_addr().unwrap().port());
        let soak = Self {
            client: reqwest::Client::builder()
                .no_proxy()
                .unix_socket(home.join("ipc/api.sock"))
                .build()
                .unwrap(),
            home,
            ports,
            daemon: None.into(),
            relay: None.into(),
            cuts: 0.into(),
            interrupted: Mutex::default(),
            down: Arc::new(true.into()),
            tokens: 0.into(),
            inbox: Vec::new().into(),
        };
        soak.configure(0);
        soak
    }

    fn heldout(&self, args: &[&str]) -> Command {
        let mut command = Command::new(
            env::var_os("HELDOUT_TEST_BIN").unwrap_or_else(|| env!("CARGO_BIN_EXE_heldout").into()),
        );
        command
            .args(args)
            .env_clear()
            .env("PATH", self.home.join("bin"))
            .env("HOME", &self.home)
            .env("HELDOUT_HOME", &self.home)
            .env("HELDOUT_HTTP_PORT", self.ports[0].to_string())
            .env("HELDOUT_OTLP_PORT", self.ports[1].to_string())
            .env("TMPDIR", env::temp_dir())
            .env("SOAK", &self.home)
            .current_dir(self.home.join("project"));
        command
    }

    /// Replaces the settings in one step. `free` is the disk space a launch needs, in GB.
    fn configure(&self, free: u64) {
        let config = json!({"min_free_gb":free,"limits":{"starts":1_000_000,"open":400,
            "running":RUNNING,"running_total":RUNNING}});
        let new = self.home.join("config.new");
        fs::write(&new, config.to_string()).unwrap();
        fs::rename(new, self.home.join("config.json")).unwrap();
    }

    fn log(&self, line: &str) {
        let mut log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.home.join("log"))
            .unwrap();
        log.write_all(format!("{line}\n").as_bytes()).unwrap();
    }

    fn lines(&self) -> Vec<Vec<String>> {
        let text = fs::read_to_string(self.home.join("log")).unwrap_or_default();
        text.lines()
            .map(|line| line.split(' ').map(str::to_owned).collect())
            .collect()
    }

    /// Asks as another program would, so nothing in this process adds to the time.
    fn get(home: &std::path::Path, port: u16, path: &str) -> std::io::Result<Value> {
        let mut io = std::os::unix::net::UnixStream::connect(home.join("ipc/api.sock"))?;
        io.set_read_timeout(Some(Duration::from_secs(20)))?;
        write!(
            io,
            "GET /{path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )?;
        let mut reply = String::new();
        io.read_to_string(&mut reply)?;
        let body = reply.split_once("\r\n\r\n").map_or("", |(_, body)| body);
        Ok(serde_json::from_str(body)?)
    }

    async fn start_daemon(&self) {
        let errors = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.home.join("daemon.log"))
            .unwrap();
        let mut command = self.heldout(&["daemon"]);
        let child = command.stdin(Stdio::null()).stdout(Stdio::null());
        *self.daemon.lock().unwrap() = Some(child.stderr(errors).spawn().unwrap());
        for _ in 0..1500 {
            if Self::get(&self.home, self.ports[0], "health").is_ok() {
                self.down.store(false, SeqCst);
                return;
            }
            sleep(Duration::from_millis(20)).await;
        }
        panic!("the daemon never answered");
    }

    fn daemon_pid(&self) -> i32 {
        self.daemon.lock().unwrap().as_ref().unwrap().id() as i32
    }

    /// Ends the daemon like a crash, or like an update does.
    async fn end_daemon(&self, signal: i32) {
        self.down.store(true, SeqCst);
        self.cuts.fetch_add(1, SeqCst);
        self.log("cut");
        let mut child = self.daemon.lock().unwrap().take().unwrap();
        send(child.id() as i32, signal);
        for _ in 0..1000 {
            if child.try_wait().unwrap().is_some() {
                // What the clients did until now may be unknown to the next daemon.
                self.cuts.fetch_add(1, SeqCst);
                self.log("cut");
                let last = "SELECT coalesce(max(seq), 0) FROM events";
                let last = self.ledger().query_row(last, [], |r| r.get(0)).unwrap();
                let working = self
                    .tasks()
                    .into_iter()
                    .filter(|t| t.state == "in_progress")
                    .filter_map(|t| t.agent)
                    .collect();
                self.interrupted.lock().unwrap().push((last, working));
                return;
            }
            sleep(Duration::from_millis(20)).await;
        }
        panic!("the daemon did not end within 20 s");
    }

    fn lead(&self) -> Option<Arc<Relay>> {
        self.relay.lock().unwrap().clone()
    }

    async fn ask(&self, name: &str, args: Value) -> Result<Value, String> {
        match self.lead() {
            Some(relay) => relay.call(name, args).await,
            None => Err("No Orchestrator.".into()),
        }
    }

    /// Queues one task and waits until the Orchestrator has read its result.
    async fn one_more(&self, name: &str) -> bool {
        let task = json!({"title":name,"prompt":format!("@<t0{name}:plain>"),"kind":"explore",
            "workspace":"shared","model":"claude-sonnet-5-5","criteria":criteria()});
        let done = async {
            // After a restart the Orchestrator has to connect again first.
            let queued = loop {
                match self.ask("task_queue", json!({"tasks":[task]})).await {
                    Ok(queued) => break queued,
                    Err(_) => sleep(Duration::from_millis(50)).await,
                }
            };
            let id = queued["tasks"][0]["task"].as_str().unwrap();
            loop {
                let agent = self.tasks().into_iter().find(|t| t.id == id && !t.open());
                if let Some(agent) = agent.and_then(|t| t.agent) {
                    let messages = self.messages();
                    let result = messages.iter().rfind(|m| m["from"] == *agent);
                    let seq = result.and_then(|m| m["seq"].as_i64()).unwrap_or_default();
                    let inbox = self.inbox.lock().unwrap();
                    if inbox.iter().any(|(got, _)| *got == seq) {
                        return;
                    }
                }
                sleep(Duration::from_millis(50)).await;
            }
        };
        timeout(Duration::from_secs(40), done).await.is_ok()
    }

    /// Calls a tool as the agent does, with the secret its client was given.
    async fn as_agent(&self, id: &str, name: &str, args: Value) -> Result<Value, String> {
        let secret = fs::read_to_string(self.home.join("tokens").join(id));
        let request = self
            .client
            .post(format!("http://127.0.0.1:{}/mcp", self.ports[0]))
            .timeout(Duration::from_secs(30))
            .header("x-heldout-run", RUN)
            .header("x-heldout-agent", id)
            .header("x-heldout-token", secret.map_err(|e| e.to_string())?.trim())
            .json(&request(1, name, args));
        let reply = request.send().await.map_err(|e| e.to_string())?;
        result(reply.json().await.map_err(|e| e.to_string())?)
    }

    fn ledger(&self) -> Connection {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY;
        let db = Connection::open_with_flags(self.home.join("heldout.db"), flags).unwrap();
        db.busy_timeout(Duration::from_secs(20)).unwrap();
        db
    }

    fn tasks(&self) -> Vec<Task> {
        let db = self.ledger();
        let sql =
            "SELECT task_id, state, claimed_by, held, created_by, coalesce(reason,''), attempt, after
            FROM tasks WHERE run_id = ?1 ORDER BY position";
        let mut stmt = db.prepare(sql).unwrap();
        let rows = stmt.query_map([RUN], |r| {
            Ok(Task {
                id: r.get(0)?,
                state: r.get(1)?,
                agent: r.get(2)?,
                held: r.get(3)?,
                creator: r.get(4)?,
                reason: r.get(5)?,
                attempt: r.get(6)?,
                after: serde_json::from_value(r.get(7)?).unwrap(),
            })
        });
        rows.unwrap().map(Result::unwrap).collect()
    }

    fn messages(&self) -> Vec<Value> {
        let db = self.ledger();
        let sql = "SELECT seq, kind, message FROM events
            WHERE run_id = ?1 AND message IS NOT NULL ORDER BY seq";
        let mut stmt = db.prepare(sql).unwrap();
        let rows = stmt.query_map([RUN], |r| {
            let mut message: Value = r.get(2)?;
            message["seq"] = r.get::<_, i64>(0)?.into();
            message["kind"] = r.get::<_, String>(1)?.into();
            Ok(message)
        });
        rows.unwrap().map(Result::unwrap).collect()
    }

    /// Questions nobody answered and that still matter, as (number, asker, who should answer).
    fn questions(&self) -> Vec<(i64, String, String)> {
        let rows = self.messages();
        let answered: HashSet<i64> = rows
            .iter()
            .filter(|m| m["kind"] == "answer" && m.get("rejected").is_none())
            .flat_map(|m| [m["re"].as_i64(), m["asked"].as_i64()])
            .flatten()
            .collect();
        let ended: HashMap<&str, i64> = rows
            .iter()
            .filter(|m| m["kind"] == "done")
            .map(|m| (m["from"].as_str().unwrap(), m["seq"].as_i64().unwrap()))
            .collect();
        rows.iter()
            .filter(|m| m["kind"] == "question" && m.get("rejected").is_none())
            .filter(|m| m.get("closed").is_none())
            // The end of the asker ends its questions.
            .filter(|m| m["seq"].as_i64() > ended.get(m["from"].as_str().unwrap()).copied())
            .filter(|m| {
                let asked = m["escalated_from"].as_i64().or(m["seq"].as_i64());
                !answered.contains(&asked.unwrap())
            })
            .map(|m| {
                let who = |key: &str| m[key].as_str().unwrap().to_owned();
                (m["seq"].as_i64().unwrap(), who("from"), who("to"))
            })
            .collect()
    }

    fn token(&self, letter: char, act: &str) -> String {
        format!("@<{letter}{}:{act}>", self.tokens.fetch_add(1, SeqCst))
    }

    fn task(&self, rng: &mut StdRng, writer: bool) -> Value {
        let brief = self.token('t', act(rng));
        let model = ["claude-sonnet-5-5", "gpt-6.3-astra"].choose(rng).unwrap();
        let mut task = json!({"title":format!("Task {}", self.tokens.load(SeqCst)),
            "prompt":brief,"kind":"explore","workspace":"shared","model":model});
        if writer {
            task["kind"] = "implement".into();
            task["workspace"] = "own".into();
        }
        task
    }

    /// Keeps an Orchestrator connected and reads its inbox, unless `away`.
    async fn read_inbox(self: Arc<Self>, away: Arc<AtomicBool>) {
        loop {
            if away.load(SeqCst) || self.down.load(SeqCst) {
                sleep(Duration::from_millis(20)).await;
                continue;
            }
            let relay = match self.lead().filter(|relay| !relay.ended()) {
                Some(relay) => relay,
                None => {
                    let relay = Arc::new(Relay::start(&self));
                    *self.relay.lock().unwrap() = Some(relay.clone());
                    relay
                }
            };
            let cuts = self.cuts.load(SeqCst);
            match relay.call("worker_wait", json!({"timeout_s":2})).await {
                Ok(rows) => {
                    let rows = rows.as_array().unwrap();
                    let seqs = rows.iter().map(|m| (m["seq"].as_i64().unwrap(), cuts));
                    self.inbox.lock().unwrap().extend(seqs);
                }
                Err(_) => sleep(Duration::from_millis(100)).await,
            }
        }
    }

    /// One step of the Orchestrator or of an agent, picked by chance.
    async fn step(self: Arc<Self>, mut rng: StdRng) {
        let tasks = self.tasks();
        let open = tasks.iter().filter(|t| t.open()).count();
        let working: Vec<_> = tasks.iter().filter(|t| t.state == "in_progress").collect();
        let working = working.choose(&mut rng).and_then(|t| t.agent.clone());
        let mut pick = |state: &str| {
            let some: Vec<_> = tasks.iter().filter(|t| t.state == state).collect();
            some.choose(&mut rng).map(|t| t.id.clone())
        };
        let (failed, queued, running) = (pick("failed"), pick("queued"), pick("in_progress"));
        let ungraded: Vec<_> = tasks.iter().filter(|t| t.ungraded()).collect();
        let ungraded = ungraded.choose(&mut rng).copied();
        let anyone: Vec<_> = tasks.iter().filter_map(|t| t.agent.clone()).collect();
        let anyone = anyone.choose(&mut rng).cloned();
        let _ = match rng.gen_range(0..120) {
            0..=34 if open < 60 => {
                let mut batch = Vec::new();
                for n in 0..rng.gen_range(1..5) {
                    let writer = rng.gen_ratio(1, 12);
                    let mut task = self.task(&mut rng, writer);
                    task["criteria"] = criteria();
                    if n > 0 && rng.gen_ratio(1, 3) {
                        task["after"] = json!([format!("#{}", n - 1)]);
                    }
                    if rng.gen_ratio(1, 10) {
                        task["hold"] = true.into();
                    }
                    batch.push(task);
                }
                self.ask("task_queue", json!({"tasks":batch})).await
            }
            0..=44 => {
                let Some(id) = working else { return };
                let batch: Vec<_> = (0..rng.gen_range(1..3))
                    .map(|_| self.task(&mut rng, false))
                    .collect();
                self.as_agent(&id, "task_queue", json!({"tasks":batch}))
                    .await
            }
            45..=56 => {
                let Some(id) = working else { return };
                let kind = *["question", "note"].choose(&mut rng).unwrap();
                let text = self.token('m', act(&mut rng));
                match anyone.filter(|to| *to != id && rng.gen_bool(0.6)) {
                    Some(to) => {
                        let args = json!({"to":to,"kind":kind,"text":text});
                        self.as_agent(&id, "tell_worker", args).await
                    }
                    None => {
                        let args = json!({"kind":kind,"text":text});
                        self.as_agent(&id, "tell_parent", args).await
                    }
                }
            }
            57..=68 => {
                let Some(id) = anyone else { return };
                let wake = !rng.gen_ratio(1, 4);
                let text = self.token(if wake { 'm' } else { 'h' }, act(&mut rng));
                let args = json!({"worker":id,"message":text,"wake":wake});
                self.ask("worker_send", args).await
            }
            69 => {
                let args = json!({"worker":"*","message":self.token('h', "plain"),"wake":false});
                self.ask("worker_send", args).await
            }
            70..=81 => {
                let questions = self.questions();
                let Some((re, from, to)) = questions.choose(&mut rng).cloned() else {
                    return;
                };
                // Two answers at once, of which one must be refused.
                let answers = (0..2).map(|_| self.answer(re, &from, &to, "plain"));
                futures_util::future::join_all(answers).await;
                return;
            }
            82..=85 => {
                let Some(id) = failed else { return };
                self.ask("task_retry", json!({"task":id})).await
            }
            86..=89 => {
                let Some(id) = queued else { return };
                self.ask("task_release", json!({"task":id})).await
            }
            90..=92 => {
                let Some(id) = running.filter(|_| rng.r#gen()).or(queued) else {
                    return;
                };
                self.ask("task_cancel", json!({"task":id})).await
            }
            93..=94 => {
                let Some(id) = working else { return };
                self.ask("worker_stop", json!({"worker":id})).await
            }
            95..=96 => {
                let Some(id) = working else { return };
                let outcome = *["done", "failed"].choose(&mut rng).unwrap();
                let args = json!({"summary":"said so","outcome":outcome});
                self.as_agent(&id, "task_done", args).await
            }
            97..=116 => {
                let Some(task) = ungraded else { return };
                let result = if rng.gen_ratio(3, 4) { "pass" } else { "fail" };
                self.grade(task, result).await
            }
            _ => self.ask("task_list", json!({})).await,
        };
    }

    /// Grades a task. A fail needs a second call, which chance brings.
    async fn grade(&self, task: &Task, result: &str) -> Result<Value, String> {
        let mut grade = json!({"id":"C1","result":result,"evidence":"seen"});
        if result == "fail" {
            grade["follow_up"] = "Look at the end of the file again.".into();
        }
        let args = json!({"task":task.id,"grades":[grade]});
        self.ask("task_grade", args).await
    }

    async fn answer(&self, re: i64, from: &str, to: &str, act: &str) -> Result<Value, String> {
        let text = self.token('m', act);
        if to == "lead" {
            let args = json!({"worker":from,"message":text,"re":re});
            return self.ask("worker_send", args).await;
        }
        let args = json!({"to":from,"kind":"answer","re":re,"text":text});
        self.as_agent(to, "tell_worker", args).await
    }

    /// Frees clients that hang or stand still. Nobody else would before Heldout's own ten minutes.
    async fn rescue(&self, seen: &mut HashSet<String>, continue_all: bool, rng: &mut StdRng) {
        for line in self.lines() {
            let [what, agent, pid] = &line[..] else {
                continue;
            };
            if !matches!(what.as_str(), "hang" | "halt") || !seen.insert(line.join(" ")) {
                continue;
            }
            if what == "halt" && (continue_all || rng.gen_bool(0.7)) {
                send_client(&self.home, pid.parse().unwrap(), libc::SIGCONT);
            } else if self
                .ask("worker_stop", json!({"worker":agent}))
                .await
                .is_err()
            {
                // It may have ended by itself, or the daemon is away. Look again later.
                if alive(&self.home, pid.parse().unwrap()) {
                    seen.remove(&line.join(" "));
                }
            }
        }
    }

    /// Something around Heldout goes wrong.
    async fn fault(self: &Arc<Self>, rng: &mut StdRng, away: &AtomicBool, restarts: bool) {
        let client = |rng: &mut StdRng| {
            let pids: Vec<i32> = fs::read_dir(self.home.join("pids"))
                .unwrap()
                .filter_map(|f| fs::read_to_string(f.ok()?.path()).ok()?.trim().parse().ok())
                .collect();
            let alive: Vec<_> = pids.into_iter().filter(|p| alive(&self.home, *p)).collect();
            alive.choose(rng).copied()
        };
        match rng.gen_range(0..if restarts { 12 } else { 9 }) {
            0..=2 => {
                let held = if rng.gen_ratio(1, 12) {
                    5_500
                } else {
                    rng.gen_range(50..900)
                };
                let other = Connection::open(self.home.join("heldout.db")).unwrap();
                other.busy_timeout(Duration::from_millis(500)).unwrap();
                if other.execute_batch("BEGIN IMMEDIATE").is_ok() {
                    sleep(Duration::from_millis(held)).await;
                    other.execute_batch("ROLLBACK").unwrap();
                }
            }
            3..=4 => {
                if let Some(pid) = client(rng) {
                    self.log(&format!("killed {pid}"));
                    send_client(&self.home, pid, libc::SIGKILL);
                }
            }
            5 => {
                if let Some(pid) = client(rng) {
                    send_client(&self.home, pid, libc::SIGSTOP);
                    sleep(Duration::from_millis(rng.gen_range(100..1200))).await;
                    send_client(&self.home, pid, libc::SIGCONT);
                }
            }
            6 => {
                self.configure(1_000_000);
                sleep(Duration::from_millis(rng.gen_range(100..800))).await;
                self.configure(0);
            }
            7..=8 => {
                away.store(true, SeqCst);
                self.cuts.fetch_add(1, SeqCst);
                *self.relay.lock().unwrap() = None;
                sleep(Duration::from_millis(rng.gen_range(0..900))).await;
                self.cuts.fetch_add(1, SeqCst);
                away.store(false, SeqCst);
            }
            _ => {
                self.end_daemon(*[libc::SIGKILL, libc::SIGTERM].choose(rng).unwrap())
                    .await;
                sleep(Duration::from_millis(rng.gen_range(0..300))).await;
                self.start_daemon().await;
            }
        }
    }

    /// Ends what is open. Returns what is left once nothing moves any more, or time is up.
    async fn settle(&self, seen: &mut HashSet<String>, rng: &mut StdRng) -> Vec<String> {
        let started = Instant::now();
        let mut quiet = 0;
        loop {
            self.rescue(seen, true, rng).await;
            let tasks = self.tasks();
            for task in tasks.iter().filter(|t| t.held && t.state == "queued") {
                let _ = self.ask("task_release", json!({"task":task.id})).await;
            }
            for task in tasks.iter().filter(|t| t.ungraded()) {
                let _ = self.grade(task, "pass").await;
            }
            for (re, from, to) in self.questions() {
                if self.answer(re, &from, &to, "plain").await.is_ok() {
                    continue;
                }
                // The agent that was asked has ended. Wake it so that it can answer.
                let wake = json!({"worker":to,"message":self.token('m', "slow")});
                let woken = to != "lead" && self.ask("worker_send", wake).await.is_ok();
                if !woken || started.elapsed() > Duration::from_secs(20) {
                    let _ = self.ask("worker_stop", json!({"worker":from})).await;
                }
            }
            let stuck = blocked(&tasks);
            let mut left: Vec<_> = tasks
                .iter()
                .filter(|t| t.open() && !stuck.contains(t.id.as_str()))
                .map(|t| format!("{} is {} ({}) with {:?}", t.id, t.state, t.reason, t.agent))
                .collect();
            let status = Self::get(&self.home, self.ports[0], "status").unwrap_or_default();
            for w in status["workers"].as_array().into_iter().flatten() {
                if !w["pid"].is_null()
                    || matches!(w["status"].as_str(), Some("working" | "waiting"))
                {
                    left.push(format!("{} is {}, pid {}", w["id"], w["status"], w["pid"]));
                }
            }
            quiet = if left.is_empty() { quiet + 1 } else { 0 };
            if quiet == 3 || started.elapsed() > Duration::from_secs(90) {
                return left;
            }
            sleep(Duration::from_millis(150)).await;
        }
    }
}

fn send(pid: i32, signal: i32) {
    // SAFETY: only pids of processes that this test started get here.
    unsafe { libc::kill(pid, signal) };
}

fn ps(args: &[&str]) -> String {
    let out = Command::new("ps").args(args).output().unwrap();
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// Whether `pid` is still one of our clients. The number alone can belong to anyone by now.
fn alive(home: &Path, pid: i32) -> bool {
    let bin = home.join("bin").display().to_string();
    ps(&["-o", "command=", "-p", &pid.to_string()]).contains(&bin)
}

fn send_client(home: &Path, pid: i32, signal: i32) {
    if alive(home, pid) {
        send(pid, signal);
    }
}

fn open_files(pid: i32) -> usize {
    match fs::read_dir(format!("/proc/{pid}/fd")) {
        Ok(files) => files.count(),
        Err(_) => {
            let out = Command::new("/usr/sbin/lsof")
                .args(["-nP", "-Ff", "-p", &pid.to_string()])
                .output()
                .unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            // Numbered descriptors only, not the mapped files.
            text.lines()
                .filter(|l| l[1..].parse::<u32>().is_ok() && l.starts_with('f'))
                .count()
        }
    }
}

/// Every number like `ans:t7;` in a text.
fn answers(text: &str) -> Vec<&str> {
    text.split("ans:")
        .skip(1)
        .filter_map(|rest| rest.split_once(';').map(|(token, _)| token))
        .collect()
}

fn token_of(text: &str) -> Option<&str> {
    text.split_once("@<")?.1.split_once(':').map(|(t, _)| t)
}

/// Compares what the clients did with what the ledger says.
fn check(soak: &Soak, wrong: &mut Vec<String>) {
    let (log, messages, tasks) = (soak.lines(), soak.messages(), soak.tasks());
    let text = |m: &Value, key: &str| m[key].as_str().unwrap_or_default().to_owned();

    // One line of the log per (agent, token): where it was read and answered.
    type Spots = HashMap<(String, String), Vec<usize>>;
    let (mut read, mut answered) = (Spots::new(), Spots::new());
    let (mut cuts, mut killed) = (Vec::new(), HashSet::new());
    for (at, line) in log.iter().enumerate() {
        match &line.iter().map(String::as_str).collect::<Vec<_>>()[..] {
            ["overlap", agent, old, new] => {
                wrong.push(format!("{agent} ran twice at once, as {old} and {new}"))
            }
            ["cut"] => cuts.push(at),
            ["killed", pid] => _ = killed.insert(pid.to_string()),
            [what @ ("read" | "answered"), agent, _, token] => {
                let spots = if *what == "read" {
                    &mut read
                } else {
                    &mut answered
                };
                let key = (agent.to_string(), token.to_string());
                spots.entry(key).or_default().push(at);
            }
            _ => {}
        }
    }
    // A failure report quotes the messages that its agent never read.
    let quoted = |to: &str, token: &str| {
        let quote = format!("@<{token}:");
        let mut done = messages.iter().filter(|m| m["kind"] == "done");
        done.any(|m| m["to"] == to && text(m, "text").contains(&quote))
    };
    let interrupted = |from: usize, to: usize| {
        cuts.iter().any(|at| (from..to).contains(at)) || killed.contains(&log[from][2])
    };
    for ((agent, token), reads) in &read {
        for pair in reads.windows(2) {
            let restarted = cuts.iter().any(|at| (pair[0]..pair[1]).contains(at));
            let done = answered.get(&(agent.clone(), token.clone()));
            let done = done.is_some_and(|all| all.iter().any(|at| (pair[0]..pair[1]).contains(at)));
            if (restarted || done) && !quoted(agent, token) {
                wrong.push(format!("{agent} was given {token} again"));
            }
        }
    }

    // What a restart interrupted ends there, with one result that says so.
    let downs = soak.interrupted.lock().unwrap();
    for (at, (from, agents)) in downs.iter().enumerate() {
        let to = downs.get(at + 1).map_or(i64::MAX, |(seq, _)| *seq);
        for agent in agents {
            let told = messages.iter().filter(|m| {
                let seq = m["seq"].as_i64().unwrap();
                seq > *from
                    && seq <= to
                    && m["from"] == **agent
                    && m["kind"] == "done"
                    && text(m, "text").starts_with("Interrupted by a restart")
            });
            let told = told.count();
            // A daemon that is killed while it restores leaves the rest to the next one.
            let later = downs
                .get(at + 1)
                .is_some_and(|(_, next)| next.contains(agent));
            if told != 1 && !(told == 0 && later) {
                wrong.push(format!(
                    "the restart after #{from} gave {agent} {told} results"
                ));
            }
        }
    }

    let mut undelivered: BTreeMap<String, String> = BTreeMap::new();
    let mut said: BTreeMap<String, String> = BTreeMap::new();
    let mut replied: HashMap<String, Vec<i64>> = HashMap::new();
    for m in &messages {
        let (from, body) = (text(m, "from"), text(m, "text"));
        if body.contains("Undelivered") {
            *undelivered.entry(from.clone()).or_default() += &body;
        }
        // Unread mail that a report quotes can hold the answer of another agent.
        let own = body.split("Undelivered").next().unwrap_or_default();
        *said.entry(from.clone()).or_default() += own;
        let seqs = m["replies_to"].as_array().into_iter().flatten();
        replied
            .entry(from)
            .or_default()
            .extend(seqs.filter_map(Value::as_i64));
    }
    for (agent, seqs) in &replied {
        let mut once = HashSet::new();
        for seq in seqs.iter().filter(|seq| !once.insert(**seq)) {
            wrong.push(format!("{agent} replied to #{seq} in two messages"));
        }
    }

    // What was sent without waking an agent waits for its next turn, and stays stored until then.
    let held: HashSet<(i64, String)> = {
        let db = soak.ledger();
        let mut stmt = db
            .prepare("SELECT seq, agent_id FROM worker_inbox")
            .unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)));
        rows.unwrap().map(Result::unwrap).collect()
    };
    // Every stored message was read, or its sender can see that it was not.
    for m in messages.iter().filter(|m| m["kind"] != "done") {
        let Some(token) = token_of(m["text"].as_str().unwrap_or_default()) else {
            continue;
        };
        let to: Vec<_> = match m["to"].as_str().unwrap_or_default() {
            "lead" => continue,
            "*" => m["recipients"].as_array().unwrap().clone(),
            id => vec![id.into()],
        };
        for to in to.iter().map(|to| to.as_str().unwrap().to_owned()) {
            let seq = m["seq"].as_i64().unwrap();
            let refused = m["rejected"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|r| *r == to);
            let key = (to.clone(), token.to_owned());
            let named = undelivered
                .get(&to)
                .is_some_and(|text| text.contains(token));
            if refused {
                if read.contains_key(&key) {
                    wrong.push(format!("{to} read {token} although it was taken back"));
                }
            } else if !(read.contains_key(&key)
                || named
                || token.starts_with('h') && held.contains(&(seq, to.clone())))
            {
                wrong.push(format!("{to} never read #{seq} ({token})"));
            }
            // An answer that was stored names the message it answers.
            let answer = said
                .get(&to)
                .is_some_and(|text| answers(text).contains(&token));
            if answer && !replied.get(&to).is_some_and(|all| all.contains(&seq)) {
                wrong.push(format!("{to} answered #{seq} but no reply names it"));
            }
        }
    }
    // Every answer a client finished was stored. An agent that waits for child tasks or an answer
    // tells only the Orchestrator, and before its last result only what answers a message.
    let interim = |agent: &str, token: &str| {
        let told = tasks
            .iter()
            .any(|t| t.agent.as_deref() == Some(agent) && t.creator == "lead");
        let mut asked = messages.iter().filter(|m| m["kind"] == "question");
        if tasks.iter().any(|t| t.creator == agent) {
            !told || token.starts_with('t')
        } else {
            !told && asked.any(|m| m["from"] == agent)
        }
    };
    // A stop can cut off what an agent says. Its result then says so and names what it had read.
    let stopped = |agent: &str, token: &str| {
        let sent = |seq: &Value| {
            let mut sent = messages.iter().filter(|m| m["seq"] == *seq);
            sent.any(|m| token_of(&text(m, "text")) == Some(token))
        };
        let mut ends = messages
            .iter()
            .filter(|m| m["from"] == agent && m["status"] == "stopped");
        ends.any(|m| {
            let mut named = m["replies_to"].as_array().into_iter().flatten();
            token.starts_with('t') && !m["task"].is_null() || named.any(sent)
        })
    };
    for ((agent, token), at) in &answered {
        let stored = said
            .get(agent)
            .is_some_and(|text| answers(text).contains(&token.as_str()));
        let cut = at.iter().any(|at| interrupted(*at, log.len()));
        if !(stored || cut || interim(agent, token) || stopped(agent, token)) {
            wrong.push(format!("what {agent} said to {token} was lost"));
        }
    }

    let mut first: HashMap<i64, i64> = HashMap::new();
    let copies: HashMap<_, _> = messages
        .iter()
        .filter_map(|m| Some((m["seq"].as_i64()?, m["escalated_from"].as_i64()?)))
        .collect();
    for m in messages.iter().filter(|m| m["kind"] == "answer") {
        let (seq, re) = (m["seq"].as_i64().unwrap(), m["re"].as_i64().unwrap());
        if m.get("rejected").is_none()
            && let Some(other) = first.insert(*copies.get(&re).unwrap_or(&re), seq)
        {
            wrong.push(format!(
                "question #{re} has the answers #{other} and #{seq}"
            ));
        }
    }

    let inbox = soak.inbox.lock().unwrap();
    let mut got: HashMap<i64, u64> = HashMap::new();
    for (seq, cut) in inbox.iter() {
        if got.insert(*seq, *cut) == Some(*cut) {
            wrong.push(format!("the Orchestrator got #{seq} twice"));
        }
    }
    for m in messages.iter().filter(|m| m["to"] == "lead") {
        if !got.contains_key(&m["seq"].as_i64().unwrap()) {
            wrong.push(format!("the Orchestrator never got {m}"));
        }
    }

    let briefs: HashMap<String, String> = {
        let db = soak.ledger();
        let mut stmt = db.prepare("SELECT task_id, brief FROM tasks").unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)));
        rows.unwrap()
            .map(Result::unwrap)
            .filter_map(|(id, brief)| Some((id, token_of(&brief)?.to_owned())))
            .collect()
    };
    let results: HashSet<_> = messages
        .iter()
        .filter(|m| m["kind"] == "done")
        .map(|m| text(m, "from"))
        .collect();
    for task in &tasks {
        if let Some(token) = briefs.get(&task.id) {
            let agents = answered.keys().filter(|(_, t)| t == token).count();
            if agents as i64 > task.attempt {
                wrong.push(format!(
                    "{} was done by {agents} agents in {} attempts",
                    task.id, task.attempt
                ));
            }
        }
        if let Some(agent) = task.agent.as_ref().filter(|_| !task.open())
            && task.creator == "lead"
            && !results.contains(agent)
        {
            wrong.push(format!("{} of {agent} has no result", task.id));
        }
    }

    // Each directory of the run belongs to an agent. A daemon that is killed right after it made one
    // leaves it unused, and it expires with the run.
    let known: HashSet<String> = {
        let db = soak.ledger();
        let mut stmt = db.prepare("SELECT agent_id FROM agents").unwrap();
        let rows = stmt.query_map([], |r| r.get(0));
        rows.unwrap().map(Result::unwrap).collect()
    };
    let run = soak.home.join("Heldout/workspace/runs").join(RUN);
    let unused: Vec<_> = fs::read_dir(run)
        .unwrap()
        .flatten()
        .map(|dir| dir.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with('w') && !known.contains(name.split('.').next().unwrap()))
        .collect();
    if unused.len() > downs.len() {
        wrong.push(format!("the directories {unused:?} belong to nobody"));
    }
}

/// Clients that are still there, and whatever they started.
fn leftovers(soak: &Soak) -> Vec<String> {
    let log = soak.lines();
    let ours: HashSet<&str> = log
        .iter()
        .filter(|line| line[0] == "start")
        .map(|line| line[2].as_str())
        .collect();
    let bin = soak.home.join("bin").display().to_string();
    ps(&["-axo", "pid=,pgid=,command="])
        .lines()
        .filter(|line| {
            let mut fields = line.split_whitespace().skip(1);
            let grouped = fields.next().is_some_and(|group| ours.contains(group));
            line.contains(&bin) || grouped && fields.next() == Some("sleep")
        })
        .map(str::to_owned)
        .collect()
}

fn percentile(sorted: &[u64], percent: usize) -> f64 {
    let at = (sorted.len() * percent / 100).min(sorted.len().saturating_sub(1));
    sorted.get(at).copied().unwrap_or_default() as f64 / 1000.
}

#[tokio::test]
#[ignore = "scripts/soak runs it"]
async fn soak() {
    let number = |name: &str| env::var(name).ok().map(|v| v.parse::<u64>().unwrap());
    let seconds = number("SOAK_SECONDS").unwrap_or(60);
    let seed = number("SOAK_SEED").unwrap_or_else(|| rand::thread_rng().gen_range(0..1_000_000));
    let mut rng = StdRng::seed_from_u64(seed);
    let soak = Arc::new(Soak::new());
    println!(
        "soak: seed {seed}, {seconds} s of load, in {}",
        soak.home.display()
    );
    soak.start_daemon().await;

    let (watch, over) = (
        Arc::new(Mutex::new(Watch::default())),
        Arc::new(AtomicBool::new(false)),
    );
    let poller = {
        let (watch, over, down) = (watch.clone(), over.clone(), soak.down.clone());
        let port = soak.ports[0];
        let home = soak.home.clone();
        std::thread::spawn(move || {
            let mut fresh = true;
            while !over.load(SeqCst) {
                std::thread::sleep(Duration::from_millis(50));
                if down.load(SeqCst) {
                    fresh = true;
                    continue;
                }
                let asked = Instant::now();
                let reply = Soak::get(&home, port, "status");
                let took = asked.elapsed();
                let mut watch = watch.lock().unwrap();
                match reply {
                    // The first answer of a new daemon waits until its agents are restored.
                    Ok(_) if fresh => {
                        fresh = false;
                        watch.restore_ms.push(took.as_millis() as u64);
                    }
                    Ok(_) => watch.status_us.push(took.as_micros() as u64),
                    Err(_) => watch.missed += usize::from(!down.load(SeqCst)),
                }
            }
        })
    };
    let away = Arc::new(AtomicBool::new(false));
    let reader = tokio::spawn(soak.clone().read_inbox(away.clone()));

    let load = Duration::from_secs(seconds);
    let started = Instant::now();
    let steps = Arc::new(tokio::sync::Semaphore::new(6));
    let faults = {
        let (soak, mut rng) = (soak.clone(), StdRng::seed_from_u64(seed + 1));
        let away = away.clone();
        tokio::spawn(async move {
            let mut count = 0;
            while started.elapsed() < load {
                sleep(Duration::from_millis(rng.gen_range(200..1200))).await;
                // The last part keeps one daemon, so what it leaks adds up.
                let restarts = started.elapsed() < load * 3 / 4;
                soak.fault(&mut rng, &away, restarts).await;
                count += 1;
            }
            count
        })
    };
    let mut seen = HashSet::new();
    let (driver, mut chance) = (soak.clone(), StdRng::seed_from_u64(seed + 2));
    let mut last = Instant::now();
    while started.elapsed() < load {
        sleep(Duration::from_millis(rng.gen_range(5..50))).await;
        let (soak, rng) = (soak.clone(), StdRng::seed_from_u64(rng.r#gen()));
        let permit = steps.clone().acquire_owned().await.unwrap();
        tokio::spawn(async move {
            soak.step(rng).await;
            drop(permit);
        });
        if last.elapsed() > Duration::from_millis(700) {
            last = Instant::now();
            driver.rescue(&mut seen, false, &mut chance).await;
        }
    }
    let faults = faults.await.unwrap();
    let _ = steps.acquire_many(6).await.unwrap();
    let mut wrong = Vec::new();
    let drained = Instant::now();
    wrong.extend(soak.settle(&mut seen, &mut rng).await);
    let drained = drained.elapsed();

    // A result carries all earlier notes with it, so after this the inbox is empty.
    if !soak.one_more("last").await {
        wrong.push("the last task or its result never came".into());
    }
    over.store(true, SeqCst);
    poller.join().unwrap();

    // Orphans of a client that ended get two seconds.
    let mut left = leftovers(&soak);
    for _ in 0..50 {
        if left.is_empty() {
            break;
        }
        sleep(Duration::from_millis(100)).await;
        left = leftovers(&soak);
    }
    wrong.extend(
        left.iter()
            .map(|line| format!("a client is still there: {line}")),
    );
    let pid = soak.daemon_pid();
    let files = open_files(pid);
    let rss: u64 = ps(&["-o", "rss=", "-p", &pid.to_string()])
        .trim()
        .parse()
        .unwrap();
    check(&soak, &mut wrong);

    // A new start finds nothing to do, so a new task is the only one that starts a client.
    let starts = |soak: &Soak| soak.lines().iter().filter(|l| l[0] == "start").count();
    let before = starts(&soak);
    soak.end_daemon(libc::SIGTERM).await;
    soak.start_daemon().await;
    if !soak.one_more("next").await {
        wrong.push("a task after the restart or its result never came".into());
    }
    reader.abort();
    let status = Soak::get(&soak.home, soak.ports[0], "status").unwrap();
    if starts(&soak) != before + 1 {
        wrong.push(format!("a restart started agents again: {status}"));
    }
    soak.end_daemon(libc::SIGTERM).await;
    let db = soak.ledger();
    let fine: String = db
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap();
    if fine != "ok" {
        wrong.push(format!("the ledger is damaged: {fine}"));
    }
    let events: u64 = db
        .query_row("SELECT count(*) FROM events", [], |r| r.get(0))
        .unwrap();
    let bytes = fs::metadata(soak.home.join("heldout.db")).unwrap().len();

    let mut watch = std::mem::take(&mut *watch.lock().unwrap());
    watch.status_us.sort_unstable();
    let status = [50, 95, 100].map(|percent| percentile(&watch.status_us, percent));
    for (what, value, most) in [
        ("ms for 95 of 100 status calls", status[1] as u64, 100),
        ("missed status calls", watch.missed as u64, 0),
        ("open files", files as u64, 80),
        ("MB of memory", rss / 1024, 200),
        ("bytes per event", bytes / events.max(1), 16_384),
    ] {
        if value > most {
            wrong.push(format!("{value} {what}, at most {most} allowed"));
        }
    }
    let tasks = soak.tasks();
    let count = |state: &str| tasks.iter().filter(|t| t.state == state).count();
    println!(
        "soak: {} tasks ({} done, {} failed, {} cancelled, {} blocked), {before} client starts, \
         {} messages, {faults} faults, {} daemon restarts",
        tasks.len(),
        count("done"),
        count("failed"),
        count("cancelled"),
        count("queued"),
        soak.messages().len(),
        watch.restore_ms.len().saturating_sub(1),
    );
    println!(
        "soak: status {:.1} ms median, {:.1} ms for 95 of 100, {:.1} ms worst of {}, restore {} ms worst, \
         settled in {:.1} s, {files} open files, {} MB of memory, ledger {} KB for {events} events",
        status[0],
        status[1],
        status[2],
        watch.status_us.len(),
        watch.restore_ms.iter().max().unwrap_or(&0),
        drained.as_secs_f64(),
        rss / 1024,
        bytes / 1024,
    );
    if wrong.is_empty() {
        fs::remove_dir_all(&soak.home).unwrap();
        println!("soak: PASS, seed {seed}");
        return;
    }
    for line in wrong.iter().take(40) {
        println!("soak: wrong: {line}");
    }
    println!(
        "soak: FAIL, seed {seed}, {} wrong, kept in {}",
        wrong.len(),
        soak.home.display()
    );
    panic!("the soak test failed");
}
