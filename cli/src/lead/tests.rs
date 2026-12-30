use super::*;
use futures_util::StreamExt;
use std::{
    env,
    ffi::CString,
    fs,
    io::Write,
    os::unix::fs::{PermissionsExt, symlink},
};
use tokio_util::codec::{FramedRead, LinesCodec};

// Linking the fixtures avoids launching a fresh copy under every probe deadline on macOS.
const OLD: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/old-client.sh");
const CURRENT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/stream-fixture.py"
);

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Client {
    dir: Fixture,
    tx: mpsc::Sender<Action>,
    events: mpsc::UnboundedReceiver<Value>,
    model: String,
}

impl Client {
    async fn start(driver: &str) -> Self {
        let dir = Fixture(env::temp_dir().join(format!("heldout-chat-{}", Uuid::new_v4())));
        fs::create_dir(&dir.0).unwrap();
        symlink(CURRENT, dir.0.join(driver)).unwrap();
        // With this pipe the fixture never sleeps. It waits for a word instead.
        let gate = CString::new(dir.0.join("gate").to_str().unwrap()).unwrap();
        // SAFETY: the path is a string that outlives the call.
        assert_eq!(unsafe { libc::mkfifo(gate.as_ptr(), 0o600) }, 0);
        Self::open(driver, dir).await
    }
    /// Open a chat in the folder that an earlier one left behind.
    async fn open(driver: &str, dir: Fixture) -> Self {
        let exe = dir.0.join(driver);
        let tools = Tools {
            codex: Some(exe.clone()),
            claude: Some(exe.clone()),
            agy: Some(exe),
            heldout: dir.0.join("heldout"),
            path: "/usr/bin:/bin".into(),
        };
        let model = match driver {
            "claude" => "claude-opus-5-5",
            "agy" => "gemini-4-neon",
            _ => "gpt-6.3-astra",
        }
        .to_owned();
        let opts = Open {
            driver: driver.into(),
            model: model.clone(),
            workspace: dir.0.clone(),
            solo: false,
            thread: None,
            run: None,
        };
        let (tx, rx) = mpsc::channel(5);
        let (out, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let emit = |value: Value| {
                // Only the session needs to know the process.
                if value["type"] == "process" {
                    return;
                }
                let _ = out.send(value);
            };
            if let Err(e) = drive(tools, &opts, RUN, rx, &emit).await {
                emit(json!({"type":"closed","message":e}));
            }
        });
        let mut client = Self {
            dir,
            tx,
            events,
            model,
        };
        client.event("ready").await;
        if driver == "codex" {
            // The fixture splits its servers over two pages.
            let tools = client.event("tools").await;
            assert_eq!(tools["computer"], true);
            assert_eq!(tools["servers"]["servers"].as_array().unwrap().len(), 2);
        }
        client
    }
    async fn event(&mut self, kind: &str) -> Value {
        let v = time::timeout(Duration::from_secs(10), self.events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(v["type"], kind, "{v}");
        v
    }
    async fn send(&mut self, text: &str) {
        self.submit(text, Vec::new()).await;
    }
    async fn submit(&mut self, text: &str, images: Vec<String>) {
        self.tx
            .send(Action::Send {
                text: text.into(),
                images,
                model: self.model.clone(),
                effort: "xhigh".into(),
            })
            .await
            .unwrap();
    }
}

fn steer(text: &str, turn: &str, id: &str) -> Action {
    Action::Steer {
        text: text.into(),
        images: Vec::new(),
        turn: turn.into(),
        id: id.into(),
    }
}

