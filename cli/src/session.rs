//! The one session of Fern Desktop. The daemon owns the Orchestrator's client and the conversation,
//! and a window only shows them. One task handles every request and every event of the client in
//! order, so nothing here needs a lock.
pub(crate) mod base;
pub(crate) mod command;
mod event_log;
mod queue;
mod replies;
mod reports;
mod restart;

use crate::{
    daemon::Daemon,
    handoff::{Desk, Place},
    lead::{self, Action},
    now_ms,
    store::session::{Change, Cut, Opened, Pause, Session, Waiting},
};
use queue::Flight;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::Duration,
};
use tokio::{
    sync::{Notify, mpsc, oneshot},
    task::JoinHandle,
    time,
};

/// How far a window can fall behind before it has to open the session again.
const BACKLOG: usize = 4096;
/// The sender of events that come from no client. Clients count from 1.
const FERN: u64 = 0;
const DRIVER: &str = "claude";
const MODEL: &str = "claude-opus-5-6";
const ENDED: &str = "The turn has ended.";
const CUT: &str = "The daemon stopped during this turn.";

/// Why a request was refused, as the app gets it. The message never quotes a prompt.
#[derive(Debug, PartialEq)]
pub(crate) struct Fault {
    code: &'static str,
    message: String,
    /// The unfinished agents and tasks that `/restart` waits for.
    agents: Vec<Value>,
}

impl Fault {
    pub(crate) fn wire(&self) -> Value {
        let mut row = json!({"code":self.code,"message":self.message});
        if !self.agents.is_empty() {
            row["agents"] = json!(self.agents);
        }
        row
    }
}

fn fault(code: &'static str, message: impl Into<String>) -> Fault {
    Fault {
        code,
        message: message.into(),
        agents: Vec::new(),
    }
}

/// A turn, and every client that starts for one, needs somebody who is signed in.
async fn signed_in() -> Result<(), Fault> {
    let signed_in = crate::account::require().await;
    signed_in.map_err(|error| fault("signed_out", error.to_string()))
}

fn unread(error: anyhow::Error) -> Fault {
    eprintln!("fern: could not read the sessions: {error:#}");
    fault("store", "Fern could not read its database.")
}

/// The error names the reason in SQLite's words, which hold no text of the conversation.
fn unsaved(error: anyhow::Error) -> Fault {
    eprintln!("fern: could not save the session: {error:#}");
    fault(
        "store",
        "Fern could not write to its database, so the request had no effect.",
    )
}

type Answer = Result<Value, Fault>;
type Frame = Arc<Value>;

pub(crate) enum Ask {
    Open(Value, oneshot::Sender<mpsc::Receiver<Frame>>),
    Call(Value, oneshot::Sender<Answer>),
    /// A line of Fern for the chat of this run.
    Note(String, String),
}

/// The way in. Requests wait here until the session runs.
pub(crate) struct Gate {
    /// A turn runs, so an update of the daemon has to wait.
    pub(crate) busy: AtomicBool,
    /// The turn waits for the user's approval or answer.
    pub(crate) asking: AtomicBool,
    /// A command of the user runs, which an update of the daemon would end.
    pub(crate) commanding: AtomicBool,
    /// The run of the session once the user wrote since the daemon started. Its client can start at
    /// any time.
    awake: Mutex<Option<String>>,
    /// Rings when an agent wrote to the Orchestrator of the session.
    mail: Notify,
    /// The agents that the last end of the daemon interrupted, each with its run.
    ended: Mutex<Vec<(String, String)>>,
    /// Where the damaged database is that this start replaced.
    aside: Mutex<Option<PathBuf>>,
    open: Mutex<Option<Session>>,
    asks: mpsc::Sender<Ask>,
    inbox: Mutex<Option<mpsc::Receiver<Ask>>>,
}

impl Default for Gate {
    fn default() -> Self {
        let (asks, inbox) = mpsc::channel(64);
        Self {
            busy: AtomicBool::new(false),
            asking: AtomicBool::new(false),
            commanding: AtomicBool::new(false),
            awake: Mutex::default(),
            mail: Notify::new(),
            ended: Mutex::default(),
            aside: Mutex::default(),
            open: Mutex::default(),
            asks,
            inbox: Mutex::new(Some(inbox)),
        }
    }
}

impl Gate {
    /// The run of the open session, which no cleanup may remove.
    pub(crate) fn run(&self) -> Option<String> {
        Some(self.open.lock().unwrap().as_ref()?.run.clone())
    }

    pub(crate) fn awake(&self, run: &str) -> bool {
        self.awake.lock().unwrap().as_deref() == Some(run)
    }

    /// Tells the session that the database is new, because the old one was damaged.
    pub(crate) fn replaced(&self, aside: Option<PathBuf>) {
        *self.aside.lock().unwrap() = aside;
    }

    /// Tells the session about a row, which can be a message for its Orchestrator.
    pub(crate) fn ring(&self, row: &Value) {
        let message = &row["msg"];
        if message["to"] == "lead" && self.run().is_some_and(|run| message["run"] == run) {
            self.mail.notify_one();
        }
    }

    /// Remembers an agent that could not finish, for the note about the restart.
    pub(crate) fn interrupted(&self, run: &str, agent: &str) {
        self.ended.lock().unwrap().push((run.into(), agent.into()));
    }

    /// The workspace and what it held before the first message, if this is the run of the session.
    pub(crate) fn checkout(&self, run: &str) -> Option<Value> {
        let open = self.open.lock().unwrap();
        let session = open.as_ref().filter(|s| s.run == run)?;
        Some(
            json!({"path":session.workspace.as_ref()?,"base":session.base,"untracked":session.untracked}),
        )
    }

    /// The client and model of the session, if this is its run.
    pub(crate) fn leader(&self, run: &str) -> Option<(String, String)> {
        let open = self.open.lock().unwrap();
        let session = open.as_ref().filter(|s| s.run == run)?;
        Some((session.driver.clone(), session.model.clone()))
    }