pub(super) async fn gone(pid: libc::pid_t) {
    time::timeout(Duration::from_secs(10), async {
        // SAFETY: signal 0 only asks whether the process still exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the process is still running");
}

/// A Codex conversation with the test on the server's side of the wire.
struct Wire {
    server: tokio::io::DuplexStream,
    lines: FramedRead<tokio::io::DuplexStream, LinesCodec>,
    tx: mpsc::Sender<Action>,
    events: mpsc::UnboundedReceiver<Value>,
}

/// The run of every chat here.
const RUN: &str = "r6c1e0a94b7d24f5f8a3b9d1c2e7f6054";

impl Wire {
    async fn open() -> Self {
        let (server, input) = tokio::io::duplex(8192);
        let (out, replies) = tokio::io::duplex(8192);
        let (tx, rx) = mpsc::channel(5);
        let (views, events) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let opts = Open {
                driver: "codex".into(),
                model: "gpt-6.3-astra".into(),
                workspace: "/work".into(),
                thread: None,
                run: None,
                solo: false,
            };
            let emit = |row| {
                let _ = views.send(row);
            };
            let result = conversation(out, input, &opts, RUN, rx, &emit).await;
            emit(json!({"type":"closed","message":format!("{result:?}")}));
        });
        let mut wire = Self {
            server,
            lines: FramedRead::new(replies, LinesCodec::new()),
            tx,
            events,
        };
        assert_eq!(wire.recv().await["method"], "initialize");
        wire.send(json!({"id":1,"result":{}})).await;
        assert_eq!(wire.recv().await["method"], "initialized");
        assert_eq!(wire.recv().await["method"], "thread/start");
        wire.send(json!({"id":2,"result":{"thread":{"id":"t"}}}))
            .await;
        assert_eq!(wire.event().await["type"], "ready");
        assert_eq!(wire.recv().await["method"], "mcpServerStatus/list");
        wire
    }
    async fn send(&mut self, msg: Value) {
        write(&mut self.server, msg).await.unwrap();
    }
    async fn recv(&mut self) -> Value {
        let line = time::timeout(Duration::from_secs(5), self.lines.try_next()).await;
        serde_json::from_str(&line.unwrap().unwrap().unwrap()).unwrap()
    }
    async fn event(&mut self) -> Value {
        let row = time::timeout(Duration::from_secs(5), self.events.recv()).await;
        row.unwrap().unwrap()
    }
    async fn act(&mut self, action: Action) {
        self.tx.send(action).await.unwrap();
    }
    /// Start a turn for the prompt "go".
    async fn turn(&mut self, id: &str) {
        self.act(Action::Send {
            text: "go".into(),
            images: Vec::new(),
            model: "gpt-6.3-astra".into(),
            effort: "xhigh".into(),
        })
        .await;
        let request = self.recv().await;
        assert_eq!(request["method"], "turn/start");
        self.send(json!({"id":request["id"],"result":{"turn":{"id":id}}}))
            .await;
        assert_eq!(self.event().await, json!({"type":"sent","turn":id}));
    }
    async fn finish(&mut self, id: &str, status: &str) {
        self.send(json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":id,"status":status}}}))
            .await;
        assert_eq!(self.event().await["status"], status);
    }
}

/// A chat that follows a script. `> verb rest` acts, `... line` skips to an event and every
/// other line must be the next event. `event` says how an event reads.
struct Chat {
    client: Client,
    turn: String,
    turns: HashSet<String>,
    answers: HashSet<String>,
    request: u64,
    pids: Vec<String>,
}

impl Chat {
    async fn start(driver: &str) -> Self {
        Self::with(Client::start(driver).await)
    }

    fn with(client: Client) -> Self {
        Self {
            client,
            turn: String::new(),
            turns: HashSet::new(),
            answers: HashSet::new(),
            request: 0,
            pids: Vec::new(),
        }
    }

    /// Close the chat, wait until its client has gone and open the folder again.
    async fn reopen(self) -> Self {
        let Client { dir, tx, .. } = self.client;
        let pid = fs::read_to_string(dir.0.join("pid")).unwrap();
        drop(tx);
        gone(pid.parse().unwrap()).await;
        Self::with(Client::open("claude", dir).await)
    }

    async fn follow(&mut self, script: &str) -> Result<()> {
        for step in script.split(" | ").map(str::trim) {
            if let Some(action) = step.strip_prefix("> ") {
                self.act(action).await;
                continue;
            }
            if let Some(log) = step.strip_prefix("compactions ") {
                self.compacted(log).await?;
                continue;
            }
            let (skip, wanted) = match step.strip_prefix("... ") {
                Some(wanted) => (true, wanted),
                None => (false, step),
            };
            let mut before = Vec::new();
            loop {
                let next = time::timeout(Duration::from_secs(10), self.client.events.recv()).await;
                let Ok(Some(event)) = next else {
                    return Err(format!("no {wanted:?} after {before:?}"));
                };
                let line = self.event(&event);
                if line == wanted {
                    break;
                }
                before.push(line);
                if !skip {
                    return Err(format!("{before:?} instead of {wanted:?}"));
                }
            }
        }
        Ok(())
    }

    async fn act(&mut self, action: &str) {
        let (verb, rest) = action.split_once(' ').unwrap_or((action, ""));
        let action = match verb {
            "send" => return self.client.send(rest).await,
            "steer" => steer(rest, &self.turn, "s"),
            "past" => steer(rest, "past", "s"),
            "interrupt" => Action::Interrupt,
            "stop" => Action::Stop,
            "allow" | "deny" => Action::Decide {
                request: self.request,
                allow: verb == "allow",
                choice: None,
                answers: HashMap::new(),
            },
            "close" => {
                self.client.tx = mpsc::channel(1).0;
                return;
            }
            "gone" => {
                for pid in self.pids.iter().flat_map(|pids| pids.split(' ')) {
                    gone(pid.parse().unwrap()).await;
                }
                return;
            }
            // The fixture ends its current wait with this word.
            "tell" => {
                let gate = self.client.dir.0.join("gate");
                let mut options = fs::OpenOptions::new();
                let mut gate = options.read(true).write(true).open(gate).unwrap();
                return gate.write_all(rest.as_bytes()).unwrap();
            }
            "seconds" => {
                time::pause();
                time::advance(Duration::from_secs(rest.parse().unwrap())).await;
                return time::resume();
            }
            _ => panic!("{action}"),
        };
        self.client.tx.send(action).await.unwrap();
    }

    /// The event in one line. Turns, answers and process IDs only say whether they repeat.
    fn event(&mut self, event: &Value) -> String {
        let text = |value: &Value| match value {
            Value::Null => String::new(),
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        let flag = |key: &str| if event[key] == true { key } else { "" }.to_owned();
        let kind = text(&event["type"]);
        let details = match kind.as_str() {
            "sent" | "background" => {
                self.turn = text(&event["turn"]);
                let again = !self.turns.insert(self.turn.clone());
                let again = if again { "in an old turn" } else { "" };
                vec![text(&event["steer"]), again.into()]
            }
            "session" => vec![text(&event["id"]).chars().next_back().unwrap().into()],
            "delta" => vec![self.output(text(&event["text"]))],
            "item" => {
                let item = &event["item"];
                let again =
                    item["role"] == "assistant" && !self.answers.insert(item["id"].to_string());
                let again = if again { "in an old answer" } else { "" };
                let words = self.output(text(&item["text"]));
                vec![words, text(&item["status"]), again.into()]
            }
            "progress" => vec![text(&event["phase"]), text(&event["detail"])],
            "done" => vec![
                text(&event["status"]),
                flag("continuing"),
                flag("accepted"),
                text(&event["message"]),
            ],
            "approval" => {
                self.request = event["request"].as_u64().unwrap();
                vec![text(&event["command"])]
            }
            "steered" => vec![text(&event["ok"])],
            "usage" => vec![text(&event["input"]), text(&event["output"])],
            "compaction" => vec![text(&event["state"])],
            "stopping" => vec![text(&event["after"])],
            "notice" | "error" | "closed" => vec![text(&event["message"])],
            _ => Vec::new(),
        };
        let details = details.into_iter().filter(|detail| !detail.is_empty());
        let line: Vec<_> = std::iter::once(kind.clone()).chain(details).collect();
        line.join(" ").trim_end().to_owned()
    }

    fn output(&mut self, text: String) -> String {
        if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit() || b == b' ') {
            return text;
        }
        let same = self.pids.last() == Some(&text);
        self.pids.push(text);
        if same { "the same pids" } else { "pids" }.into()
    }

    /// Every compaction the client wrote down, once there are this many words.
    async fn compacted(&self, wanted: &str) -> Result<()> {
        let log = || fs::read_to_string(self.client.dir.0.join("compactions")).unwrap_or_default();
        let words = || log().split_whitespace().collect::<Vec<_>>().join(" ");
        let more = async {
            while words().len() < wanted.len() {
                time::sleep(Duration::from_millis(10)).await;
            }
        };
        let _ = time::timeout(Duration::from_secs(10), more).await;
        let found = words();
        (found == wanted)
            .then_some(())
            .ok_or_else(|| format!("compactions {found:?} instead of {wanted:?}"))
    }
}

/// Follow every script with a client of its own and name the rows that failed.
async fn follow(rows: &[(&str, &str, &str)]) {
    let runs = rows.iter().map(|(name, driver, script)| async move {
        let failed = Chat::start(driver).await.follow(script).await.err()?;
        Some(format!("{driver}, {name}: {failed}"))
    });
    let runs = futures_util::stream::iter(runs).buffer_unordered(4);
    let failed: Vec<String> = runs
        .filter_map(|failed| async move { failed })
        .collect()
        .await;
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

/// What the fixture says to a message it has no case for.
macro_rules! answer {
    () => {
        "sent | session 2 | progress writing | delta Claude | delta **fixture** | delta  🧭
        | done completed"
    };
}

macro_rules! declined {
    () => {
        "notice Heldout declined a Claude permission request because it cannot show its full scope."
    };
}

// The rows below are shared behavior: what one client does at a step, every client has to do.
#[tokio::test]
async fn every_client_streams_its_answer_turn_by_turn() {
    follow(&[
        (
            "two turns, with a character split over two writes",
            "claude",
            concat!("> send hello 🧭 | ", answer!(), " | > send again | ", answer!()),
        ),
        (
            "two turns, with a character split over two writes",
            "agy",
            "> send hello 🧭 | sent | session 3 | progress writing | delta Antigravity | delta **fixture**
            | delta  🧭 | done completed
            | > send again | sent | session 3 | progress writing | delta Antigravity | delta **fixture**
            | delta  🧭 | done completed",
        ),
        (
            "a permission and a refusal, where a second answer or a late chunk changes nothing",
            "codex",
            "> send approve | sent | progress writing | delta Checking 🧭 | approval computer-use
            | > allow | > allow | item **Fixture accept** 🧭 | done completed accepted
            | > send approve | sent | progress writing | delta Checking 🧭 | approval computer-use
            | > deny | > deny | item **Fixture decline** 🧭 | done completed accepted",
        ),
    ])
    .await;
}

#[tokio::test]
async fn stop_ends_the_turn_and_its_tools_and_keeps_the_session() {
    follow(&[
        (
            "stop",
            "claude",
            "> send hold | sent | session 2 | progress writing | delta pids | > stop | done interrupted
            | > gone | > send hello 🧭 | sent | session 2",
        ),
        (
            "stop",
            "agy",
            "> send hold | sent | session 3 | progress writing | delta pids | > interrupt | done interrupted
            | > gone | > send instead | sent | session 3",
        ),
        (
            "stop",
            "codex",
            "> send hold | sent | progress writing | delta Checking 🧭 | > interrupt
            | done interrupted accepted | > send approve | sent | progress writing",
        ),
        (
            "stop while the client never pauses",
            "claude",
            "> send flood | sent | > stop | done interrupted",
        ),
        (
            "stop during background work takes back the waiting message",
            "claude",
            "> send notify | sent | session 2 | item Scheduled | done completed | background
            | > send later | > stop | ... done interrupted
            | > send resumed | sent | session 2 | item pids | done completed",
        ),
    ])
    .await;
}

#[tokio::test]
async fn a_follow_up_joins_only_the_running_turn_of_a_client_that_can_take_it() {
    follow(&[
        (
            "a turn that runs",
            "claude",
            "> send steer | sent | session 2 | > past more | steered false
            | > steer more | steered true | item Steered",
        ),
        (
            "a turn that runs",
            "codex",
            "> send hold | sent | progress writing | delta Checking 🧭 | > steer hold | steered true | included
            | > stop | done interrupted accepted | > steer hold | steered false",
        ),
        (
            "never",
            "agy",
            "> send hold | sent | session 3 | progress writing | delta pids | > steer more | steered false",
        ),
        (
            "an open approval comes first",
            "claude",
            concat!(
                "> send approve | sent | session 2 | ", declined!(),
                " | approval python3 -m unittest tests.test_slug | resolved | ", declined!(),
                " | approval python3 -m unittest tests.test_slug | > steer more | steered false
                | > allow | item Fixture allow | usage 7 3 | done completed",
            ),
        ),
        (
            "during the final answer it gets a turn of its own",
            "claude",
            "> send late-steer | sent | session 2 | item First answer | > steer more | usage 4 2
            | done completed continuing | sent s | session 2 | item Second answer | done completed",
        ),
        (
            "a notice that Claude replays confirms nothing",
            "claude",
            "> send replays | sent | > steer more | item First answer | session 2
            | done completed continuing | sent s | session 2 | item Second answer | done completed",
        ),
        (
            "a second message is not a follow-up",
            "claude",
            "> send late-interrupt | sent | session 2 | > send extra
            | notice Message not sent. Wait for this turn to finish.
            | > interrupt | item Already done | usage 11 2 | done completed",
        ),
    ])
    .await;
}

#[tokio::test]
async fn a_claude_interrupt_ends_the_turn_the_way_claude_reports_it() {
    follow(&[
        (
            "too late, so the answer and its usage stay",
            "claude",
            "> send late-interrupt | sent | session 2 | > interrupt | item Already done | usage 11 2
            | done completed
            | > send instead | sent | item Replaced in place | session 2 | done completed",
        ),
        (
            "queued with the prompt",
            "claude",
            "> send late-interrupt | > interrupt | sent | session 2 | item Already done | usage 11 2
            | done completed
            | > send instead | sent | item Replaced in place | session 2 | done completed",
        ),
        (
            "after a follow-up",
            "claude",
            "> send steer | sent | session 2 | > steer more | steered true | item Steered
            | > interrupt | done interrupted
            | > send instead | sent | item Replaced in place | session 2 | done completed",
        ),
        (
            "refused, so the turn and the process go on",
            "claude",
            "> send reject-interrupt | sent | session 2 | > interrupt | interrupt_failed | item pids
            | done completed | > send leave | sent | session 2 | item the same pids | done completed",
        ),
        (
            "with a closed pipe, so the next message resumes the session by its ID",
            "claude",
            "> send interrupt-closed | sent | session 2 | > interrupt | done interrupted
            | > send instead | sent | session 2 | item Resumed | done completed",
        ),
    ])
    .await;
}

// This row moves the clock, so it cannot share it with the others.
#[tokio::test]
async fn an_interrupt_drains_a_queued_follow_up_and_leaves_its_turn_no_deadline() {
    follow(&[(
        "a turn that outlasts the limits of the interrupt and of a start",
        "claude",
        "> send queued-interrupt | sent | session 2 | > steer more | > interrupt
        | done interrupted continuing | sent s | session 2 | > seconds 100 | quiet | > tell answer
        | quiet | item Queued answer | done completed
        | > send instead | sent | item Replaced in place | session 2 | done completed",
    )])
    .await;
}

#[tokio::test]
async fn claude_works_between_turns_until_the_chat_closes() {
    follow(&[
        (
            "a background turn takes tools, permissions and a follow-up",
            "claude",
            "> send notify | sent | session 2 | item Scheduled | done completed | background | session 2
            | item mcp__heldout__roles_list inProgress | item mcp__heldout__roles_list completed
            | approval python3 -m unittest tests.test_slug | > deny | > steer more | steered true
            | item Background answer | done completed",
        ),
        (
            "output before the echo has a turn of its own",
            "claude",
            "> send background | sent | session 2 | item pids | done completed
            | > send behind | session 2 | background | item Background answer | done completed continuing
            | sent | session 2 | item User answer | done completed",
        ),
        (
            "the client and its tools stay until the end",
            "claude",
            "> send background | sent | session 2 | item pids | done completed
            | > send <heldout source=\"workers\">\nQuestion\n</heldout>
            | sent | session 2 | item the same pids | done completed | > close | > gone",
        ),
        (
            "Heldout's own tools need no approval",
            "claude",
            "> send worker-tools | sent | session 2 | item Sent | done completed",
        ),
    ])
    .await;
}

#[tokio::test]
async fn a_message_to_claude_counts_as_sent_once_claude_names_it() {
    follow(&[
        (
            "after a compaction",
            "claude",
            "> send compact | session 2 | progress compacting | progress | sent | item compact
            | done completed | > send compact-stop | session 2 | progress compacting | > stop
            | done interrupted",
        ),
        (
            "before a retry, which names its reason",
            "claude",
            "> send overload | session 2 | sent
            | progress retrying Claude is overloaded. Attempt 1 of 10.
            | progress retrying Claude is overloaded. Attempt 2 of 10.
            | item Late answer | done completed",
        ),
        (
            "after the notice of an old task, in a new process and in a running one",
            "claude",
            "> send leftover | session 2 | session 2 | sent | item Real answer | done completed
            | > send leftover | session 2 | session 2 | sent | item Real answer | done completed",
        ),
        (
            "a command that is never echoed, twice, and a new session",
            "claude",
            "> send /context | session 2 | sent | usage 0 0 | item Context usage | done completed
            | > send /compact | progress compacting | progress | session 2 | sent | usage 0 0 | done completed
            | > send /context | session 2 | sent | usage 0 0 | item Context usage | done completed
            | > send /compact | progress compacting | progress | session 2 | sent | usage 0 0 | done completed
            | > send /clear | session 4 | sent | usage 0 0 | done completed",
        ),
    ])
    .await;
}

// The freeze of 2026-12-22: a long chat compacts for a minute before it answers.
#[tokio::test]
async fn a_long_compaction_shows_at_once_and_runs_only_when_needed() {
    follow(&[
        (
            "a follow-up joins the turn that compacts",
            "claude",
            "> send packed chat | sent | session 2 | progress compacting | > steer and this | > tell message
            | ... steered true | ... item Answered packed chat + and this | ... done completed
            | compactions started finished",
        ),
        (
            "stop waits for it, and the next message needs no second one",
            "claude",
            concat!(
                "> send packed chat | sent | session 2 | progress compacting | > stop | stopping compaction
                | > tell interrupt | ... done interrupted | compactions started finished
                | > send packed again | ", answer!(), " | compactions started finished",
            ),
        ),
        (
            "a second stop ends it, so the next message compacts again",
            "claude",
            "> send packed chat | sent | session 2 | progress compacting | > stop | > stop
            | stopping compaction | done interrupted
            | > send packed chat | ... progress compacting | compactions started started",
        ),
        (
            "a full chat compacts between turns, once",
            "claude",
            concat!(
                "> send fill | ", answer!(), " | compaction started | > tell finish | compaction done
                | > send packed after | ", answer!(), " | > send packed after | ", answer!(),
                " | compactions started finished",
            ),
        ),
        (
            "a message waits behind it, and stop takes only the message back",
            "claude",
            concat!(
                "> send fill | ", answer!(), " | compaction started
                | > send never mind | progress compacting | > stop | done interrupted
                | > send next | progress compacting | > tell finish | progress | session 2 | compaction done | sent
                | ... item Answered next | ... done completed | compactions started finished",
            ),
        ),
        (
            "one with nothing to do ends without a status, and stop ends the turn behind it",
            "claude",
            concat!(
                "> send fill nothing | ", answer!(), " | compaction started
                | > send late-interrupt | progress compacting | > tell finish | session 2 | progress | compaction done
                | sent | session 2 | > stop | done interrupted",
            ),
        ),
        (
            "it ends with its process",
            "claude",
            concat!(
                "> send fill | ", answer!(), " | compaction started
                | > send never mind | progress compacting | > tell crash
                | done failed Claude Code exited without returning a result. Exit code 17. The next message starts a new process.
                | compaction done",
            ),
        ),
    ])
    .await;
}

#[tokio::test]
async fn closing_a_chat_ends_its_compaction_and_the_next_one_shows() {
    let mut chat = Chat::start("claude").await;
    chat.follow("> send packed chat | sent | session 2 | progress compacting")
        .await
        .unwrap();
    let mut chat = chat.reopen().await;
    // The second compaction is the one that Heldout starts between turns.
    chat.follow(
        "> send packed chat | sent | session 2 | progress compacting | > tell finish
        | ... item Answered packed chat | ... done completed | compactions started started finished
        | > send fill | ... done completed | compaction started
        | compactions started started finished started",
    )
    .await
    .unwrap();
    let mut chat = chat.reopen().await;
    chat.follow(
        "> send packed later | sent | session 2 | progress compacting | > tell finish
        | ... done completed | compactions started started finished started started finished",
    )
    .await
    .unwrap();
}

// A long lead turn shows its words and calls as they arrive, and stops claiming to think
// while it waits inside the turn.
#[tokio::test]
async fn a_long_claude_turn_shows_text_and_calls_before_it_ends() {
    follow(&[(
        "everything before the wait shows before it ends",
        "claude",
        "> send long | sent | session 2 | progress thinking | progress writing | delta Starting a worker.
        | item mcp__heldout__worker_start inProgress | item mcp__heldout__worker_start inProgress | progress
        | item mcp__heldout__worker_start completed
        | > tell finish | progress writing | delta The worker finished. | done completed",
    )])
    .await;
}

#[tokio::test]
async fn a_failed_turn_says_why_without_secrets_and_the_next_one_starts_clean() {
    follow(&[
        (
            "the reason of the turn",
            "codex",
            "> send fail | sent | done failed accepted Fixture turn failed",
        ),
        (
            "what the client wrote to its error output, once",
            "codex",
            "> send diagnostic | sent | usage 0 0
            | done failed accepted Turn failed.\nModel unavailable API_KEY=[hidden]
            | > send fail | sent | done failed accepted Fixture turn failed",
        ),
        (
            "after its last retry",
            "codex",
            "> send retry | sent | progress retrying
            | done failed accepted The server is still busy. Send another message to continue.
            | > send review | sent | item python3 -m unittest tests.test_slug inProgress
            | approval python3 -m unittest tests.test_slug | > deny
            | item python3 -m unittest tests.test_slug declined | progress writing",
        ),
        (
            "an answer that is no JSON",
            "codex",
            "> send malformed | closed Invalid Codex response.",
        ),
        (
            "an error of the API",
            "claude",
            "> send api-failure | sent | session 2 | usage 0 0
            | done failed Model retired. API_KEY=[hidden]",
        ),
        (
            "before a session, so the message was never sent",
            "agy",
            "> send refused | done failed Antigravity could not complete the turn.",
        ),
    ])
    .await;
}

#[tokio::test]
async fn a_client_without_a_login_names_the_command_and_every_other_refusal_keeps_its_reason() {
    follow(&[
        (
            "signed out, and the next message starts a new process",
            "claude",
            "> send background | sent | session 2 | item pids | done completed
            | > send signed-out | sent | session 2 | usage 0 0
            | done failed Claude Code is not signed in. Run claude auth login in a terminal, then send the message again.
            | > send resumed | sent | session 2 | item pids | done completed",
        ),
        (
            "an expired login",
            "claude",
            "> send background | sent | session 2 | item pids | done completed
            | > send expired | sent | session 2 | usage 0 0
            | done failed Login expired · Please run claude auth login in a terminal
            | > send resumed | sent | session 2 | item pids | done completed",
        ),
        (
            "signed out",
            "codex",
            "> send signed-out | sent
            | done failed accepted Codex is not signed in. Run codex login in a terminal, then send the message again.",
        ),
        (
            "a revoked login",
            "codex",
            "> send revoked | sent
            | done failed accepted unexpected status 401 Unauthorized\nERROR failed to connect to Responses WebSocket
            | > send fail | sent | done failed accepted Fixture turn failed",
        ),
        (
            "a provider without a login",
            "codex",
            "> send custom | sent
            | done failed accepted unexpected status 401 Unauthorized\nERROR failed to connect to Responses WebSocket",
        ),
        (
            "signed out",
            "agy",
            "> send signed-out
            | done failed Antigravity is not signed in. Run agy login in a terminal, then send the message again.",
        ),
        (
            "a server without a login",
            "agy",
            "> send no-answer
            | done failed Antigravity could not complete the turn. Exit code 1.\ngithub: authentication required. Run 'antigravity' to log in, then retry.",
        ),
    ])
    .await;
}

#[tokio::test]
async fn a_client_that_is_not_installed_names_its_page_and_a_broken_codex_does_not() {
    let dir = tempfile::tempdir().unwrap();
    let broken = dir.path().join("codex");
    fs::write(&broken, "#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&broken, fs::Permissions::from_mode(0o700)).unwrap();
    // docs/index.md has the same pages and commands under "Provider clients".
    let clients = [
        (
            "claude",
            "claude-opus-5-5",
            "https://code.claude.com/docs/en/quickstart",
            "claude auth login",
        ),
        (
            "agy",
            "gemini-4-neon",
            "https://antigravity.google/docs/getting-started/?tab=cli",
            "agy login",
        ),
        (
            "codex",
            "gpt-6.3-astra",
            "https://learn.chatgpt.com/docs/codex/cli",
            "codex login",
        ),
    ];
    let broken = [(clients[2], Some(broken))];
    for ((driver, model, page, command), codex) in clients
        .map(|client| (client, None))
        .into_iter()
        .chain(broken)
    {
        let installed = codex.is_some();
        let tools = Tools {
            codex,
            claude: None,
            agy: None,
            heldout: dir.path().join("heldout"),
            path: "".into(),
        };
        let options = Open {
            driver: driver.into(),
            model: model.into(),
            workspace: dir.path().into(),
            solo: false,
            thread: None,
            run: None,
        };
        let (tx, rx) = mpsc::channel(1);
        let send = Action::Send {
            text: "hi".into(),
            images: Vec::new(),
            model: model.into(),
            effort: "high".into(),
        };
        tx.send(send).await.unwrap();
        drop(tx);
        let said = std::sync::Mutex::new(Value::Null);
        let emit = |event: Value| {
            if event["type"] == "error" {
                *said.lock().unwrap() = event["message"].clone();
            }
        };
        let ended = drive(tools, &options, RUN, rx, &emit).await;
        let said = said.into_inner().unwrap();
        let said = ended.err().unwrap_or_else(|| said.as_str().unwrap().into());
        if installed {
            assert_eq!(
                said,
                "Could not configure Codex. Check the local Codex installation and project settings."
            );
            continue;
        }
        let name = crate::commands::driver_name(driver);
        assert_eq!(
            said,
            format!("{name} is not installed. See {page} to install it.")
        );
        let signed_out = crate::harness::signed_out(driver);
        assert!(signed_out.contains(&format!("Run {command} in a terminal")));
    }
}

#[tokio::test]
async fn an_error_of_codex_shows_once_however_the_turn_ends() {
    let error = |text: &str| json!({"method":"error","params":{"threadId":"t","turnId":"1","willRetry":false,"error":{"message":text}}});
    for (status, repeated, notice, message) in [
        (
            "failed",
            json!({"message":"Broken"}),
            false,
            json!("Broken"),
        ),
        ("failed", Value::Null, false, json!("Broken")),
        ("completed", Value::Null, true, Value::Null),
        ("interrupted", Value::Null, true, Value::Null),
    ] {
        let mut wire = Wire::open().await;
        wire.turn("1").await;
        wire.send(error("Broken")).await;
        wire.send(json!({"method":"turn/completed","params":{"threadId":"t",
            "turn":{"id":"1","status":status,"error":repeated}}}))
            .await;
        if notice {
            let shown = wire.event().await;
            assert_eq!(shown, json!({"type":"notice","message":"Broken"}));
        }
        let done = wire.event().await;
        assert_eq!(
            (&done["type"], &done["status"]),
            (&"done".into(), &status.into())
        );
        assert_eq!(done["message"], message, "{status}");
    }
    // Without the end of the turn, nothing else would show it.
    let mut wire = Wire::open().await;
    wire.turn("1").await;
    wire.send(error("Broken")).await;
    wire.server.shutdown().await.unwrap();
    assert_eq!(wire.event().await["message"], "Broken");
    assert_eq!(wire.event().await["type"], "closed");
}

#[tokio::test]
async fn a_refused_codex_turn_waits_for_the_login_and_a_signed_out_one_ends_the_process() {
    let signed_out = crate::harness::signed_out("codex");
    let account = json!({"account":null,"requiresOpenaiAuth":true});
    for (answer, message, end) in [
        (Some(json!({"result":account})), signed_out, Some("Ok(())")),
        (
            Some(json!({"error":{"message":"No such method"}})),
            "401",
            None,
        ),
        (None, "401", Some("Err")),
    ] {
        let mut wire = Wire::open().await;
        wire.turn("1").await;
        wire.send(json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"1","status":"failed",
            "error":{"message":"401","codexErrorInfo":"unauthorized"}}}}))
            .await;
        let asked = wire.recv().await;
        assert_eq!(asked["method"], "account/read");
        match answer {
            Some(mut answer) => {
                answer["id"] = asked["id"].clone();
                wire.send(answer).await;
            }
            None => wire.server.shutdown().await.unwrap(),
        }
        assert_eq!(wire.event().await["message"], message);
        match end {
            Some(end) => {
                let closed = wire.event().await;
                assert!(
                    closed["message"].as_str().unwrap().starts_with(end),
                    "{closed}"
                );
            }
            None => wire.turn("2").await,
        }
    }
}