    /// Adds a line to the chat. False if this run has no chat in the app.
    pub(crate) async fn note(&self, run: &str, text: String) -> bool {
        self.leader(run).is_some() && self.asks.send(Ask::Note(run.into(), text)).await.is_ok()
    }

    pub(crate) async fn open(&self, body: Value) -> Option<mpsc::Receiver<Frame>> {
        let (reply, frames) = oneshot::channel();
        self.asks.send(Ask::Open(body, reply)).await.ok()?;
        frames.await.ok()
    }

    /// None if the daemon stops before it could answer.
    pub(crate) async fn call(&self, body: Value) -> Option<Answer> {
        let (reply, answer) = oneshot::channel();
        self.asks.send(Ask::Call(body, reply)).await.ok()?;
        answer.await.ok()
    }
}

/// The client's process with the task that reads it. Dropping it ends both.
struct Client {
    number: u64,
    actions: mpsc::Sender<Action>,
    task: JoinHandle<()>,
    ready: bool,
    /// Goes out as soon as the client is ready.
    first: Option<Action>,
}

impl Drop for Client {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Turn {
    at_ms: i64,
    /// The client's own ID of the turn, once it has the message.
    name: Option<String>,
    /// Somebody asked for the end of this turn.
    stopping: bool,
    /// The client did not take a follow-up, so the others wait for the end of the turn.
    refused: bool,
    /// The last message of an agent it opened with, until the client has them.
    letter: Option<i64>,
    /// The user's message, until the client has it.
    said: Option<Waiting>,
    /// The message for the client, as long as another try cannot repeat any work.
    again: Option<(String, Vec<String>)>,
    /// The client reported that it used no tokens.
    empty: bool,
    /// The row of each item, so that a later version replaces it.
    items: HashMap<String, (i64, Value)>,
}

struct Hub {
    app: Arc<Daemon>,
    session: Session,
    /// The number of the last row.
    seq: i64,
    /// Rows that the store does not have yet, or not in this version.
    unsaved: BTreeMap<i64, Value>,
    /// No message was ever sent, so the workspace and the client can still change.
    empty: bool,
    turn: Option<Turn>,
    waiting: Vec<Waiting>,
    /// What the client did not confirm yet, and until when it may.
    flight: Option<Flight>,
    late: Option<time::Instant>,
    /// The messages the user is changing.
    editing: BTreeSet<String>,
    /// The number of the draft it holds, as the window counts them.
    drafted: u64,
    listed: Option<queue::Listed>,
    /// When to look for messages of agents. None until one comes.
    mail: Option<time::Instant>,
    /// Since the daemon started, the user has not sent anything. Agents start nothing before that.
    asleep: bool,
    client: Option<Client>,
    clients: u64,
    events: mpsc::UnboundedSender<(u64, Value)>,
    windows: Vec<mpsc::Sender<Frame>>,
    /// Approvals and questions that wait for the user.
    open: BTreeMap<u64, Value>,
    /// The last event of each kind that describes the present. A new window gets them again.
    present: BTreeMap<&'static str, Value>,
    desk: Arc<Mutex<Desk>>,
    handoffs: BTreeMap<u64, Value>,
    /// The commands of the user that run, by their ID.
    commands: BTreeMap<String, command::Running>,
    recorder: event_log::Recorder,
}

/// Runs the session until the daemon stops.
pub(crate) async fn run(app: Arc<Daemon>) -> anyhow::Result<()> {
    let inbox = app.session.inbox.lock().unwrap().take();
    let mut inbox = inbox.expect("one session");
    let Opened {
        session,
        seq,
        begun,
        cut,
        mut waiting,
    } = match app.store.session(first()).await {
        Ok(opened) => opened,
        Err(error) => match unreadable(&app, &mut inbox, &error).await {
            Some(opened) => opened,
            None => return Ok(()),
        },
    };
    // Nobody reads what a client of a killed daemon still does.
    crate::process::end_leftover(&json!(session.process)).await;
    // Nobody may be there to see what they start.
    for message in &mut waiting {
        message.paused.get_or_insert(Pause::Ended);
    }
    let (events, mut heard) = mpsc::unbounded_channel();
    let empty = !begun && session.thread.is_none();
    let mut hub = Hub {
        seq,
        empty,
        waiting,
        ..Hub::new(app.clone(), session, events)
    };
    hub.recall_commands().await;
    hub.recall(cut).await;
    let mut save = time::interval(Duration::from_secs(1));
    save.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
    loop {
        // Without a window nobody finishes an edit or looks at a worktree.
        if hub.windows.is_empty() {
            hub.editing.clear();
            app.view_folder(None);
        }
        hub.flow().await;
        hub.mark();
        let now = time::Instant::now();
        let (late, mail) = (hub.late.unwrap_or(now), hub.mail.unwrap_or(now));
        tokio::select! {
            _ = app.stop.cancelled() => break,
            Some(ask) = inbox.recv() => match ask {
                Ask::Open(body, reply) => {
                    let _ = reply.send(hub.show(&body).await);
                }
                Ask::Call(body, reply) => {
                    let _ = reply.send(hub.call(body).await);
                }
                Ask::Note(run, text) if run == hub.session.run => {
                    hub.add(json!({"type":"note","text":text}));
                }
                Ask::Note(..) => {}
            },
            Some((number, event)) = heard.recv() => {
                // What an earlier client still had to say belongs to no turn. Only its handoffs still
                // say how they ended.
                let handoff = event["type"] == "handoff"
                    && event["request"].as_u64().is_some_and(|n| hub.handoffs.contains_key(&n));
                if handoff || hub.client.as_ref().is_some_and(|c| c.number == number) {
                    hub.hear(event).await;
                } else if number == FERN && event["run"] == *hub.session.run {
                    match event["type"].as_str() {
                        Some("note") => drop(hub.add(json!({"type":"note","text":event["text"]}))),
                        _ => hub.ran(event).await,
                    }
                }
            }
            _ = time::sleep_until(late), if hub.late.is_some() => hub.overdue(),
            _ = app.session.mail.notified() => hub.mail = Some(time::Instant::now()),
            _ = time::sleep_until(mail), if mail > now => {}
            _ = closed(&hub.windows), if !hub.windows.is_empty() => {
                hub.windows.retain(|w| !w.is_closed());
            }
            _ = save.tick(), if !hub.unsaved.is_empty() => hub.save().await,
        }
    }
    if hub.turn.is_some() {
        hub.record(&json!({"type":"done","status":"interrupted"}))
            .await;
        hub.finish("interrupted", Some(CUT), None).await;
    }
    hub.end_commands(&mut heard).await;
    Ok(())
}

/// The stored session cannot be read, for example after a newer version wrote it. Says so in every
/// window until `/restart` puts a new one in its place. None if the daemon stops before that.
async fn unreadable(
    app: &Daemon,
    inbox: &mut mpsc::Receiver<Ask>,
    error: &anyhow::Error,
) -> Option<Opened> {
    eprintln!("fern: could not read the session: {error:#}");
    let trouble = "The daemon could not read the session stored in fern.db. It stays there, and a newer version \
        of Fern may be able to read it. /restart opens an empty session. The old one then stays in \
        fern.db for 30 more days.";
    let mut windows = Vec::new();
    let mut next = first();
    loop {
        let ask = tokio::select! {
            _ = app.stop.cancelled() => return None,
            ask = inbox.recv() => ask?,
        };
        match ask {
            Ask::Open(_, reply) => {
                let (window, frames) = mpsc::channel(BACKLOG);
                let trouble = json!({"type":"trouble","message":trouble,"offer":["restart"]});
                for frame in [frame(&next, true, Vec::new(), false), trouble] {
                    let _ = window.try_send(Arc::new(frame));
                }
                windows.push(window);
                let _ = reply.send(frames);
            }
            // What the user has typed goes into the new session.
            Ask::Call(body, reply) if body["op"] == "draft" => {
                next.draft = text(&body["text"]);
                let _ = reply.send(Ok(json!({})));
            }
            Ask::Call(body, reply) if body["op"] == "restart" => {
                next.run = run_id();
                let restarted = async {
                    app.store.session_restart(next.clone()).await?;
                    app.store.session(first()).await
                };
                match restarted.await {
                    // The windows close with this, and open the new session.
                    Ok(opened) => {
                        let _ = reply.send(Ok(json!({})));
                        return Some(opened);
                    }
                    Err(error) => {
                        let _ = reply.send(Err(unsaved(error)));
                    }
                }
            }
            Ask::Note(..) => {}
            Ask::Call(_, reply) => {
                let _ = reply.send(Err(fault("store", trouble)));
            }
        }
    }
}

/// What a window gets first.
fn frame(session: &Session, empty: bool, rows: Vec<Value>, more: bool) -> Value {
    let s = session;
    let id = s.workspace.as_deref().map(crate::local::workspace_id);
    json!({"type":"session","run":s.run,"workspace":s.workspace,"workspace_id":id.and_then(Result::ok),
        "driver":s.driver,"model":s.model,"effort":s.effort,"empty":empty,"draft":s.draft,
        "rows":rows,"more":more})
}

/// Waits until one of the windows is gone.
async fn closed(windows: &[mpsc::Sender<Frame>]) {
    let closed = windows.iter().map(|window| Box::pin(window.closed()));
    futures_util::future::select_all(closed).await;
}

fn first() -> Session {
    Session {
        run: run_id(),
        workspace: None,
        driver: DRIVER.into(),
        model: MODEL.into(),
        effort: default_effort(MODEL).unwrap_or_default(),
        thread: None,
        draft: String::new(),
        solo: false,
        base: None,
        untracked: Default::default(),
        process: None,
    }
}

fn missing(root: &Path) -> String {
    format!(
        "The workspace {} does not exist. Restore the folder or run /restart.",
        root.display()
    )
}

fn run_id() -> String {
    format!("r{}", uuid::Uuid::new_v4().simple())
}

fn model(id: &str) -> Option<Value> {
    lead::models().into_iter().find(|m| m["id"] == id)
}

fn default_effort(id: &str) -> Option<String> {
    Some(model(id)?["defaultEffort"].as_str()?.to_owned())
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

impl Hub {
    /// An empty session that nobody watches yet.
    fn new(
        app: Arc<Daemon>,
        session: Session,
        events: mpsc::UnboundedSender<(u64, Value)>,
    ) -> Self {
        *app.session.open.lock().unwrap() = Some(session.clone());
        Self {
            desk: Arc::new(Mutex::new(Desk::new(&session.driver))),
            app,
            session,
            seq: 0,
            unsaved: BTreeMap::new(),
            empty: true,
            turn: None,
            waiting: Vec::new(),
            flight: None,
            late: None,
            editing: BTreeSet::new(),
            drafted: 0,
            listed: None,
            mail: Some(time::Instant::now()),
            asleep: true,
            client: None,
            clients: FERN,
            events,
            windows: Vec::new(),
            open: BTreeMap::new(),
            present: BTreeMap::new(),
            handoffs: BTreeMap::new(),
            commands: BTreeMap::new(),
            recorder: Default::default(),
        }
    }

    /// Says what the last end of the daemon interrupted.
    async fn recall(&mut self, cut: Option<Cut>) {
        if let Some(Cut { ms, accepted }) = cut {
            self.identify();
            let mut row = json!({"type":"done","status":"interrupted"});
            self.record(&row).await;
            row["ms"] = ms.into();
            row["accepted"] = accepted.into();
            row["message"] = CUT.into();
            self.add(row);
        }
        let aside = self.app.session.aside.lock().unwrap().take();
        if let Some(aside) = aside {
            let text = format!(
                "fern.db was damaged, so the daemon created a new one. The earlier conversation, tasks, \
                 memories and Event log are in {}. Fern deletes that file after 30 days.",
                aside.display()
            );
            self.add(json!({"type":"note","text":text}));
        }
        let ended = std::mem::take(&mut *self.app.session.ended.lock().unwrap());
        let ended = ended
            .into_iter()
            .filter(|(run, _)| *run == self.session.run);
        let mut ended: Vec<_> = ended.map(|(_, agent)| agent).collect();
        ended.sort_by_key(|agent| (agent.len(), agent.clone()));
        if !ended.is_empty() {
            let agents = match ended.len() {
                1 => "1 agent".into(),
                n => format!("{n} agents"),
            };
            let text = format!(
                "The daemon restarted. It interrupted {agents}: {}.",
                ended.join(", ")
            );
            self.add(json!({"type":"note","text":text}));
        }
        self.save().await;
    }

    // ---- windows

    /// Opens the session for a window: what it holds, then whatever is still open.
    async fn show(&mut self, body: &Value) -> mpsc::Receiver<Frame> {
        // Command line options of the app. They count only while nothing was sent.
        if self.empty && self.turn.is_none() {
            let mut next = self.session.clone();
            next.solo = body["solo"] == true;
            if let Some(root) = body["workspace"].as_str().and_then(folder) {
                next.workspace = Some(root);
            }
            let _ = self.change(next).await;
        }
        self.look();
        // A new window has no open editors and counts its drafts from 1.
        self.editing.clear();
        self.drafted = 0;
        let (window, frames) = mpsc::channel(BACKLOG);
        for frame in self.frames().await {
            let _ = window.try_send(Arc::new(frame));
        }
        self.windows.push(window);
        frames
    }

    /// What the session holds, and then what is still open.
    async fn frames(&mut self) -> Vec<Value> {
        self.save().await;
        let page = self.app.store.session_page(&self.session.run, i64::MAX);
        let (rows, more) = page.await.unwrap_or_else(|error| {
            eprintln!("fern: could not read the session: {error:#}");
            Default::default()
        });
        // What the store could not take is newer than its copy.
        let mut rows: BTreeMap<_, _> = rows.into_iter().map(|r| (r["seq"].as_i64(), r)).collect();
        for (&seq, row) in &self.unsaved {
            rows.insert(Some(seq), numbered(seq, row));
        }
        let rows = rows.into_values().collect();
        let mut frames = vec![frame(&self.session, self.empty, rows, more)];
        let present = self.open.values().chain(self.present.values());
        frames.extend(present.chain(self.handoffs.values()).cloned());
        frames
    }

    /// A window that does not keep up is dropped. It opens the session again and misses nothing.
    fn tell(&mut self, event: Value) {
        let event = Arc::new(event);
        self.windows.retain(|w| w.try_send(event.clone()).is_ok());
    }

    /// Tells the windows something about the present, and every window that opens later.
    fn set(&mut self, kind: &'static str, event: Value) {
        self.present.insert(kind, event.clone());
        self.tell(event);
    }

    /// A session whose workspace is gone cannot go on. It can as soon as the folder is back.
    fn look(&mut self) {
        let root = self.session.workspace.as_deref();
        let gone = root.filter(|root| !root.is_dir()).map(missing);
        let known = self
            .present
            .get("trouble")
            .map(|event| text(&event["message"]));
        if gone == known {
            return;
        }
        let offer = if gone.is_some() {
            &["restart"][..]
        } else {
            &[]
        };
        let event = json!({"type":"trouble","message":gone,"offer":offer});
        self.set("trouble", event);
        if gone.is_none() {
            self.present.remove("trouble");
        }
    }

    fn drop_present(&mut self, kinds: &[&str]) {
        self.present.retain(|kind, _| !kinds.contains(kind));
    }

    // ---- rows

    fn add(&mut self, row: Value) -> i64 {
        self.seq += 1;
        self.put(self.seq, row);
        self.seq
    }

    /// Shows a row and keeps it for the store, which gets a running answer once a second.
    fn put(&mut self, seq: i64, row: Value) {
        self.tell(numbered(seq, &row));
        self.unsaved.insert(seq, row);
    }

    /// Stores a change together with every row that is not stored in this version.
    async fn write(&mut self, mut change: Change) -> anyhow::Result<()> {
        let rows = self.unsaved.iter().map(|(n, row)| (*n, row.clone()));
        change.rows = rows.collect();
        let written = self.app.store.session_write(&self.session.run, change);
        written.await?;
        self.unsaved.clear();
        Ok(())
    }

    /// A row that cannot be stored now stays in memory. The next save takes it along.
    async fn save(&mut self) {
        if !self.unsaved.is_empty()
            && let Err(error) = self.write(Change::default()).await
        {
            eprintln!("fern: could not save the conversation: {error:#}");
        }
    }

    /// Changes the session only if the store took it.
    async fn change(&mut self, next: Session) -> Result<(), Fault> {
        let change = Change {
            session: Some(next.clone()),
            ..Default::default()
        };
        self.write(change).await.map_err(unsaved)?;
        *self.app.session.open.lock().unwrap() = Some(next.clone());
        self.session = next;
        Ok(())
    }

    // ---- requests

    async fn call(&mut self, body: Value) -> Answer {
        let op = text(&body["op"]);
        if matches!(op.as_str(), "send" | "command" | "again" | "resume") {
            signed_in().await?;
        }
        match op.as_str() {
            "send" => {
                self.send(&body).await?;
                // The user sent the result of a handoff.
                self.handoffs
                    .retain(|_, event| event["id"].is_null() || event["id"] != body["id"]);
                Ok(json!({}))
            }
            "command" => self.command(&body).await,
            "stop_command" => self.stop_command(&body),
            "edit" => self.edit(&body).await,
            "remove" => self.remove(&body).await,
            "again" => self.again(&body).await,
            "resume" => self.resume().await,
            "stop" => self.stop().await,
            "replace" => self.relaunch().await,
            "restart" => self.restart(body["cancel"] == true).await,
            "answer" => self.answer(&body).await,
            "handoff" => self.handoff(&body).await,
            "route" => self.route(&body).await,
            "adopt" => self.adopt(&body).await,
            "viewing" => {
                let agent = body["agent"].as_str();
                self.app
                    .view_folder(agent.map(|agent| (&*self.session.run, agent)));
                Ok(json!({}))
            }
            "draft" => {
                // An older one can arrive last, because each request has its own connection.
                let number = body["number"].as_u64().unwrap_or(self.drafted + 1);
                if number > self.drafted {
                    let next = Session {
                        draft: text(&body["text"]),
                        ..self.session.clone()
                    };
                    self.change(next).await?;
                    self.drafted = number;
                }
                Ok(json!({}))
            }
            "chats" => {
                self.save().await;
                let chats = self.app.store.session_chats().await.map_err(unread)?;
                Ok(json!({"chats":chats}))
            }
            // Of the open session, or of a closed one that is still stored.
            "page" => {
                let run = body["run"].as_str().unwrap_or(&self.session.run);
                let before = body["before"].as_i64().unwrap_or(i64::MAX);
                let page = self.app.store.session_page(run, before).await;
                let (rows, more) = page.map_err(unread)?;
                Ok(json!({"rows":rows,"more":more}))
            }
            _ => Err(fault(
                "invalid",
                format!("The daemon does not know the request {op:?}."),
            )),
        }
    }

    fn check(&mut self, id: &str, wire: &str, images: &[String]) -> Result<(), Fault> {
        self.look();
        let invalid = |message: &str| Err(fault("invalid", message));
        if !lead::identifier(id) {
            return invalid("The message has no valid ID.");
        }
        if wire.trim().is_empty() && images.is_empty() {
            return invalid("The message is empty.");
        }
        if let Err(reason) = lead::check_input(&self.session.driver, wire, images) {
            return invalid(&reason);
        }
        match &self.session.workspace {
            None => invalid("Choose a workspace first."),
            Some(root) if !root.is_dir() => invalid(&missing(root)),
            Some(_) => Ok(()),
        }
    }

    async fn answer(&mut self, body: &Value) -> Answer {
        let gone = || fault("gone", "This request has closed.");
        let request = body["request"].as_u64().ok_or_else(gone)?;
        let asked = self.open.get(&request).ok_or_else(gone)?;
        let answers = match &body["answers"] {
            Value::Null => HashMap::new(),
            map => serde_json::from_value(map.clone())
                .map_err(|_| fault("invalid", "The answers are not text."))?,
        };
        let action = if asked["type"] == "questions" {
            Action::Respond { request, answers }
        } else {
            Action::Decide {
                request,
                allow: body["allow"] == true,
                choice: body["choice"].as_str().map(str::to_owned),
                answers,
            }
        };
        let decision = match &action {
            Action::Decide { allow: false, .. } => Some("deny".to_owned()),
            Action::Decide { choice, .. } => Some(choice.clone().unwrap_or("once".into())),
            _ => None,
        };
        let client = self.client.as_ref().ok_or_else(gone)?;
        let lasts = matches!(&action, Action::Decide { allow: true, choice: Some(c), .. } if c == "session");
        client.actions.try_send(action).map_err(|_| gone())?;
        let asked = self.open.remove(&request).unwrap_or_default();
        self.tell(json!({"type":"resolved","request":request}));
        if let Some(choice) = decision {
            self.record(&json!({"type":"decision","choice":choice}))
                .await;
        }
        if lasts && asked["session"].is_string() {
            let what = asked["command"].as_str().or(asked["reason"].as_str());
            let known = self.present.remove("grants").unwrap_or_default();
            let mut items = known["items"].as_array().cloned().unwrap_or_default();
            items.push(json!({"text":what,"scope":asked["session"]}));
            self.set("grants", json!({"type":"grants","items":items}));
        }
        Ok(json!({}))
    }

    async fn route(&mut self, body: &Value) -> Answer {
        if self.turn.is_some() {
            return Err(fault(
                "busy",
                "The model and the workspace can change only between turns.",
            ));
        }
        let mut next = self.session.clone();
        if let Some(id) = body["model"].as_str() {
            let entry =
                model(id).ok_or_else(|| fault("invalid", "This model is not available."))?;
            next.driver = text(&entry["harness"]);
            next.model = id.into();
            next.effort = text(&entry["defaultEffort"]);
        }
        if let Some(effort) = body["effort"].as_str() {
            let entry = model(&next.model).unwrap_or_default();
            let known = entry["efforts"].as_array();
            if !known.is_some_and(|all| all.iter().any(|e| e == effort)) {
                return Err(fault("invalid", "This model does not support that effort."));
            }
            next.effort = effort.into();
        }
        if let Some(path) = body["workspace"].as_str() {
            let root = folder(path);
            next.workspace =
                Some(root.ok_or_else(|| fault("invalid", "This folder does not exist."))?);
        }
        let moved = next.driver != self.session.driver || next.workspace != self.session.workspace;
        if moved && !self.empty {
            return Err(fault(
                "pinned",
                "The workspace and the client are fixed for this session. Run /restart to change them.",
            ));
        }
        self.change(next).await?;
        if moved {
            self.disconnect();
        }
        let s = &self.session;
        self.tell(
            json!({"type":"route","model":s.model,"effort":s.effort,"driver":s.driver,
            "workspace":s.workspace}),
        );
        Ok(json!({}))
    }

    /// Goes on with a chat from before the update, as long as this session holds nothing.
    async fn adopt(&mut self, body: &Value) -> Answer {
        let run = text(&body["run"]);
        if self.seq > 0 {
            return Ok(json!({"adopted":run == self.session.run}));
        }
        let invalid = |message: &str| fault("invalid", message);
        let thread = text(&body["thread"]).parse().ok();
        let driver = text(&body["driver"]);
        let models = lead::models();
        let mut models = models.iter().filter(|m| m["harness"] == *driver);
        let first = models.next();
        let route = first.map(|first| models.find(|m| m["id"] == body["model"]).unwrap_or(first));
        let (Some(thread), Some(route), true) = (thread, route, crate::workspace::valid_run(&run))
        else {
            return Err(invalid("The saved chat is not valid."));
        };
        let root = body["workspace"].as_str().and_then(folder);
        let root =
            root.ok_or_else(|| invalid("The workspace of the saved chat does not exist."))?;
        let read = serde_json::from_value(body["read"].clone())
            .map_err(|_| invalid("The read marks of the saved chat are not valid."))?;
        let efforts = route["efforts"].as_array();
        let effort = efforts.and_then(|all| all.iter().find(|e| **e == body["effort"]));
        let (base, untracked) = base::base(&root, &run).await;
        let next = Session {
            run,
            workspace: Some(root),
            driver: driver.clone(),
            model: text(&route["id"]),
            effort: text(effort.unwrap_or(&route["defaultEffort"])),
            thread: Some(thread),
            base,
            untracked,
            ..self.session.clone()
        };
        let resume = match &*driver {
            "claude" => "claude --resume",
            "codex" => "codex resume",
            _ => "agy --conversation",
        };
        let note = format!(
            "This session continues your last chat from before the update. Its earlier messages are \
             stored by {}. Run {resume} {thread} in a terminal to read them.",
            crate::commands::driver_name(&driver)
        );
        let note = json!({"type":"note","text":note});
        let adopted = self.app.store.session_adopt(next.clone(), note, read);
        let adopted = adopted.await.map_err(unsaved)?;
        if adopted {
            *self.app.session.open.lock().unwrap() = Some(next.clone());
            (self.session, self.seq, self.empty) = (next, 1, false);
            self.disconnect();
            self.mail = Some(time::Instant::now());
            // A window that is open already opens the session again.
            self.windows.clear();
        }
        Ok(json!({"adopted":adopted}))
    }

    // ---- the client

    fn begin(&mut self, row: Value) {
        self.empty = false;
        self.turn = Some(Turn {
            at_ms: row["at_ms"].as_i64().unwrap_or_default(),
            name: None,
            stopping: false,
            refused: false,
            letter: None,
            said: None,
            again: None,
            empty: false,
            items: HashMap::new(),
        });
        self.mark();
        self.seq += 1;
        self.tell(numbered(self.seq, &row));
    }

    /// Hands a message to the client, which starts first if none runs.
    fn pass(&mut self, text: String, images: Vec<String>) {
        let action = Action::Send {
            text,
            images,
            model: self.session.model.clone(),
            effort: self.session.effort.clone(),
        };
        let action = match &self.client {
            Some(client) if client.ready => match client.actions.try_send(action) {
                Ok(()) => return,
                Err(e) => e.into_inner(),
            },
            _ => action,
        };
        self.connect(action);
    }

    fn connect(&mut self, first: Action) {
        self.disconnect();
        self.set("progress", json!({"type":"progress","phase":"connecting"}));
        self.identify();
        self.clients += 1;
        let number = self.clients;
        let s = &self.session;
        let options = lead::Open {
            workspace: s.workspace.clone().unwrap_or_default(),
            model: s.model.clone(),
            driver: s.driver.clone(),
            thread: s.thread,
            run: Some(s.run.clone()),
            solo: s.solo,
        };
        let (actions, inbox) = mpsc::channel(16);
        let events = self.events.clone();
        let task = tokio::spawn(async move {
            let emit = |event: Value| {
                let _ = events.send((number, event));
            };
            let run = options.run.clone().unwrap_or_default();
            let ended = match lead::Tools::installed() {
                Ok(tools) => lead::drive(tools, &options, &run, inbox, &emit).await,
                Err(reason) => Err(reason),
            };
            emit(json!({"type":"closed","message":ended.err()}));
        });
        self.client = Some(Client {
            number,
            actions,
            task,
            ready: false,
            first: Some(first),
        });
    }

    /// Ends the client's process. The next message resumes its session in a new one.
    async fn relaunch(&mut self) -> Answer {
        self.disconnect();
        if self.turn.is_some() || self.flight.is_some() {
            self.record(&json!({"type":"done","status":"interrupted"}))
                .await;
            self.finish("interrupted", None, None).await;
        }
        let client = crate::commands::driver_name(&self.session.driver);
        let text = format!(
            "{client} was stopped. The next message resumes its session in a new process. \
             Agents keep running."
        );
        self.add(json!({"type":"note","text":text}));
        self.save().await;
        Ok(json!({}))
    }

    /// Goes on without the client's session if that is gone, for example because the user deleted it.
    async fn renew(&mut self) {
        let Some(thread) = self.session.thread.take() else {
            return;
        };
        self.disconnect();
        let client = crate::commands::driver_name(&self.session.driver);
        let text = format!(
            "{client} no longer has the session {thread}. This turn starts a new one, which does not \
             know the messages above."
        );
        self.add(json!({"type":"note","text":text}));
        let next = self.session.clone();
        let _ = self.change(next).await;
    }

    /// Whether the turn goes on although the client failed: it used nothing, and this is the first
    /// failure. The message goes to the same model once more.
    async fn retry(&mut self, event: &Value) -> bool {
        let failed = match event["type"].as_str() {
            Some("done") => event["status"] == "failed",
            Some("closed") => self.session.thread.is_some(),
            _ => event["retryable"] == true,
        };
        // Then the client did not even read the message.
        let lost = event["message"].as_str().is_some_and(lead::lost);
        let Some(turn) = &mut self.turn else {
            return false;
        };
        let used = !turn.empty || event["accepted"] == true || self.flight.is_some();
        if !failed || used && !lost || turn.stopping {
            return false;
        }
        let Some((text, images)) = turn.again.take() else {
            return false;
        };
        turn.name = None;
        self.withdraw();
        if lost {
            self.renew().await;
        }
        let retrying = json!({"type":"progress","phase":"retrying"});
        self.record(&retrying).await;
        self.set("progress", retrying);
        self.pass(text, images);
        true
    }

    /// Saves a lasting correction in what the user wrote, if the user turned that on.
    async fn learn(&mut self, text: String) {
        let root = self.session.workspace.as_deref();
        let Some(Ok(workspace)) = root.map(crate::local::workspace_id) else {
            return;
        };
        if text.chars().count() > 12_000 {
            return;
        }
        let request = json!({"op":"feedback","kind":"correction","stage":"chat","text":text,
            "session":self.session.run,"workspace_id":workspace,"folder":root,"profile_id":"local"});
        let saved = self.app.store.memory(request).await;
        if saved.is_ok_and(|reply| reply["recorded"].as_i64() > Some(0)) {
            self.tell(json!({"type":"learned"}));
        }
    }

    /// Ends the client's process and what depended on it.
    fn disconnect(&mut self) {
        self.client = None;
        let (desk, ended) = self.desk.lock().unwrap().next(&self.session.driver);
        self.desk = Arc::new(Mutex::new(desk));
        for event in ended {
            let _ = self.events.send((self.clients, event));
        }
        self.drop_present(&["tools", "compaction"]);
        if self.present.remove("grants").is_some() {
            self.tell(json!({"type":"grants","items":[]}));
        }
    }

    async fn hear(&mut self, mut event: Value) {
        self.record(&event).await;
        if let Some(turn) = &mut self.turn {
            let kind = event["type"].as_str().unwrap_or_default();
            let used = event["input"].as_i64() > Some(0) || event["output"].as_i64() > Some(0);
            if kind == "usage" {
                turn.empty = !used;
            }
            let work =
                "item delta plan approval questions view_request handoff_request steered included";
            if kind == "usage" && used || work.split(' ').any(|k| k == kind) {
                turn.again = None;
            }
        }
        match event["type"].as_str().unwrap_or_default() {
            "process" => {
                let pid = event["pid"].as_i64().unwrap_or_default();
                let next = Session {
                    process: crate::process::identity(pid as i32),
                    ..self.session.clone()
                };
                let _ = self.change(next).await;
            }
            "ready" => {
                self.bind(&event["thread"]).await;
                if let Some(client) = &mut self.client {
                    client.ready = true;
                    if let Some(first) = client.first.take() {
                        let _ = client.actions.try_send(first);
                    }
                }
            }
            "session" => {
                self.bind(&event["id"]).await;
                if let Some(servers) = event.get_mut("servers") {
                    let servers = servers.take();
                    self.set("tools", json!({"type":"tools","servers":servers}));
                }
            }
            "sent" => {
                if self.turn.is_none() {
                    self.carried().await;
                }
                let Some(turn) = &mut self.turn else { return };
                turn.name = Some(text(&event["turn"]));
                let (letter, said) = (turn.letter.take(), turn.said.take());
                if let Some(through) = letter {
                    self.took(through).await;
                }
                if let Some(said) = said {
                    self.accepted(said).await;
                }
            }
            "steered" => {
                let taken = event["ok"] == true;
                self.steered(&text(&event["id"]), taken).await;
            }
            // Its output comes before the answer to a message that is already on its way.
            "background" if self.turn.is_some() => {}
            "background" => {
                let s = &self.session;
                let row = json!({"type":"turn","id":event["turn"],"at_ms":now_ms(),"text":"","images":0,
                    "model":s.model,"effort":s.effort,"from":"background"});
                self.unsaved.insert(self.seq + 1, row.clone());
                self.begin(row);
                self.turn.as_mut().unwrap().name = Some(text(&event["turn"]));
            }
            "item" => {
                let id = text(&event["item"]["id"]);
                self.replace(id, event);
            }
            "plan" | "usage" => self.replace(text(&event["type"]), event),
            "delta" => self.grow(event),
            "progress" => self.set("progress", event),
            "quiet" => self.set("quiet", event),
            "tools" => self.set("tools", event),
            "compaction" => self.set("compaction", event),
            "approval" | "questions" => {
                if let Some(request) = event["request"].as_u64() {
                    self.open.insert(request, event.clone());
                    self.tell(event);
                }
            }
            "resolved" => {
                let request = event["request"].as_u64().unwrap_or_default();
                if self.open.remove(&request).is_some() {
                    self.tell(event);
                }
            }
            "stopping" | "notice" | "view_request" => self.tell(event),
            "interrupt_failed" => {
                if let Some(turn) = &mut self.turn {
                    turn.stopping = false;
                }
                self.tell(json!({"type":"notice","message":event["message"],"stopping":false}));
            }
            "handoff_request" => {
                let seen = self.desk.lock().unwrap().observe(&event["source"]);
                for mut event in seen {
                    if event["state"] == "ask" {
                        event["routes"] = crate::handoff::routes();
                    }
                    self.record(&event).await;
                    self.handed(event);
                }
            }
            "handoff" => self.handed(event),
            "error" | "done" if self.retry(&event).await => {}
            "error" => {
                self.finish("failed", event["message"].as_str(), Some(false))
                    .await
            }
            // Only the output before the message has ended. The answer to it follows.
            "done"
                if event["continuing"] == true
                    && self.turn.as_ref().is_some_and(|t| t.name.is_none()) =>
            {
                self.withdraw();
            }
            "done" => {
                // Claude reads what came too late for this turn next.
                let flight = self.flight.take_if(|_| event["continuing"] == true);
                let status = text(&event["status"]);
                let accepted = event["accepted"].as_bool();
                self.finish(&status, event["message"].as_str(), accepted)
                    .await;
                if flight.is_some() {
                    (self.flight, self.late) = (flight, None);
                }
            }
            "closed" => {
                self.disconnect();
                // Without a turn there is nothing to say. The next message starts a new process.
                if self.turn.is_none() && self.flight.is_none() || self.retry(&event).await {
                    return;
                }
                let stopped = self.turn.as_ref().is_some_and(|turn| turn.stopping);
                let status = if stopped { "interrupted" } else { "failed" };
                let message = event["message"].as_str().filter(|_| !stopped);
                self.finish(status, message, None).await;
            }
            _ => {}
        }
    }

    async fn bind(&mut self, id: &Value) {
        let thread = id.as_str().and_then(|id| id.parse().ok());
        if thread.is_some() && thread != self.session.thread {
            self.session.thread = thread;
            let change = Change {
                session: Some(self.session.clone()),
                ..Default::default()
            };
            if let Err(error) = self.write(change).await {
                eprintln!("fern: could not save the client's session ID: {error:#}");
            }
        }
    }

    /// Stores an item, or replaces its earlier version. A delta can come before the item.
    fn replace(&mut self, id: String, row: Value) {
        let known = self.turn.as_ref().and_then(|t| Some(t.items.get(&id)?.0));
        let seq = match known {
            Some(seq) => {
                self.put(seq, row.clone());
                seq
            }
            None => self.add(row.clone()),
        };
        if let Some(turn) = &mut self.turn {
            turn.items.insert(id, (seq, row));
        }
    }

    fn grow(&mut self, event: Value) {
        let Some(turn) = &mut self.turn else { return };
        let id = text(&event["id"]);
        let (seq, row) = turn.items.entry(id).or_insert_with(|| {
            self.seq += 1;
            let item = json!({"id":event["id"],"role":"assistant","text":""});
            (self.seq, json!({"type":"item","item":item}))
        });
        if let Value::String(said) = &mut row["item"]["text"] {
            said.push_str(event["text"].as_str().unwrap_or_default());
        }
        self.unsaved.insert(*seq, row.clone());
        self.tell(event);
    }

    /// Ends the turn, if one runs. `accepted` says whether the client took the message, where it knows.
    async fn finish(&mut self, status: &str, message: Option<&str>, accepted: Option<bool>) {
        self.withdraw();
        self.drop_present(&["progress", "quiet"]);
        self.settle();
        let turn = self.turn.take();
        // After anything but a complete turn, only a new message of an agent opens one.
        self.mail = (status == "completed").then(time::Instant::now);
        if status != "completed" && turn.as_ref().is_none_or(|turn| !turn.stopping) {
            self.pause(match status {
                "failed" => Pause::Failed,
                _ => Pause::Ended,
            })
            .await;
        }
        if let Some(turn) = turn {
            let mut row = json!({"type":"done","status":status,"ms":now_ms() - turn.at_ms,
                "accepted":accepted.unwrap_or(turn.name.is_some())});
            if let Some(message) = message {
                row["message"] = message.into();
            }
            self.add(row);
        } else if let Some(message) = message {
            self.tell(json!({"type":"notice","message":message}));
        }
        self.save().await;
    }

    /// Nobody can answer what is still open.
    fn withdraw(&mut self) {
        for request in std::mem::take(&mut self.open).into_keys() {
            self.tell(json!({"type":"resolved","request":request}));
        }
    }

    /// An update of the daemon waits until nothing is on its way, and so does sleep.
    fn mark(&self) {
        let busy = self.turn.is_some() || self.flight.is_some() || self.handing();
        self.app.session.busy.store(busy, SeqCst);
        self.app.session.asking.store(!self.open.is_empty(), SeqCst);
        let commanding = !self.commands.is_empty();
        self.app.session.commanding.store(commanding, SeqCst);
        let awake = (!self.asleep).then(|| self.session.run.clone());
        let before = std::mem::replace(&mut *self.app.session.awake.lock().unwrap(), awake.clone());
        if before != awake {
            for run in before.iter().chain(&awake) {
                self.app.cleanup_disconnected_run(run);
                self.app.queue_changed(run);
            }
        }
    }

    /// Whether another client makes a call that the user approved.
    fn handing(&self) -> bool {
        let runs = |event: &Value| event["state"] != "ask" && event["state"] != "done";
        self.handoffs.values().any(runs)
    }

    // ---- one tool call by another client

    /// A window that opens later gets the whole call with its latest state. A result waits until the user
    /// sends or dismisses it, but only in memory, because it can hold a reply.
    fn handed(&mut self, mut event: Value) {
        let request = event["request"].as_u64().unwrap_or_default();
        if event["state"] == "done" {
            event["id"] = uuid::Uuid::new_v4().to_string().into();
            self.handoffs.insert(request, event.clone());
        } else {
            let whole = self.handoffs.entry(request).or_insert_with(|| json!({}));
            for (key, value) in event.as_object().into_iter().flatten() {
                whole[key] = value.clone();
            }
        }
        self.tell(event);
    }

    async fn handoff(&mut self, body: &Value) -> Answer {
        let gone = || fault("gone", "This request has closed.");
        let request = body["request"].as_u64().ok_or_else(gone)?;
        match body["action"].as_str() {
            Some("decline") => {
                let event = self.desk.lock().unwrap().decline(request);
                let event = event.ok_or_else(gone)?;
                self.record(&event).await;
                self.handed(event);
            }
            Some("stop") => self.desk.lock().unwrap().stop(request),
            Some("dismiss") => {
                let done = |event: &Value| event["state"] == "done";
                if self.handoffs.get(&request).is_some_and(done) {
                    self.handoffs.remove(&request);
                }
            }
            Some("approve") => {
                signed_in().await?;
                let client = text(&body["client"]);
                let (model, effort) = crate::handoff::route(&client)
                    .ok_or_else(|| fault("invalid", "Choose a client."))?;
                let cwd = self.session.workspace.clone().ok_or_else(gone)?;
                let tools = lead::Tools::installed().map_err(|e| fault("invalid", e))?;
                let chosen = tools.harness(&client, model, &cwd).await;
                let chosen = chosen.map_err(|reason| fault("invalid", reason))?;
                let grant = self.desk.lock().unwrap().approve(request, &client);
                let grant = grant.map_err(|reason| fault("gone", reason.to_string()))?;
                let (events, number) = (self.events.clone(), self.clients);
                let desk = Arc::downgrade(&self.desk);
                tokio::spawn(async move {
                    let place = Place {
                        exe: &chosen.exe,
                        path: &chosen.path,
                        cwd: &cwd,
                        model,
                        effort,
                    };
                    let emit = |event: Value| {
                        let _ = events.send((number, event));
                    };
                    crate::handoff::run(grant, place, &emit).await;
                    if let Some(desk) = desk.upgrade() {
                        desk.lock().unwrap().stop(request);
                    }
                });
            }
            _ => return Err(fault("invalid", "This action is unavailable.")),
        }
        Ok(json!({}))
    }
}

fn numbered(seq: i64, row: &Value) -> Value {
    let mut row = row.clone();
    row["seq"] = seq.into();
    row
}

fn folder(path: &str) -> Option<PathBuf> {
    let path = Path::new(path);
    (path.is_absolute() && path.is_dir())
        .then(|| path.canonicalize().ok())
        .flatten()
}