#[tokio::test]
async fn a_client_that_crashes_reports_its_exit_code_and_a_redacted_end_of_its_errors() {
    for (driver, script, kind, status) in [
        (
            "claude",
            "> send crash | sent | session 2 | usage 0 0",
            "done",
            json!("failed"),
        ),
        (
            "agy",
            "> send crash | sent | session 3",
            "done",
            json!("failed"),
        ),
        ("codex", "> send crash | sent", "closed", Value::Null),
    ] {
        let mut chat = Chat::start(driver).await;
        chat.follow(script).await.expect(driver);
        let end = chat.client.event(kind).await;
        assert_eq!(end["status"], status, "{driver}");
        let reason = end["message"].as_str().unwrap();
        assert!(
            reason.contains("Exit code 17.") && reason.contains("Sign-in failed"),
            "{driver}: {reason}"
        );
        // Half a row on its output is no answer.
        assert!(
            !reason.contains("Invalid") && !reason.contains("malformed"),
            "{driver}: {reason}"
        );
        assert!(!reason.contains("PRIVATE") && !reason.contains("old detail"));
        assert!(reason.len() < 4600, "{driver}");
    }
}

#[tokio::test]
async fn a_full_turn_of_each_client_shows_text_tools_plan_and_usage() {
    for (driver, phases, details, plan, input) in [
        (
            "codex",
            json!(["thinking", "", "writing"]),
            json!(["Reading src/slug.py"]),
            json!("completed"),
            1536,
        ),
        (
            "claude",
            json!(["thinking", "writing"]),
            json!(["1s"]),
            Value::Null,
            1024,
        ),
        ("agy", json!(["writing"]), json!([]), Value::Null, 1536),
    ] {
        let mut client = Client::start(driver).await;
        client.send("demo").await;
        client.event("sent").await;
        let mut text = HashMap::<String, String>::new();
        let mut tools = HashMap::<String, String>::new();
        let mut seen = (Vec::new(), Vec::new());
        let mut last = HashMap::new();
        let mut chunks = 0;
        let end = loop {
            let event = time::timeout(Duration::from_secs(10), client.events.recv());
            let event = event.await.expect(driver).unwrap();
            let item = &event["item"];
            let kind = event["type"].as_str().unwrap().to_owned();
            match kind.as_str() {
                "session" => {}
                "progress" if event["detail"].is_string() => {
                    assert_eq!(tools[&event["id"].to_string()], "inProgress", "{driver}");
                    seen.1.push(event["detail"].clone());
                }
                "progress" => seen.0.push(event["phase"].clone()),
                "usage" | "plan" => {
                    last.insert(kind, event);
                }
                "delta" => {
                    chunks += 1;
                    let body = text.entry(event["id"].to_string()).or_default();
                    body.push_str(event["text"].as_str().unwrap());
                }
                "item" if item["role"] == "activity" => {
                    let status = item["status"].as_str().unwrap().into();
                    tools.insert(item["id"].to_string(), status);
                }
                "item" => {
                    let body = item["text"].as_str().unwrap().into();
                    text.insert(item["id"].to_string(), body);
                }
                "done" => break event,
                _ => panic!("{driver} {event}"),
            }
        };
        assert_eq!(end["status"], "completed", "{driver}");
        assert!(chunks > 10, "{driver}");
        let states: Vec<_> = tools.values().collect();
        assert_eq!(states, ["completed", "completed"], "{driver}");
        assert_eq!(text.len(), 2, "{driver} {text:?}");
        let whole =
            |s: &&String| s.contains("Slug tests passed 🧭") && s.ends_with("No files changed.");
        assert_eq!(text.values().filter(whole).count(), 1, "{driver}");
        assert_eq!(
            json!([seen.0, seen.1]),
            json!([phases, details]),
            "{driver}"
        );
        let steps = last
            .get("plan")
            .map(|plan| plan["steps"][1]["status"].clone());
        assert_eq!(steps.unwrap_or_default(), plan, "{driver}");
        assert_eq!(last["usage"]["input"], input, "{driver}");
        assert_eq!(last["usage"]["output"], 256, "{driver}");
    }
}

#[tokio::test]
async fn concurrent_cua_prompts_keep_their_own_wire_ids() {
    let mut client = Client::start("codex").await;
    client.send("burst").await;
    client.event("sent").await;
    let mut requests = HashSet::new();
    let mut marks = HashSet::new();
    for _ in 0..10 {
        let review = client.event("approval").await;
        requests.insert(review["request"].as_u64().unwrap());
        marks.insert(review["batch"].as_str().unwrap().to_owned());
    }
    assert_eq!(marks.len(), 1);
    assert_eq!(requests.len(), 10);
    for request in requests {
        client
            .tx
            .send(Action::Decide {
                request,
                allow: true,
                choice: Some("once".into()),
                answers: HashMap::new(),
            })
            .await
            .unwrap();
    }
    let mut received = false;
    loop {
        let event = time::timeout(Duration::from_secs(5), client.events.recv())
            .await
            .unwrap()
            .unwrap();
        match event["type"].as_str() {
            Some("item") => received = event["item"]["text"] == "All ten requests answered once.",
            Some("done") => {
                assert_eq!(event["status"], "completed");
                break;
            }
            Some("progress") => (),
            _ => panic!("unexpected response {event}"),
        }
    }
    assert!(received);
}

#[tokio::test]
async fn codex_file_approvals_follow_only_the_live_turn_and_item() {
    let opts = Open {
        driver: "codex".into(),
        model: "gpt-6.3-astra".into(),
        workspace: "/work".into(),
        thread: None,
        run: None,
        solo: false,
    };
    let (tx, rx) = mpsc::channel(5);
    let (views, mut prompts) = mpsc::unbounded_channel();
    let emit = |row: Value| match row["type"].as_str() {
        Some("ready" | "done") => tx
            .try_send(Action::Send {
                text: "edit".into(),
                images: Vec::new(),
                model: opts.model.clone(),
                effort: "xhigh".into(),
            })
            .unwrap(),
        Some("approval" | "resolved") => views.send(row).unwrap(),
        _ => {}
    };
    let (mut server, input) = tokio::io::duplex(8192);
    let (out, replies) = tokio::io::duplex(8192);
    let mut lines = FramedRead::new(replies, LinesCodec::new());
    let mut send = async |msg: Value| write(&mut server, msg).await.unwrap();
    let mut recv = async || -> Value {
        serde_json::from_str(&lines.try_next().await.unwrap().unwrap()).unwrap()
    };
    let start = |id: &str| {
        json!({"method":"item/started","params":{
        "threadId":"t","turnId":"one","item":{"type":"fileChange","status":"inProgress",
        "id":id,"changes":[{"path":id,"kind":{"type":"add"},"diff":"hidden"}]}}})
    };
    let approval = |id: u64, item: &str| {
        json!({"id":id,"method":permissions::EDIT,
        "params":{"threadId":"t","turnId":"one","itemId":item}})
    };
    let script = async {
        send(json!({"id":1,"result":{}})).await;
        send(json!({"id":2,"result":{"thread":{"id":"t"}}})).await;
        for method in [
            "initialize",
            "initialized",
            "thread/start",
            "mcpServerStatus/list",
        ] {
            assert_eq!(recv().await["method"], method);
        }
        let turn = recv().await;
        send(json!({"id":turn["id"],"result":{"turn":{"id":"one"}}})).await;
        for id in ["a", "b", "carry", "duplicate", "duplicate"] {
            send(start(id)).await;
        }
        for (key, value) in [
            ("threadId", json!("other")),
            ("turnId", json!("past")),
            ("turnId", Value::Null),
        ] {
            let mut foreign = start("foreign");
            foreign["params"][key] = value.clone();
            send(foreign).await;
            let mut wrong = approval(1, "a");
            wrong["params"][key] = value;
            send(wrong).await;
            assert_eq!(recv().await["result"]["decision"], "decline");
        }
        let mut conflicting = start("conflict");
        conflicting["params"]["itemId"] = "other".into();
        send(conflicting).await;
        for id in ["foreign", "duplicate", "missing", "conflict"] {
            send(approval(2, id)).await;
            assert_eq!(recv().await["result"]["decision"], "decline");
        }
        send(json!({"method":"item/fileChange/patchUpdated","params":{"threadId":"t",
            "turnId":"one","itemId":"b","changes":[{"path":"b","kind":{"type":"update","movePath":"c"}}]}})).await;
        send(approval(3, "a")).await;
        send(approval(4, "b")).await;
        let a = prompts.recv().await.unwrap();
        let b = prompts.recv().await.unwrap();
        assert_eq!(a["command"], "add a");
        assert_eq!(b["command"], "update b\nmove to c");
        // Completion must withdraw the prompt even without a renderable item.
        send(json!({"method":"item/completed","params":{
            "threadId":"t","turnId":"one","item":{"id":"a"}}}))
        .await;
        assert_eq!(
            prompts.recv().await.unwrap(),
            json!({"type":"resolved","request":a["request"]})
        );
        assert_eq!(
            recv().await,
            json!({"id":3,"result":{"decision":"decline"}})
        );
        for view in [a, b] {
            tx.try_send(Action::Decide {
                request: view["request"].as_u64().unwrap(),
                allow: true,
                choice: None,
                answers: HashMap::new(),
            })
            .unwrap();
        }
        assert_eq!(recv().await, json!({"id":4,"result":{"decision":"accept"}}));
        send(start("a")).await;
        for id in ["a", "b"] {
            send(approval(5, id)).await;
            assert_eq!(recv().await["result"]["decision"], "decline");
        }
        send(start("first")).await;
        send(start("second")).await;
        send(approval(6, "first")).await;
        let first = prompts.recv().await.unwrap();
        send(approval(6, "second")).await;
        assert_eq!(recv().await["result"]["decision"], "decline");
        assert_eq!(
            prompts.recv().await.unwrap(),
            json!({"type":"resolved","request":first["request"]})
        );
        send(json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"one","status":"completed"}}})).await;
        let turn = recv().await;
        assert_eq!(turn["method"], "turn/start");
        send(json!({"id":turn["id"],"result":{"turn":{"id":"two"}}})).await;
        let mut stale = approval(7, "carry");
        stale["params"]["turnId"] = "two".into();
        send(stale).await;
        assert_eq!(recv().await["result"]["decision"], "decline");
    };
    time::timeout(Duration::from_secs(3), async {
        tokio::select! {
            result = conversation(out, input, &opts, "run", rx, &emit) => panic!("{result:?}"),
            () = script => {}
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn an_old_explicit_claude_reports_the_requirement_before_launch() {
    let mut client = Client::start("claude").await;
    let exe = client.dir.0.join("claude");
    fs::remove_file(&exe).unwrap();
    symlink(OLD, &exe).unwrap();
    client.model = "claude-opus-5-6".into();
    client.send("start").await;
    let error = client.event("error").await;
    let message = error["message"].as_str().unwrap();
    assert!(!message.starts_with("heldout:"), "{message}");
    assert!(message.contains("needs Claude Code 2.1.354 or later"));
    assert!(message.contains("2.1.353"), "{message}");
    assert!(!client.dir.0.join("launched").exists());

    fs::remove_file(&exe).unwrap();
    symlink(CURRENT, &exe).unwrap();
    client.send("leave").await;
    client.event("sent").await;
    client.event("session").await;
    client.event("item").await;
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn claude_resumes_the_same_session_on_exit_or_route_change() {
    let mut client = Client::start("claude").await;
    let mut last = None;
    for (text, model, effort) in [
        ("leave", "claude-opus-5-6", "medium"),
        ("resumed", "claude-opus-5-6", "medium"),
        ("resumed", "claude-opus-5-6", "high"),
        ("resumed", "claude-sonnet-5-6", "high"),
    ] {
        client
            .tx
            .send(Action::Send {
                text: text.into(),
                model: model.into(),
                effort: effort.into(),
                images: vec![],
            })
            .await
            .unwrap();
        client.event("sent").await;
        client.event("session").await;
        let row = client.event("item").await;
        let pid = row["item"]["text"].as_str().unwrap().parse().unwrap();
        assert_eq!(client.event("done").await["status"], "completed");
        if let Some(old) = last {
            assert_ne!(old, pid);
            gone(old).await;
        }
        last = Some(pid);
    }
    client.tx.send(Action::Stop).await.unwrap();
    gone(last.unwrap()).await;
}

#[test]
fn raw_protocol_and_hidden_reasoning_do_not_cross_the_bridge() {
    assert!(serde_json::from_value::<Action>(json!({"type":"rpc","method":"shell"})).is_err());
    let items = transcript(
        &json!({"turns":[{"items":[{"id":"r","type":"reasoning","text":"hidden"},{"id":"a","type":"agentMessage","text":"safe"}]}]}),
    );
    assert_eq!(
        items,
        vec![json!({"role":"assistant","text":"safe","id":"a"})]
    );
}

#[tokio::test]
async fn codex_echoes_image_only_and_mixed_steers() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    for (id, text) in [("only", ""), ("mixed", "look")] {
        wire.act(Action::Steer {
            text: text.into(),
            turn: "one".into(),
            id: id.into(),
            images: vec!["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==".into()],
        })
        .await;
        let request = wire.recv().await;
        wire.send(json!({"id":request["id"],"result":{"turnId":"one"}}))
            .await;
        wire.send(json!({"method":"item/completed","params":{"threadId":"t","turnId":"one",
            "item":{"type":"userMessage","id":id,"clientId":id,"content":request["params"]["input"]}}})).await;
        assert_eq!(wire.event().await, steered(id, "one", true));
        assert_eq!(
            wire.event().await,
            json!({"type":"included","id":id,"turn":"one"})
        );
    }
}

#[tokio::test]
async fn a_steer_counts_once_its_turn_takes_it_in_and_never_changes_the_turn() {
    let mut wire = Wire::open().await;
    wire.act(steer("go", "one", "early")).await;
    assert_eq!(wire.event().await, steered("early", "one", false));
    wire.turn("one").await;
    for (text, turn, id) in [("go", "past", "a"), (" ", "one", "b"), ("go", "one", "c d")] {
        wire.act(steer(text, turn, id)).await;
        assert_eq!(wire.event().await, steered(id, turn, false));
    }
    for mut reply in [
        json!({"error":{"code":-32600,"message":"PRIVATE"}}),
        json!({"result":{"turnId":"other"}}),
        json!({"result":{}}),
        json!({"result":{"turnId":"one"}}),
    ] {
        wire.act(steer("go", "one", "s")).await;
        let request = wire.recv().await;
        assert_eq!(request["method"], "turn/steer");
        assert_eq!(
            request["params"],
            json!({"threadId":"t","expectedTurnId":"one","clientUserMessageId":"s","input":images::codex("go", &[]).unwrap()})
        );
        // Sending is not an acknowledgement, and the next steer waits for one.
        wire.act(steer("go", "one", "next")).await;
        assert_eq!(wire.event().await, steered("next", "one", false));
        reply["id"] = request["id"].clone();
        let acknowledged = reply["result"]["turnId"] == "one";
        wire.send(reply).await;
        if !acknowledged {
            assert_eq!(wire.event().await, steered("s", "one", false));
        }
    }

    let echo = |turn: &str, id: &str| {
        json!({"method":"item/completed","params":{"threadId":"t","turnId":turn,"item":{
            "type":"userMessage","id":id,"content":[{"type":"text","text":"go"}]}}})
    };
    // The first echo is the prompt that started the turn, so the same words still wait.
    wire.send(echo("one", "prompt")).await;
    wire.send(
        json!({"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"one",
        "itemId":"m","delta":"x"}}),
    )
    .await;
    assert_eq!(wire.event().await["type"], "progress");
    assert_eq!(wire.event().await["type"], "delta");
    wire.send(echo("one", "steer")).await;
    wire.send(echo("one", "steer")).await;
    let included = |turn: &str| json!({"type":"included","id":"s","turn":turn});
    assert_eq!(wire.event().await, steered("s", "one", true));
    assert_eq!(wire.event().await, included("one"));
    wire.finish("one", "completed").await;

    // An acknowledgement can trail the echo and the turn. Only the echo says whether the turn took the message in.
    let mut open = Vec::new();
    for turn in ["two", "three"] {
        wire.turn(turn).await;
        wire.send(echo(turn, "prompt")).await;
        // After the echo the next message needs no reply, and one that an earlier turn left open blocks nothing.
        wire.act(steer("go", turn, "s")).await;
        open.push((turn, wire.recv().await["id"].clone()));
        wire.send(echo(turn, "steer")).await;
        assert_eq!(wire.event().await, steered("s", turn, true));
        assert_eq!(wire.event().await, included(turn));
        wire.act(steer("go", turn, "unread")).await;
        open.push((turn, wire.recv().await["id"].clone()));
        wire.finish(turn, "completed").await;
    }
    for (turn, id) in open {
        wire.send(json!({"id":id,"result":{"turnId":turn}})).await;
    }
    assert_eq!(wire.event().await, steered("unread", "three", false));
    wire.turn("four").await;
}

// Codex 0.179.0 starts a compaction that Stop ended again with the next message, and drops a message that it
// had acknowledged meanwhile.
#[tokio::test]
async fn stop_waits_until_codex_has_compacted_and_returns_what_it_did_not_read() {
    let mut wire = Wire::open().await;
    let compaction = |turn: &str, state: &str| {
        json!({"method":format!("item/{state}"),"params":{"threadId":"t","turnId":turn,
            "item":{"type":"contextCompaction","id":"c"}}})
    };
    let interrupt = |turn: &str| json!({"threadId":"t","turnId":turn});
    // Whether the compaction ends, or the user stops again.
    for (turn, again) in [("one", false), ("two", true)] {
        wire.turn(turn).await;
        wire.send(compaction(turn, "started")).await;
        assert_eq!(wire.event().await["phase"], "compacting");
        assert_eq!(wire.event().await["type"], "item");
        wire.act(steer("more", turn, "s")).await;
        let request = wire.recv().await;
        wire.send(json!({"id":request["id"],"result":{"turnId":turn}}))
            .await;
        // An answer on the wire shows that the acknowledgement was read, and later that nothing else was sent.
        let probe = json!({"id":"probe","method":"item/commandExecution/requestApproval",
            "params":{"threadId":"other"}});
        wire.send(probe.clone()).await;
        assert_eq!(wire.recv().await["id"], "probe");
        wire.act(Action::Stop).await;
        let stopping = json!({"type":"stopping","after":"compaction"});
        assert_eq!(wire.event().await, stopping);
        wire.act(steer("no", turn, "refused")).await;
        assert_eq!(wire.event().await, steered("refused", turn, false));
        wire.send(probe).await;
        assert_eq!(wire.recv().await["id"], "probe");
        if again {
            wire.act(Action::Stop).await;
        } else {
            wire.send(compaction(turn, "completed")).await;
        }
        let request = wire.recv().await;
        assert_eq!(request["method"], "turn/interrupt");
        assert_eq!(request["params"], interrupt(turn));
        wire.send(json!({"method":"turn/completed","params":{"threadId":"t",
            "turn":{"id":turn,"status":"interrupted"}}}))
            .await;
        let mut event = wire.event().await;
        while event["type"] == "progress" || event["type"] == "item" {
            event = wire.event().await;
        }
        assert_eq!(event, steered("s", turn, false));
        assert_eq!(wire.event().await["status"], "interrupted");
    }
    // Without a compaction, Stop interrupts at once.
    wire.turn("three").await;
    wire.act(Action::Stop).await;
    assert_eq!(wire.recv().await["params"], interrupt("three"));
    wire.finish("three", "interrupted").await;
}

#[tokio::test]
async fn an_open_prompt_or_stop_blocks_a_steer() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    wire.send(
        json!({"id":"ask","method":"item/commandExecution/requestApproval","params":{
        "threadId":"t","turnId":"one","itemId":"c","command":"ls"}}),
    )
    .await;
    let request = wire.event().await["request"].as_u64().unwrap();
    wire.act(steer("go", "one", "asked")).await;
    assert_eq!(wire.event().await, steered("asked", "one", false));
    wire.act(Action::Decide {
        request,
        allow: true,
        choice: Some("once".into()),
        answers: HashMap::new(),
    })
    .await;
    // The decision is the next line on the wire, so the refused steer was never sent.
    assert_eq!(
        wire.recv().await,
        json!({"id":"ask","result":{"decision":"accept"}})
    );

    wire.act(steer("go", "one", "late")).await;
    let late = wire.recv().await;
    wire.act(Action::Stop).await;
    assert_eq!(wire.recv().await["method"], "turn/interrupt");
    wire.act(steer("go", "one", "stopped")).await;
    assert_eq!(wire.event().await, steered("stopped", "one", false));
    // This rejection belongs to the steer. It does not mean the interrupt failed.
    wire.send(json!({"id":late["id"],"error":{"code":-32600,"message":"PRIVATE"}}))
        .await;
    assert_eq!(wire.event().await, steered("late", "one", false));
    wire.finish("one", "interrupted").await;
}

#[tokio::test]
async fn open_prompts_have_a_limit_until_one_is_answered_or_a_turn_ends() {
    let mut wire = Wire::open().await;
    // No turn is running, so these stay open until something answers them.
    let prompt = |id: usize| {
        json!({"id":id,"method":"mcpServer/elicitation/request","params":{"threadId":"t",
        "turnId":null,"serverName":"files","mode":"form","message":"Open a window?",
        "requestedSchema":{"type":"object","properties":{}}}})
    };
    let mut requests = Vec::new();
    for id in 0..OPEN_PROMPTS {
        wire.send(prompt(id)).await;
        let view = wire.event().await;
        assert_eq!(view["type"], "approval");
        requests.push(view["request"].as_u64().unwrap());
    }
    wire.send(prompt(OPEN_PROMPTS)).await;
    assert_eq!(wire.event().await["type"], "notice");
    assert_eq!(
        wire.recv().await,
        json!({"id":OPEN_PROMPTS,"result":{"action":"decline","content":null,"_meta":null}})
    );
    wire.send(
        json!({"id":"q","method":"item/tool/requestUserInput","params":{"threadId":"t",
        "questions":[{"id":"a"}]}}),
    )
    .await;
    assert_eq!(wire.recv().await, json!({"id":"q","result":{"answers":{}}}));
    assert_eq!(wire.event().await["type"], "notice");

    // The open prompts keep their own answers, and each answer makes room for one more.
    wire.act(Action::Decide {
        request: requests[0],
        allow: true,
        choice: Some("once".into()),
        answers: HashMap::new(),
    })
    .await;
    assert_eq!(
        wire.recv().await,
        json!({"id":0,"result":{"action":"accept","content":{},"_meta":null}})
    );
    wire.send(prompt(OPEN_PROMPTS)).await;
    assert_eq!(wire.event().await["type"], "approval");

    wire.turn("one").await;
    wire.finish("one", "completed").await;
    wire.send(prompt(OPEN_PROMPTS + 1)).await;
    assert_eq!(wire.event().await["type"], "approval");
}

#[tokio::test]
async fn a_command_in_the_folder_of_this_run_waits_for_the_user() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    let ask = |id: u64, run: &str| {
        let command = format!("cd /runs/{run}/w1 && curl http://localhost:3000");
        json!({"id":id,"method":"item/commandExecution/requestApproval","params":{
            "threadId":"t","turnId":"one","itemId":"a","command":command}})
    };
    let other = RUN.replace("r6", "r7");
    wire.send(ask(7, RUN)).await;
    wire.send(ask(8, &other)).await;
    let view = wire.event().await;
    assert_eq!(view["type"], "approval");
    assert_eq!(view["command"], ask(7, RUN)["params"]["command"]);
    assert_eq!(wire.event().await["type"], "notice");
    // Only the refused one has an answer so far.
    let declined = json!({"id":8,"result":{"decision":"decline"}});
    assert_eq!(wire.recv().await, declined);
    wire.act(Action::Decide {
        request: view["request"].as_u64().unwrap(),
        allow: true,
        choice: Some("once".into()),
        answers: HashMap::new(),
    })
    .await;
    let accepted = json!({"id":7,"result":{"decision":"accept"}});
    assert_eq!(wire.recv().await, accepted);
}

#[tokio::test]
async fn a_question_heldout_cannot_show_is_answered_and_explained() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    for questions in [
        Value::Null,
        json!([]),
        json!([{"id":"a","question":"Password?","isSecret":true}]),
        json!([{"question":"No ID"}]),
    ] {
        wire.send(
            json!({"id":"q","method":"item/tool/requestUserInput","params":{
            "threadId":"t","turnId":"one","questions":questions}}),
        )
        .await;
        assert_eq!(
            wire.recv().await,
            json!({"id":"q","result":{"answers":{}}}),
            "{questions}"
        );
        let notice = wire.event().await;
        assert_eq!(notice["type"], "notice");
        assert_eq!(notice["approval"], true);
        assert!(notice["message"].as_str().unwrap().contains("question"));
    }
    wire.finish("one", "completed").await;
}

#[tokio::test]
async fn codex_gets_the_answers_to_the_questions_it_asked() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    let questions =
        json!([{"id":"unit","question":"Which unit?"},{"id":"color","question":"Which color?"}]);
    wire.send(
        json!({"id":"q","method":"item/tool/requestUserInput","params":{
        "threadId":"t","turnId":"one","questions":questions}}),
    )
    .await;
    let view = wire.event().await;
    assert_eq!(view["questions"], questions);
    let answers = [("unit", "Miles"), ("color", ""), ("other", "x")];
    wire.act(Action::Respond {
        request: view["request"].as_u64().unwrap(),
        answers: answers.map(|(id, text)| (id.into(), text.into())).into(),
    })
    .await;
    assert_eq!(
        wire.recv().await,
        json!({"id":"q","result":{"answers":{"unit":{"answers":["Miles"]}}}})
    );
    wire.finish("one", "completed").await;
}

#[tokio::test]
async fn a_codex_tool_that_sends_no_status_runs_until_it_completes() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    for (method, status) in [
        ("item/started", "inProgress"),
        ("item/completed", "completed"),
    ] {
        let item = json!({"id":"s","type":"webSearch","query":"slugs"});
        wire.send(json!({"method":method,"params":{"threadId":"t","turnId":"one","item":item}}))
            .await;
        let row = loop {
            let row = wire.event().await;
            if row["type"] == "item" {
                break row;
            }
        };
        assert_eq!(row["item"]["status"], status, "{method}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_silent_client_is_reported_once_until_it_speaks() {
    let mut wire = Wire::open().await;
    wire.turn("one").await;
    let started = time::Instant::now();
    let silent = time::timeout(Duration::from_secs(90), wire.events.recv()).await;
    assert_eq!(
        silent.unwrap().unwrap(),
        json!({"type":"quiet","seconds":60})
    );
    assert_eq!(started.elapsed().as_secs(), 60);
    let again = time::timeout(Duration::from_secs(300), wire.events.recv()).await;
    assert!(again.is_err(), "{again:?}");
    wire.send(json!({"method":"noise","params":{}})).await;
    assert_eq!(wire.event().await, json!({"type":"quiet","seconds":0}));
    wire.finish("one", "completed").await;
    // An idle chat is not silent.
    let idle = time::timeout(Duration::from_secs(300), wire.events.recv()).await;
    assert!(idle.is_err(), "{idle:?}");
}

#[test]
fn server_pages_join_until_the_list_ends_repeats_or_runs_too_long() {
    let page = |name: &str, cursor: Value| json!({"result":{"data":[{"name":name,"tools":{"js":{}}}],"nextCursor":cursor}});
    let failed = json!({"error":{"code":-32600,"message":"PRIVATE"}});
    for (pages, names, computer, complete) in [
        (
            vec![page("heldout", json!("a")), page("cua_repl", Value::Null)],
            json!(["heldout", "cua_repl"]),
            true,
            true,
        ),
        (
            vec![page("heldout", json!("a")), page("files", json!("a"))],
            json!(["heldout", "files"]),
            false,
            false,
        ),
        (
            vec![page("cua_repl", json!("a")), failed.clone()],
            json!(["cua_repl"]),
            true,
            false,
        ),
        (vec![failed], json!([]), false, false),
    ] {
        let mut servers = Servers::default();
        let (last, earlier) = pages.split_last().unwrap();
        for reply in earlier {
            assert_eq!(servers.page(reply).as_deref(), Some("a"));
        }
        assert!(servers.page(last).is_none());
        let event = servers.event();
        let list = event["servers"]["servers"].as_array().unwrap();
        let listed: Vec<_> = list.iter().map(|s| s["name"].clone()).collect();
        assert_eq!(json!(listed), names);
        assert_eq!(event["type"], "tools");
        assert_eq!(event["computer"], computer, "{names}");
        assert_eq!(event["servers"]["complete"], complete, "{names}");
        assert!(!event.to_string().contains("PRIVATE"));
    }

    let mut endless = Servers::default();
    let count = (1..)
        .take_while(|n| endless.page(&page("a", json!(n.to_string()))).is_some())
        .count();
    assert_eq!(count, SERVER_PAGES - 1);
    let mut wide = Servers::default();
    let rows = vec![json!({"name":"a"}); SERVER_ROWS + 1];
    assert!(
        wide.page(&json!({"result":{"data":rows,"nextCursor":"a"}}))
            .is_none()
    );
    assert_eq!(wide.data.as_array().unwrap().len(), SERVER_ROWS);
    for servers in [endless, wide] {
        assert_eq!(servers.event()["servers"]["complete"], false);
    }
}

#[test]
fn a_session_choice_needs_an_offer_and_a_refusal_always_wins() {
    let message = json!({"id":7,"method":"item/commandExecution/requestApproval","params":{
        "command":"ls","availableDecisions":["accept","acceptForSession","decline"]}});
    for (allow, choice, decision) in [
        (true, None, "accept"),
        (false, None, "decline"),
        (true, Some("once"), "accept"),
        (true, Some("session"), "acceptForSession"),
        (true, Some("deny"), "decline"),
        (true, Some("always"), "decline"),
        (false, Some("session"), "decline"),
    ] {
        let mut pending = HashMap::from([(1, Pending::Approval(message.clone(), None))]);
        let action = Action::Decide {
            request: 1,
            allow,
            choice: choice.map(str::to_owned),
            answers: HashMap::new(),
        };
        assert_eq!(
            answer(action, "run", &mut pending),
            Some(json!({"id":7,"result":{"decision":decision}})),
            "{allow} {choice:?}"
        );
        assert!(pending.is_empty());
    }
}

#[tokio::test]
async fn claude_approvals_hide_raw_arguments_and_allow_a_single_use() {
    let mut client = Client::start("claude").await;
    for (allow, choice, behavior) in [
        (true, None, "allow"),
        (true, Some("once"), "allow"),
        (true, Some("session"), "deny"),
        (false, Some("once"), "deny"),
    ] {
        client.send("approve").await;
        client.event("sent").await;
        client.event("session").await;
        // A hidden argument and a reused request ID are declined without asking.
        client.event("notice").await;
        let reused = client.event("approval").await["request"].clone();
        assert_eq!(client.event("resolved").await["request"], reused);
        client.event("notice").await;
        let prompt = client.event("approval").await;
        assert_eq!(prompt["command"], "python3 -m unittest tests.test_slug");
        assert!(!prompt.to_string().contains("PRIVATE"));
        for request in [&reused, &prompt["request"]] {
            client
                .tx
                .send(Action::Decide {
                    request: request.as_u64().unwrap(),
                    allow,
                    choice: choice.map(str::to_owned),
                    answers: HashMap::new(),
                })
                .await
                .unwrap();
        }
        assert_eq!(
            client.event("item").await["item"]["text"],
            format!("Fixture {behavior}")
        );
        assert_eq!(client.event("usage").await["output"], 3);
        assert_eq!(client.event("done").await["status"], "completed");
    }
}

#[tokio::test]
async fn claude_questions_bind_answers_to_the_original_request_and_question_text() {
    let mut client = Client::start("claude").await;
    client.send("questions").await;
    client.event("sent").await;
    client.event("session").await;
    let first = client.event("questions").await;
    assert_eq!(client.event("resolved").await["request"], first["request"]);
    let view = client.event("questions").await;
    assert_eq!(view["claude"], true);
    assert!(!view.to_string().contains("PRIVATE"));
    assert_eq!(view["questions"][0]["multiSelect"], false);
    assert_eq!(view["questions"][1]["multiSelect"], true);
    assert_eq!(view["questions"][0]["options"][0]["description"], "Stable");
    assert_eq!(view["questions"][0]["header"], "Branch");
    assert_eq!(
        view["questions"][0]["options"][0]["preview"],
        "git switch main"
    );
    let request = view["request"].as_u64().unwrap();
    // A generic approval or a stale answer cannot grant this request.
    client
        .tx
        .send(Action::Decide {
            request,
            allow: true,
            choice: None,
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    for token in [first["request"].as_u64().unwrap(), request, request] {
        client
            .tx
            .send(Action::Respond {
                request: token,
                answers: HashMap::from([
                    ("0".into(), "release".into()),
                    ("1".into(), "Tests, Lint".into()),
                ]),
            })
            .await
            .unwrap();
    }
    let partial = client.event("questions").await;
    client
        .tx
        .send(Action::Respond {
            request: partial["request"].as_u64().unwrap(),
            answers: HashMap::from([("1".into(), "Lint".into())]),
        })
        .await
        .unwrap();
    let skip = client.event("questions").await;
    client
        .tx
        .send(Action::Respond {
            request: skip["request"].as_u64().unwrap(),
            answers: HashMap::new(),
        })
        .await
        .unwrap();
    let fallback = client.event("item").await;
    let text = fallback["item"]["text"].as_str().unwrap();
    assert!(text.contains("Which branch?") && text.contains("Main") && text.contains("Next"));
    assert!(!text.contains("PRIVATE"));
    assert_eq!(client.event("item").await["item"]["text"], "Answered");
    assert_eq!(client.event("done").await["status"], "completed");
}

#[tokio::test]
async fn a_failed_claude_steer_write_never_confirms_delivery() {
    // The second client keeps its pipe open and never reads, so only Stop can end the write.
    for (prompt, text, stop) in [
        ("closed-input", "more".to_owned(), false),
        ("stopped-reading", "x".repeat(LIMIT), true),
    ] {
        let mut client = Client::start("claude").await;
        client.send(prompt).await;
        let sent = client.event("sent").await;
        client.event("session").await;
        let turn = sent["turn"].as_str().unwrap();
        client.tx.send(steer(&text, turn, "s")).await.unwrap();
        if stop {
            client.tx.send(Action::Stop).await.unwrap();
            assert_eq!(client.event("done").await["status"], "interrupted");
        } else {
            let reason = client.event("closed").await;
            assert_eq!(reason["message"], "Claude could not receive the follow-up.");
        }
    }
}

#[tokio::test]
async fn an_image_can_go_alone_and_never_comes_back() {
    let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==".to_owned();
    for driver in ["codex", "claude"] {
        let mut client = Client::start(driver).await;
        client.submit("", vec![png.clone()]).await;
        let mut seen = String::new();
        while !seen.contains(r#""type":"done""#) {
            let row = time::timeout(Duration::from_secs(10), client.events.recv()).await;
            seen += &row.unwrap().unwrap().to_string();
        }
        assert!(seen.contains("Saw 1 image"), "{seen}");
        assert!(!seen.contains("iVBOR"), "{driver}");
    }
    let mut client = Client::start("agy").await;
    client.submit("look", vec![png]).await;
    let refused = client.event("error").await.to_string();
    assert!(refused.contains("cannot receive images") && !refused.contains("iVBOR"));
    client.send("hello 🧭").await;
    client.event("sent").await;
}

#[test]
fn actions_keep_their_old_shapes_and_never_print_their_contents() {
    for (action, valid) in [
        (
            json!({"type":"send","text":"PRIVATE","model":"m","effort":"low"}),
            true,
        ),
        (
            json!({"type":"send","text":"","images":["data:PRIVATE"],"model":"m","effort":"low"}),
            true,
        ),
        (
            json!({"type":"steer","text":"PRIVATE","turn":"t","id":"s"}),
            true,
        ),
        (json!({"type":"steer","text":"PRIVATE","id":"s"}), false),
        (json!({"type":"decide","request":1,"allow":true}), true),
        (
            json!({"type":"decide","request":1,"allow":true,"choice":"session"}),
            true,
        ),
        (
            json!({"type":"decide","request":1,"allow":true,"scope":"session"}),
            false,
        ),
    ] {
        let parsed = serde_json::from_value::<Action>(action.clone());
        assert_eq!(parsed.is_ok(), valid, "{action}");
        assert!(!format!("{parsed:?}").contains("PRIVATE"));
    }
}

#[test]
fn trace_includes_only_reported_display_fields() {
    let user = display_item(&json!({"type":"userMessage","id":"0","content":[
        {"type":"image","url":"data:PRIVATE"},{"type":"localImage","path":"/PRIVATE"},
        {"type":"text","text":"Compare"}]}))
    .unwrap();
    assert_eq!(user["text"], "[Image]\n[Image]\nCompare");
    let command = display_item(
        &json!({"type":"commandExecution","id":"1","command":"cargo test",
        "aggregatedOutput":"PRIVATE","durationMs":0,"exitCode":-1}),
    )
    .unwrap();
    assert_eq!(command["exitCode"], -1);
    assert_eq!(command["durationMs"], 0);
    assert!(!command.to_string().contains("PRIVATE"));
    let read = display_item(
        &json!({"type":"mcpToolCall","id":"2","server":"workspace","tool":"read_file",
        "arguments":{"path":"src/main.rs","token":"PRIVATE"},"durationMs":-1,"exitCode":42}),
    )
    .unwrap();
    assert_eq!(read["target"], "src/main.rs");
    assert!(read["durationMs"].is_null() && read["exitCode"].is_null());
    assert!(!read.to_string().contains("PRIVATE"));
    assert!(file_target("Bash", &json!({"path":"PRIVATE"})).is_none());
    assert!(file_target("Read", &json!({"path":"src/\nspoof"})).is_none());
}

#[test]
fn sub_agent_activity_displays_path_and_reported_model_only() {
    let row = display_item(
        &json!({"id":"sub","type":"subAgentActivity","kind":"started",
        "agentPath":"/root/test","model":"gpt-6.3-astra","reasoning":"PRIVATE"}),
    )
    .unwrap();
    assert_eq!(row["worker"], "/root/test");
    assert!(row["model"].is_string());
    assert!(!row.to_string().contains("PRIVATE"));
}

#[tokio::test]
async fn each_driver_can_propose_a_handoff_but_never_grant_one() {
    for driver in ["codex", "claude", "agy"] {
        let mut chat = Client::start(driver).await;
        let mut desk = crate::handoff::Desk::new(driver);
        chat.send("connector").await;
        let mut seen = 0;
        loop {
            let row = time::timeout(Duration::from_secs(10), chat.events.recv())
                .await
                .unwrap()
                .unwrap();
            match row["type"].as_str().unwrap() {
                "handoff_request" => {
                    let events = desk.observe(&row["source"]);
                    assert_eq!(events.len(), 1, "{driver} {row}");
                    let event = &events[0];
                    assert_eq!(event["state"], "ask");
                    let resource = if driver == "agy" { "7" } else { "abc" };
                    assert_eq!(event["resource"], resource);
                    let id = event["request"].as_u64().unwrap();
                    assert!(desk.approve(id, driver).is_err());
                    assert_eq!(desk.decline(id).unwrap()["status"], "not_run");
                    assert!(desk.approve(id, "codex").is_err());
                    seen += 1;
                }
                "done" => break,
                "closed" | "error" | "approval" => panic!("{driver} {row}"),
                _ => {}
            }
        }
        assert_eq!(seen, 1, "{driver}");
    }
}

#[test]
fn worker_envelopes_never_enter_resumed_prompts() {
    let user = |id: &str, text: &str| json!({"id":id,"type":"userMessage","content":[{"type":"text","text":text}]});
    let items = transcript(&json!({"turns":[{"id":"t","items":[
        user("a", "<heldout source=\"workers\">\nQuestion #1\n</heldout>"),
        user("b", "Explain <heldout source=\"workers\">"),
        {"id":"c","type":"agentMessage","text":"The answer"}
    ]}]}));
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], "b");
    assert_eq!(items[1]["role"], "assistant");
}

#[test]
fn a_full_question_fits_without_raising_the_user_draft_limit() {
    let text = "🧭".repeat(50000);
    let relay = format!("<heldout source=\"workers\">\n{text}\n</heldout>");
    assert!(input_fits(&relay, &[]));
    assert!(!input_fits(&text, &[]));
    assert!(!input_fits(&relay, &["picture".into()]));
    // Heldout can still add a note below the longest message.
    let (longest, note) = ("x".repeat(LIMIT), "x".repeat(NOTE));
    assert!(check_input("claude", &longest, &[]).is_ok());
    assert!(check_input("claude", &(longest.clone() + "x"), &[]).is_err());
    assert!(input_fits(&(longest + &note), &[]));
}

#[tokio::test]
async fn all_drivers_show_a_valid_request_once() {
    for driver in ["codex", "claude", "agy"] {
        let mut chat = Client::start(driver).await;
        chat.send("show").await;
        let mut requests = Vec::new();
        loop {
            let row = time::timeout(Duration::from_secs(10), chat.events.recv())
                .await
                .unwrap()
                .unwrap();
            match row["type"].as_str().unwrap() {
                "view_request" => requests.push(row["request"].clone()),
                "done" => break,
                "closed" | "error" | "approval" => panic!("{driver} {row}"),
                _ => {}
            }
        }
        let expected = match driver {
            "agy" => json!({"path":"a.md","view":"file"}),
            _ => json!({"agent":"w2","path":"src/main.rs","view":"file","line":5,"endLine":9}),
        };
        assert_eq!(requests, [expected], "{driver}");
    }
}

#[test]
fn replay_and_subagents_cannot_show_a_file() {
    let item = json!({"id":"old","type":"mcpToolCall","status":"completed","server":"heldout","tool":"show","arguments":{"path":"old.md"}});
    let history = transcript(&json!({"turns":[{"id":"t","items":[item]}]}));
    assert!(history.iter().all(|row| row["type"] != "view_request"));
    let mut calls = show::Calls::default();
    let unexpected = |row| panic!("Unexpected request {row}");
    let mut row = json!({"type":"assistant","isReplay":true,"message":{"content":[
        {"id":"old","type":"tool_use","name":crate::view::TOOL,"input":{"path":"old.md"}}]}});
    calls.observe("claude", None, &row, &unexpected);
    row["isReplay"] = false.into();
    row["parent_tool_use_id"] = "agent".into();
    calls.observe("claude", None, &row, &unexpected);
    let step = json!({"event":"step_update","step_update":{"conversation_id":"subagent","step_index":1,
        "state":"DONE","step_type":"tool","tool_info":{"name":"mcp_heldout_show","parameters":{"path":"old.md"}}}});
    calls.observe("agy", Some("main"), &step, &unexpected);
    show::completed(
        &json!({"type":"mcpToolCall","status":"failed","server":"heldout","tool":"show","arguments":{"path":"old.md"}}),
        &unexpected,
    );
}

#[test]
fn only_the_complaint_about_its_own_session_counts_as_lost() {
    for (message, gone) in [
        (
            "Antigravity could not complete the turn. Exit code 1.\nerror: conversation \"5a9b4ee6\" not found",
            true,
        ),
        (
            "error: conversation \"5a9b4ee6\" not found, retrying",
            false,
        ),
        ("error: conversation \"a\" or \"b\" not found", false),
        ("error: model \"gemini-helium\" not found", false),
        (
            "The tool said: error: conversation \"5a9b4ee6\" not found",
            false,
        ),
        ("No conversation found with session ID: 5a9b4ee6", true),
        ("no rollout found for thread id 5a9b4ee6", true),
    ] {
        assert_eq!(lost(message), gone, "{message}");
    }
}
