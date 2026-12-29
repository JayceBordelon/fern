//! The process monitor owns the child, its private workspace and both pipes until exit.
//! The directory is locked only for short in-memory changes, never while waiting for I/O.
use crate::{
    daemon::{Daemon, messages::message},
    failures, harness, local, now_ms,
    process::{Descendants, OWNER},
    router,
    store::{
        projects::Folder,
        tasks::{State, Task},
        unavailable,
    },
    tasks::{self, Children, Creator, LEAD, Limits, keeps_results, limits, reason, waits_on},
    workspace,
};
use anyhow::{Context, Result, bail, ensure};
use futures_util::FutureExt;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    panic::AssertUnwindSafe,
    process::Stdio,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::Child,
    sync::{MutexGuard, Notify, watch},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

mod disk;
mod mailbox;
mod recovery;
use mailbox::{Delivery, Input, Mailbox};
#[cfg(test)]
mod lifecycle;

const RECONNECT: &str = "Reconnecting...";

/// How long an agent can be silent in a turn before the Orchestrator hears of it. A client shows a tool
/// call when it starts and when it ends, and nothing in between. Claude lets one command run for ten
/// minutes, and a model can think for nearly as long, so less than that says nothing.
const SILENCE: Duration = Duration::from_secs(15 * 60);

static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:quota (?:has been |is )?(?:reached|exceeded|exhausted|depleted)|(?:usage|rate) limit (?:reached|exceeded)|hit your usage limit|out of quota|quota_exceeded|insufficient_quota)\b").unwrap()
});

static PROVIDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:api error|overloaded|at capacity|internal server error|bad gateway|service unavailable|stream disconnected|connection (?:error|refused|reset|closed)|network error|fetch failed)\b").unwrap()
});

/// What happened when the dispatcher tried to start a task.
pub(crate) enum Claim {
    Started,
    /// It was cancelled, held or claimed in the meantime.
    Gone,
    /// It stays queued for this public reason and is tried again.
    Refused(&'static str),
    /// Its model cannot start now. It stays queued too, and whoever queued it can name another one.
    Blocked(String),
    /// Nothing was launched. The route is the one this claim picked, if it got that far.
    Failed(String, Option<Value>),
}

/// Only a fixed, public failure category can reach telemetry. Harness errors may contain secrets.
fn failure_code(reason: &str) -> &'static str {
    let lower = reason.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| lower.contains(word));
    if QUOTA.is_match(reason) {
        "rate_limited"
    } else if has(&["permission denied"]) {
        "permission_denied"
    } else if has(&["timeout", "timed out"]) {
        "timeout"
    } else if has(&["prompt is too long", "context window", "context length"]) {
        "context_exhausted"
    } else if PROVIDER.is_match(reason) {
        "provider_error"
    } else if has(&["exit status", "signal:", "exited", "no output for"]) {
        "exited"
    } else {
        "unknown"
    }
}
fn random() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

/// Tells the Orchestrator what an agent never read, when its task goes to a new agent instead of
/// ending with a result.
fn lost_mail(w: &Worker, text: &str) -> Value {
    let text = format!("This agent never started, so its task waits for a new one. {text}");
    message(&w.run, &w.id, LEAD, "note", &text)
}

fn role_name(task: &str) -> Result<&'static str> {
    Ok(match task {
        "explore" => "explorer",
        "research" => "researcher",
        "implement" => "implementer",
        "implement_hard" => "implementer-hard",
        "review" => "reviewer",
        "long_horizon" => "long-horizon",
        "quick" => "quick-lookup",
        _ => bail!("Choose a known worker task."),
    })
}
fn source(harness: &str) -> &str {
    if harness == "claude" {
        "claude-code"
    } else {
        harness
    }
}

#[derive(Default)]
pub(crate) struct Workers {
    /// Keyed by run and worker id, because every run counts from `w1`.
    all: Mutex<HashMap<(String, String), Worker>>,
    /// Never held for what can take long, like a checkout. A [`Slot`] or a [`Waking`] keeps the place
    /// of an agent meanwhile, and whoever holds one looks at everything again under this lock.
    pub(crate) changes: tokio::sync::Mutex<()>,
    starts: Mutex<Vec<Arc<Start>>>,
    started: Notify,
    /// One lock for each worktree, because several agents can need the same one back.
    folders: Mutex<HashMap<std::path::PathBuf, Arc<tokio::sync::Mutex<()>>>>,
}

struct Start {
    run: String,
    task: String,
    stop: CancellationToken,
    named: CancellationToken,
}

/// A task whose agent is about to start. It counts as a running agent.
pub(crate) struct Slot(Arc<Daemon>, Arc<Start>);

impl Slot {
    /// The start was called off, or the daemon stops.
    pub(crate) fn stopped(&self) -> bool {
        self.1.stop.is_cancelled()
    }
    /// Its agent has a number, or needs too long to get one. The task behind it may go ahead.
    fn pass(&self) {
        self.1.named.cancel();
    }
    pub(crate) fn passed(&self) -> impl Future<Output = ()> + Send + 'static {
        self.1.named.clone().cancelled_owned()
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.pass();
        let workers = &self.0.workers;
        workers
            .starts
            .lock()
            .unwrap()
            .retain(|start| !Arc::ptr_eq(start, &self.1));
        workers.started.notify_waiters();
    }
}

/// An agent without a process that is about to start another turn. It reads as working, and goes back
/// to what it `was` if nothing comes of it.
pub(crate) struct Waking {
    app: Arc<Daemon>,
    run: String,
    id: String,
    was: &'static str,
    stop: CancellationToken,
    done: CancellationToken,
}

impl Drop for Waking {
    fn drop(&mut self) {
        let _ = self.app.workers.with(&self.run, &self.id, |w| {
            if std::mem::take(&mut w.starting) {
                w.status = self.was;
            }
        });
        self.done.cancel();
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
enum FailureRecord {
    #[default]
    None,
    Automatic,
    Reported,
}

#[derive(Clone, Default)]
struct Worker {
    id: String,
    run: String,
    title: String,
    task: String,
    /// The queued task this agent works on. Agents from before the queue have none.
    task_id: Option<String>,
    /// `lead` or the agent that queued the task.
    creator: String,
    /// Its turn ended to wait for child tasks.
    parked: bool,
    /// The Orchestrator has been told that this agent cannot resume yet.
    blocked: bool,
    /// Its next process is on the way. See [`Waking`].
    starting: bool,
    role: String,
    prompt: String,
    full: bool,
    cwd: String,
    branch: Option<String>,
    run_dir: std::path::PathBuf,
    /// The ledger's name for `cwd`. Kept so an attempt ends in the workspace where it began.
    workspace: Option<String>,
    /// Names the latest process, one per start and follow-up. Until a retry starts its own, this is
    /// the attempt it retries.
    attempt: Option<String>,
    route: Value,
    available: Value,
    /// How the workspace was set up, when there is something to say about it.
    note: Option<(bool, String)>,
    user: Option<String>,
    base: Option<String>,
    repo: Option<String>,
    head: Option<String>,
    before: Value,
    start: i64,
    /// The latest event, which is its end once it finished.
    heard: i64,
    events: Vec<Value>,
    failure_record: FailureRecord,
    committing: bool,
    status: &'static str,
    output: Output,
    history: Vec<String>,
    delivered_seq: Option<i64>,
    /// Its open questions, oldest first. Each closes on its own.
    questions: Vec<i64>,
    /// It was told to end this turn and wait for an answer.
    asking: bool,
    /// What it has read since its last result.
    unanswered: Vec<i64>,
    /// Its task's prompt has no result yet.
    briefed: bool,
    token: String,
    /// Names it to its programs, for as long as it exists. See [`Descendants::grow`].
    owner: String,
    /// What it started and what still runs of that, over all its turns.
    programs: Descendants,
    pid: Option<i32>,
    /// Its turn has ended, but the ledger does not know yet. Nobody starts the next one until then.
    unsaved: bool,
    inbox: Option<Mailbox>,
    held: Vec<Delivery>,
    cancel: CancellationToken,
    done: CancellationToken,
}
#[derive(Default, Clone)]
struct Output {
    /// The harness showed work of its own.
    produced: bool,
    session: Option<String>,
    reply: Option<String>,
    error: Option<String>,
    /// The harness sent its final turn event.
    ended: bool,
    /// Claude has answered all it read so far. Mail may still wait.
    answered: bool,
    /// The harness is shortening its own context, which can take minutes.
    compacting: bool,
    /// The messages the latest reply answers.
    replies_to: Vec<i64>,
}

/// What an agent hears of its child tasks, and which ones that covers.
#[derive(Default)]
pub(crate) struct News {
    pub text: String,
    pub of: Vec<String>,
}

/// What became of an agent whose turn has ended.
enum Saved {
    /// It waits for this many child tasks.
    Parked(usize),
    /// Its last message with its number, and the agents of the child tasks that ended with its own.
    Ended(Option<(i64, Value)>, Vec<String>),
}

struct Launch {
    child: Child,
    input: String,
    token: String,
    workspace: Option<tempfile::TempDir>,
}

struct Process {
    run: String,
    id: String,
    harness: String,
    cancel: CancellationToken,
    done: CancellationToken,
    child: Child,
    input: Input,
    workspace: Option<tempfile::TempDir>,
}

impl Worker {
    fn number(&self) -> u64 {
        self.id
            .strip_prefix('w')
            .and_then(|n| n.parse().ok())
            .unwrap_or(0)
    }

    fn parent(&self) -> &str {
        if self.creator.is_empty() {
            LEAD
        } else {
            &self.creator
        }
    }

    fn harness(&self) -> &str {
        text(&self.route["harness"])
    }
    fn model(&self) -> &str {
        text(&self.route["model"])
    }
    /// Who makes its model, whichever client runs it.
    fn provider(&self) -> &'static str {
        match self.harness() {
            _ if self.model().starts_with("claude-") => "Anthropic",
            "codex" => "OpenAI",
            _ => "Google",
        }
    }
    /// One ledger line about the latest attempt, or none without a workspace to file it under. Its
    /// source is who acted: the user, the orchestrator or the worker itself. The model is always the
    /// worker's, never the driver's. Titles, prompts, replies, errors and paths stay out.
    fn activity(&self, actor: &str, kind: &str, status: &str) -> Option<Value> {
        Some(
            json!({"op":"append","workspace_id":self.workspace.as_ref()?,"profile_id":"local",
            "event_id":uuid::Uuid::new_v4().to_string(),"parent_id":self.attempt,"attempt_id":self.attempt,
            "source":actor,"kind":kind,"status":status,"run_id":self.run,"agent_id":self.id,
            "harness":self.harness(),"model":failures::catalog_model_id(self.harness(),self.model())}),
        )
    }
    /// Moves on to a new attempt and returns the lines that open it: how it came about, then the
    /// access it was given. The first line's id names the attempt, so later lines can point back to
    /// it, and its own parent is the attempt it follows up or retries.
    fn open(&mut self, kind: &str) -> Vec<Value> {
        let earlier = self.attempt.replace(uuid::Uuid::new_v4().to_string());
        let mut started = self.activity("orchestrator", kind, "running");
        if let Some(line) = &mut started {
            line["event_id"] = self.attempt.clone().into();
            line["parent_id"] = earlier.into();
        }
        let access = if self.full { "full" } else { "restricted" };
        let granted = self.activity("orchestrator", "worker.access", access);
        started.into_iter().chain(granted).collect()
    }
    /// Everything it started that still runs. The caller ends that, because its task has ended.
    fn leftover(&mut self) -> Descendants {
        self.programs.grow(Some(&self.owner));
        std::mem::take(&mut self.programs)
    }
    fn state(&self) -> &'static str {
        if self.asking && !self.questions.is_empty() && self.status == "working" {
            "waiting"
        } else {
            self.status
        }
    }
    /// Names in a result what it answers: all this agent read since its last one, and its task's
    /// prompt the first time. `stored` settles that once the result is safe.
    fn claim(&mut self, row: &mut Value) {
        self.output.replies_to = self.unanswered.clone();
        row["msg"]["replies_to"] = json!(self.unanswered);
        if self.briefed {
            row["msg"]["task"] = json!(self.task_id);
        }
    }
    /// What a stored result names has its answer.
    fn stored(&mut self, row: &Value) {
        let msg = &row["msg"];
        if let Some(named) = msg["replies_to"].as_array() {
            self.unanswered.retain(|seq| !named.contains(&json!(seq)));
        }
        if msg.get("task").is_some() {
            self.briefed = false;
        }
    }
    /// The end of a turn that is not the agent's last one, for the Orchestrator to read. The links
    /// of a child belong in its result, because that goes to another agent.
    fn turn_note(&mut self, reply: &str, answers: bool) -> Value {
        let mut note = message(&self.run, &self.id, LEAD, "note", reply);
        if answers && self.parent() == LEAD {
            self.claim(&mut note);
        }
        note
    }
    fn location(&self) -> Value {
        json!({"path":self.cwd,"branch":self.branch,"base":self.base})
    }
    fn resolved(&self) -> Value {
        let mut row = json!({
            "worker":self.id,"title":self.title,"status":self.state(),"task":self.task,"role":self.role,
            "harness":self.harness(),"model":self.model(),"effort":self.route["effort"],
            "effort_source":self.route["effort_source"],"access":{"full":self.full,"internet":true},
            "workspace":self.location()
        });
        if let Some((shared, note)) = &self.note {
            row["workspace"]["shared"] = (*shared).into();
            row["workspace"]["note"] = note.as_str().into();
        }
        if !self.questions.is_empty() {
            row["questions"] = json!(self.questions);
        }
        row
    }
    fn status(&self) -> Value {
        let mut status = self.resolved();
        let fields = json!({
            "question":self.questions.first(),"questions":self.questions,"reason":self.route["reason"],
            "replies_to":self.output.replies_to,"unanswered":self.unanswered,
            "session":self.output.session,"reply":self.output.reply,"error":self.output.error,
            "history":self.history,"delivered_seq":self.delivered_seq,
            "pending":self.inbox.iter().flat_map(Mailbox::pending).chain(self.held.iter().map(|d| d.seq)).collect::<Vec<_>>()
        });
        if let (Value::Object(map), Value::Object(fields)) = (&mut status, fields) {
            map.extend(fields);
        }
        status
    }
    fn failure(&self, at: i64) -> Value {
        json!({"model":failures::catalog_model_id(self.harness(),self.model()),"task":self.task,"at":at,"blame":"worker"})
    }
    /// The agent's part of a failure report. What a grading found stays on this machine: `prompt` holds
    /// none of it, and with `graded` the reply is left out, because it can answer a follow-up.
    fn report(&self, graded: bool) -> Value {
        json!({"title":self.title,"reply":self.output.reply.as_ref().filter(|_| !graded),
            "error":self.output.error,"cwd":self.cwd,"task":self.task,"role":self.role,
            "prompt":self.prompt,"repo":self.repo,"base_sha":self.base,"head_sha":self.head,
            "beforeFiles":self.before})
    }
    fn prompt(&self, prompt: &str) -> String {
        let network = if !self.full && self.harness() == "claude" {
            include_str!("../../prompts/worker-network.txt")
        } else {
            ""
        };
        let workspace = crate::prompts::fill(
            include_str!("../../prompts/worker-workspace.txt"),
            &[
                ("FERN_WORKSPACE", &self.cwd),
                ("FERN_BRANCH", self.branch.as_deref().unwrap_or("none")),
                ("FERN_BASE", self.base.as_deref().unwrap_or("none")),
            ],
        );
        format!("{prompt}{network}{workspace}")
    }
    async fn prepare(&self, prompt: &str) -> Result<harness::Prepared> {
        harness::worker(
            self.harness(),
            &self.run,
            &self.id,
            self.model(),
            text(&self.route["effort"]),
            &self.prompt(prompt),
            self.output.session.as_deref(),
            self.full,
        )
        .await
    }

    /// The agent record Fern stores for this worker. Each start and resume sends it again.
    fn agent(&self) -> Value {
        let family = match self.provider() {
            "Anthropic" => "anthropic",
            "OpenAI" => "openai",
            _ => "neutral",
        };
        json!({"run_id":self.run,"agent_id":self.id,"role":self.role,"title":self.title,"family":family,"model":self.model(),
            "effort":self.route["effort"],"effort_source":self.route["effort_source"],
            "access":self.full.then_some("full"),"first_ms":now_ms(),
            "parent_id":self.parent(),"task_id":self.task_id})
    }
}
impl Workers {
    // Shared-directory edits belong to the lead. Only return checkouts Fern created.
    pub(crate) fn worktrees(&self, run: &str) -> serde_json::Map<String, Value> {
        self.all
            .lock()
            .unwrap()
            .values()
            .filter(|w| w.run == run && w.run_dir.join(&w.id) == std::path::Path::new(&w.cwd))
            .map(|w| {
                let mut row = w.location();
                // The viewer compares the branch there when the folder is gone.
                row["repo"] = json!(workspace::repository(std::path::Path::new(&w.cwd)));
                (w.id.clone(), row)
            })
            .collect()
    }

    fn with<T>(&self, run: &str, id: &str, f: impl FnOnce(&mut Worker) -> T) -> Result<T> {
        let mut all = self.all.lock().unwrap();
        let w = all
            .get_mut(&(run.to_owned(), id.to_owned()))
            .with_context(|| format!("No worker \"{id}\" in this run."))?;
        Ok(f(w))
    }
    /// Whether an agent, or something it started, is this process.
    pub(crate) fn runs(&self, pid: i32) -> Result<bool> {
        let workers = self.all.lock().unwrap();
        let pids: Vec<_> = workers.values().filter_map(|w| w.pid).collect();
        crate::process::from_worker(pid, &pids)
    }
    pub(crate) fn authenticated(&self, run: &str, id: &str, secret: &str) -> bool {
        self.with(run, id, |w| {
            w.token == secret && w.pid.is_some() && !w.cancel.is_cancelled()
        })
        .unwrap_or(false)
    }
    pub(crate) fn prepare_caches(&self, run: &str, id: &str) -> Result<()> {
        let dir = self.with(run, id, |w| w.run_dir.clone())?;
        workspace::prepare_caches(&dir)
    }
    pub(crate) fn clear_finished_mailboxes(&self, run: &str) -> bool {
        let mut all = self.all.lock().unwrap();
        if !all
            .values()
            .any(|w| w.run == run && (w.pid.is_some() || matches!(w.status, "working" | "waiting")))
        {
            for worker in all.values_mut().filter(|w| w.run == run) {
                worker.inbox = None;
            }
            return true;
        }
        false
    }
    pub(crate) fn running(&self, run: &str, id: &str) -> bool {
        self.with(run, id, |w| {
            w.status == "working" && w.pid.is_some() && !w.cancel.is_cancelled()
        })
        .unwrap_or(false)
    }

    #[cfg(test)]
    pub(crate) fn test_token(&self, run: &str, id: &str) -> String {
        self.with(run, id, |w| w.token.clone()).unwrap()
    }
    #[cfg(test)]
    pub(crate) fn follows(&self, run: &str, id: &str, pid: i32) -> bool {
        self.with(run, id, |w| w.programs.has(pid)).unwrap()
    }
    #[cfg(test)]
    pub(crate) fn cancel_test(&self, run: &str, id: &str) {
        self.with(run, id, |w| w.cancel.cancel()).unwrap();
    }
    #[cfg(test)]
    fn insert_test(&self, w: Worker) {
        let key = (w.run.clone(), w.id.clone());
        self.all.lock().unwrap().insert(key, w);
    }
    #[cfg(test)]
    pub(crate) fn mailbox_count(&self) -> usize {
        self.all
            .lock()
            .unwrap()
            .values()
            .filter(|w| w.inbox.is_some())
            .count()
    }
    /// Whether as many agents run as may at once in this run, or in all of them. One that is about to
    /// start counts. The caller holds the changes lock.
    pub(crate) fn full(&self, run: &str, limits: &Limits) -> bool {
        self.taken(Some(run)) >= limits.running || self.taken(None) >= limits.running_total
    }
    fn taken(&self, run: Option<&str>) -> usize {
        let all = self.all.lock().unwrap();
        let running: Vec<_> = all
            .values()
            .filter(|w| run.is_none_or(|run| w.run == run))
            .filter(|w| w.status == "working" && (w.pid.is_some() || w.starting))
            .collect();
        let starts = self.starts.lock().unwrap();
        let soon = starts.iter().filter(|start| {
            let runs = |w: &&&Worker| w.run == start.run && w.task_id.as_ref() == Some(&start.task);
            !start.stop.is_cancelled()
                && run.is_none_or(|run| start.run == run)
                && !running.iter().any(|w| runs(&w))
        });
        running.len() + soon.count()
    }
    /// Whether an agent is about to start another turn.
    pub(crate) fn wakes(&self, run: &str, id: &str) -> bool {
        self.with(run, id, |w| w.starting).unwrap_or(false)
    }
    /// Whether an agent is about to start for this task.
    pub(crate) fn starting(&self, run: &str, task: &str) -> bool {
        let starts = self.starts.lock().unwrap();
        starts
            .iter()
            .any(|s| s.run == run && s.task == task && !s.stop.is_cancelled())
    }
    /// Calls off the start of an agent for this task. The caller holds the changes lock.
    pub(crate) fn call_off(&self, run: &str, task: &str) {
        let starts = self.starts.lock().unwrap();
        for start in starts.iter().filter(|s| s.run == run && s.task == task) {
            start.stop.cancel();
        }
    }
    /// Returns once no agent is about to start for any of these tasks.
    pub(crate) async fn settled(&self, run: &str, tasks: &[String]) {
        loop {
            let started = self.started.notified();
            if !tasks.iter().any(|task| self.starting(run, task)) {
                return;
            }
            started.await;
        }
    }
    /// Agents of a run, or of every run, whose process is working.
    pub(crate) fn busy(&self, run: Option<&str>) -> usize {
        let all = self.all.lock().unwrap();
        all.values()
            .filter(|w| run.is_none_or(|run| w.run == run))
            .filter(|w| w.status == "working" && w.pid.is_some())
            .count()
    }
    /// Agents that ended their turn to wait for child tasks.
    pub(crate) fn parked(&self) -> Vec<(String, String)> {
        let all = self.all.lock().unwrap();
        let mut parked: Vec<_> = all
            .values()
            .filter(|w| w.parked && w.pid.is_none() && w.status == "waiting")
            .map(|w| (w.run.clone(), w.id.clone()))
            .collect();
        parked.sort();
        parked
    }
    /// What a running agent's child tasks may inherit.
    pub(crate) fn creator(&self, run: &str, id: &str) -> Result<Creator> {
        self.with(run, id, |w| -> Result<_> {
            ensure!(
                w.status == "working" && w.pid.is_some(),
                "Only a running worker can manage tasks."
            );
            Ok(Creator {
                task: w.task_id.clone(),
                cwd: w.cwd.clone(),
                full: w.full,
            })
        })?
    }
    pub(crate) fn resolved_row(&self, run: &str, id: &str) -> Option<Value> {
        self.with(run, id, |w| w.resolved()).ok()
    }
    /// The agent that queued this one's task, while it can still be reached.
    pub(crate) fn open_creator(&self, run: &str, id: &str) -> Option<String> {
        let creator = self.with(run, id, |w| w.creator.clone()).ok()?;
        self.with(run, &creator, |w| {
            matches!(w.status, "working" | "waiting").then(|| w.id.clone())
        })
        .ok()
        .flatten()
    }
    pub(crate) fn open_questions(&self, run: &str, id: &str) -> Vec<i64> {
        self.with(run, id, |w| w.questions.clone())
            .unwrap_or_default()
    }
    pub(crate) fn with_id(&self, run: &str, id: &str) -> bool {
        self.with(run, id, |_| ()).is_ok()
    }
    pub(crate) fn provider(&self, run: &str, id: &str) -> Option<&'static str> {
        self.with(run, id, |w| w.provider()).ok()
    }
    pub(crate) fn child_of(&self, run: &str, id: &str, creator: &str) -> bool {
        self.with(run, id, |w| w.creator == creator)
            .unwrap_or(false)
    }
    pub(crate) fn task_of(&self, run: &str, id: &str) -> Option<String> {
        self.with(run, id, |w| w.task_id.clone()).ok().flatten()
    }
    pub(crate) fn list(&self) -> Vec<Value> {
        let all = self.all.lock().unwrap();
        let mut rows: Vec<_> = all.values().collect();
        rows.sort_by(|a, b| (&a.run, a.number()).cmp(&(&b.run, b.number())));
        rows.iter().map(|w|json!({"id":w.id,"run":w.run,"role":w.role,"harness":w.harness(),"model":w.model(),"status":w.state(),"pid":w.pid})).collect()
    }
    /// An agent that is not finished, or has something to read, and works in `dir`.
    pub(crate) fn busy_in(&self, dir: &std::path::Path) -> Option<String> {
        let all = self.all.lock().unwrap();
        all.values()
            .filter(|w| {
                matches!(w.status, "working" | "waiting")
                    || w.pid.is_some()
                    || w.committing
                    || !w.held.is_empty()
                    || !w.questions.is_empty()
            })
            .find(|w| std::path::Path::new(&w.cwd).starts_with(dir))
            .map(|w| w.id.clone())
    }
    /// When this Fern last heard of an agent that works in `dir`.
    pub(crate) fn heard_in(&self, dir: &std::path::Path) -> Option<i64> {
        let all = self.all.lock().unwrap();
        all.values()
            .filter(|w| std::path::Path::new(&w.cwd).starts_with(dir))
            .map(|w| w.heard)
            .filter(|&at| at > 0)
            .max()
    }
    pub(crate) fn observe(&self, event: &Value) {
        let _ = self.with(text(&event["run_id"]), text(&event["agent_id"]), |w| {
            w.heard = now_ms();
            if w.user.is_some() {
                w.events.insert(0, event.clone());
                w.events.truncate(128)
            }
        });
    }
    pub(crate) fn prune(&self, expired: &HashSet<String>) {
        self.all.lock().unwrap().retain(|_, w| {
            !expired.contains(&w.run)
                || matches!(w.status, "working" | "waiting")
                || w.pid.is_some()
                || w.committing
        });
    }
    pub(crate) fn retitle(&self, run: &str, id: &str, title: &str) {
        let _ = self.with(run, id, |w| w.title = title.into());
    }
    pub(crate) async fn commit(&self, run: &str, id: &str, message: &str) -> Result<Value> {
        let cwd = self.with(run, id, |w| -> Result<_> {
            ensure!(
                w.status == "working" && w.pid.is_some(),
                "Only a running worker can commit."
            );
            ensure!(!w.committing, "A commit is already in progress.");
            w.committing = true;
            Ok(w.cwd.clone())
        })??;
        let sha = failures::commit(&cwd, message).await;
        self.with(run, id, |w| {
            w.committing = false;
            if let Ok(s) = &sha {
                w.head = Some(s.clone())
            }
        })?;
        Ok(json!({"sha":sha?}))
    }
}

impl Daemon {
    pub(crate) async fn worker_call(
        self: &Arc<Self>,
        run: &str,
        name: &str,
        args: &Value,
    ) -> Result<Value> {
        let id = text(&args["worker"]);
        if name == "worker_status" {
            return self.workers.with(run, id, |w| w.status());
        }
        if name == "worker_send" {
            return self.send_worker(run, args).await;
        }
        let _guard = self.workers.changes.lock().await;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        let w = self.workers.with(run, id, |w| w.clone())?;
        match name {
            "worker_stop" => {
                ensure!(
                    matches!(w.status, "working" | "waiting"),
                    "{id} is already {}.",
                    w.status
                );
                drop(_guard);
                let mut report = json!({"worker":id,"status":"stopped"});
                match &w.task_id {
                    Some(task) if self.task_open(run, task).await? => {
                        let cancelled = self.cancel_task(run, LEAD, task).await?;
                        if let Some(note) = cancelled.get("note") {
                            report["note"] = note.clone();
                        }
                    }
                    _ => self.halt_worker(run, id).await?,
                }
                Ok(report)
            }
            "report_failure" => {
                ensure!(
                    !matches!(w.status, "working" | "waiting") && !w.unsaved,
                    "Wait for the worker to finish before reporting a failure."
                );
                ensure!(
                    args.as_object().is_some_and(|o| o.len() == 4),
                    "Unexpected report_failure field."
                );
                let (kind, blame, explanation) = (
                    text(&args["kind"]),
                    text(&args["blame"]),
                    text(&args["explanation"]).trim(),
                );
                ensure!(
                    matches!(blame, "worker" | "orchestrator"),
                    "Choose worker or orchestrator."
                );
                ensure!(
                    matches!(
                        kind,
                        "wrong_result"
                            | "incomplete"
                            | "broke_something"
                            | "too_slow"
                            | "too_costly"
                    ),
                    "Choose a failure kind."
                );
                ensure!(!explanation.is_empty(), "Explain what went wrong.");
                drop(_guard);
                let report = self.capture(&w, "user", blame, kind, explanation).await?;
                self.report_task(run, &w.id).await?;
                // Hosted reports say "user" here, but only the driver can call this tool.
                self.note(w.activity("orchestrator", "worker.failure_reported", "failed"))
                    .await;
                Ok(report)
            }
            _ => bail!("No tool named {name}."),
        }
    }
    async fn task_open(&self, run: &str, id: &str) -> Result<bool> {
        let tasks = self.store.tasks(Some(run.into())).await?;
        Ok(tasks.iter().any(|t| t.id == id && t.state.open()))
    }

    /// Stops one agent, whether it is working or waiting. Its task is settled by the caller.
    pub(crate) async fn halt_worker(self: &Arc<Self>, run: &str, id: &str) -> Result<()> {
        loop {
            let done = {
                let _guard = self.workers.changes.lock().await;
                let Ok(w) = self.workers.with(run, id, |w| w.clone()) else {
                    return Ok(());
                };
                match w.status {
                    "waiting" => {
                        self.end_waiting(&w, "stopped", "Stopped while waiting.")
                            .await?;
                        return Ok(());
                    }
                    "working" => w.cancel.cancel(),
                    _ => return Ok(()),
                }
                w.done
            };
            // One that was only about to resume goes back to waiting.
            done.cancelled().await;
        }
    }

    /// Takes the slot of a task that starts now. The caller holds the changes lock.
    pub(crate) fn slot(self: &Arc<Self>, task: &Task) -> Slot {
        let start = Arc::new(Start {
            run: task.run.clone(),
            task: task.id.clone(),
            stop: self.stop.child_token(),
            named: CancellationToken::new(),
        });
        self.workers.starts.lock().unwrap().push(start.clone());
        Slot(self.clone(), start)
    }

    /// Takes the slot of an agent that starts its next turn. The caller holds the changes lock.
    fn waking(self: &Arc<Self>, run: &str, id: &str) -> Result<Waking> {
        let (stop, done) = (self.stop.child_token(), CancellationToken::new());
        let was = self.workers.with(run, id, |w| {
            w.starting = true;
            (w.cancel, w.done) = (stop.clone(), done.clone());
            std::mem::replace(&mut w.status, "working")
        })?;
        Ok(Waking {
            app: self.clone(),
            run: run.into(),
            id: id.into(),
            was,
            stop,
            done,
        })
    }

    /// Starts one agent for a ready task. Routing happens here, so live quotas apply.
    pub(crate) async fn claim(self: &Arc<Self>, task: &Task, slot: &Slot) -> Result<Claim> {
        let run = task.run.as_str();
        let creator = self
            .workers
            .with(run, &task.created_by, |w| w.cwd.clone())
            .ok();
        let Some(cwd) = task.cwd.clone().or(creator) else {
            return Ok(Claim::Failed(
                "The directory of the agent that queued this task is gone.".into(),
                None,
            ));
        };
        if !std::path::Path::new(&cwd).exists() {
            slot.pass();
            // The checks below name what is wrong with a directory that cannot come back.
            let _ = self.restore_folder(&cwd, &slot.1.stop).await;
        }
        // Checked again at the spawn. Asked here first, so a moved directory is not mistaken for
        // a full disk.
        if !task.full
            && task.created_by != LEAD
            && let Err(error) = workspace::pin(&cwd)
        {
            return Ok(Claim::Failed(error.to_string(), None));
        }
        let own = workspace::apart(task)?;
        if let Err(error) = disk::guard(&cwd).await {
            return Ok(match disk::waits(&error) {
                Some(why) => Claim::Refused(why),
                None => Claim::Failed(error.to_string(), None),
            });
        }
        let Ok(available) = self.usage.recent().await else {
            return Ok(Claim::Refused(reason::USAGE));
        };
        let previous = task
            .extra
            .previous
            .as_ref()
            .and_then(|id| self.workers.with(run, id, |w| w.clone()).ok());
        let rewritten = previous
            .as_ref()
            .is_some_and(|p| p.prompt.trim() != task.brief.trim());
        let route = match &task.extra.route {
            // A launch that produced nothing keeps its route.
            Some(route) if task.extra.same_route => route.clone(),
            _ => {
                let Some(model) = task.model.as_deref() else {
                    return Ok(Claim::Blocked(reason::NO_MODEL.into()));
                };
                let Ok(facts) = self.facts().await else {
                    return Ok(Claim::Refused(reason::USAGE));
                };
                let mut route = match facts.check(model, task.effort.as_deref()) {
                    Ok(route) => route,
                    Err(why) => return Ok(Claim::Blocked(why)),
                };
                route["reason"] = match task.extra.chosen_by.as_deref() {
                    Some(LEAD) => "Chosen by the Orchestrator".into(),
                    Some(parent) => format!("Chosen by {parent}").into(),
                    None => Value::Null,
                };
                route
            }
        };
        if let Some(p) = &previous
            && p.failure_record == FailureRecord::None
            && !task.extra.same_route
        {
            let brief = rewritten
                && route["harness"] == p.route["harness"]
                && route["model"] == p.route["model"];
            if brief {
                self.capture_auto(
                    p,
                    "retry",
                    "orchestrator",
                    "incomplete",
                    "retried with rewritten brief",
                )
                .await
            } else {
                self.capture_auto(p, "retry", "worker", "wrong_result", "retried task")
                    .await
            }
        }
        let picked = route.clone();
        match self
            .launch_task(task, slot, cwd, own, route, available, previous)
            .await
        {
            Ok(true) => Ok(Claim::Started),
            Ok(false) => Ok(Claim::Gone),
            Err(_) if slot.stopped() => Ok(Claim::Gone),
            Err(e) if crate::store::unavailable(&e) => Err(e),
            Err(e) => Ok(match disk::waits(&e) {
                Some(why) => Claim::Refused(why),
                None => Claim::Failed(e.to_string(), Some(picked)),
            }),
        }
    }

    /// `false` when the task stopped being claimable while its agent was prepared.
    #[allow(clippy::too_many_arguments)]
    async fn launch_task(
        self: &Arc<Self>,
        task: &Task,
        slot: &Slot,
        cwd: String,
        own: bool,
        route: Value,
        available: Value,
        previous: Option<Worker>,
    ) -> Result<bool> {
        let run = task.run.as_str();
        let role = match &task.role {
            Some(role) => role.as_str(),
            None => role_name(&task.kind)?,
        };
        let roles: Value = serde_json::from_str(include_str!("../../defaults/roles.default.json"))?;
        let spec = roles["roles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == role)
            .context("Unknown role. Call roles_list to see them.")?;
        let run_dir = workspace::run_dir(run)?;
        disk::guard(run_dir.to_str().context("Invalid run directory")?).await?;
        let id = self.next_worker_id(run, &cwd, &run_dir).await?;
        slot.pass();
        let place = workspace::Place::plan(&cwd, &run_dir, &id, own).await?;
        let mut request = format!("{}\n\n{}", text(&spec["preamble"]), task.brief);
        // Not part of `prompt`, which a failure report holds.
        let rubric = task.extra.rubric.as_ref();
        if let Some(earlier) = rubric.and_then(|r| r.earlier(task.extra.fresh)) {
            request.push_str(&format!("\n\n{earlier}"));
        }
        if let Some(note) = &place.note {
            request.push_str(&format!("\n\n{note}"));
        }
        let w = Worker {
            id,
            note: place.note.clone().map(|note| (place.shared(), note)),
            run: run.into(),
            title: task.title.clone(),
            task: task.kind.clone(),
            task_id: Some(task.id.clone()),
            creator: task.created_by.clone(),
            role: role.into(),
            prompt: task.brief.clone(),
            full: task.full,
            run_dir,
            branch: place.branch.clone(),
            // A worker's restricted child without a worktree keeps the directory that was checked
            // when it was queued.
            cwd: match !task.full && task.created_by != LEAD && !own {
                true => cwd.clone(),
                false => place.path.clone(),
            },
            attempt: previous.as_ref().and_then(|p| p.attempt.clone()),
            briefed: true,
            owner: random(),
            route,
            available,
            base: place.base.clone(),
            status: "working",
            ..Default::default()
        };
        let kind = match &previous {
            Some(_) => "worker.retried",
            None => "worker.started",
        };
        let prepared = w.prepare(&request).await?;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        place.create(&cwd, &slot.1.stop).await?;
        let folder = self.project_folder(task, &cwd).await;
        match self.start_prepared(w, slot, prepared, kind, folder).await {
            Ok(true) => Ok(true),
            Ok(false) => {
                place
                    .rollback(&cwd, anyhow::anyhow!("The task changed."))
                    .await;
                Ok(false)
            }
            Err(e) => Err(place.rollback(&cwd, e).await),
        }
    }

    /// The folder whose project a task belongs to: where the task above it starts that the Orchestrator
    /// queued, because an agent can queue its own from a copy.
    async fn project_folder(&self, task: &Task, cwd: &str) -> Result<Folder> {
        let tasks = self.store.tasks(Some(task.run.clone())).await?;
        let mut root = task;
        while let Some(id) = &root.parent
            && let Some(above) = tasks.iter().find(|t| t.id == *id)
        {
            root = above;
        }
        Folder::of(root.cwd.as_deref().unwrap_or(cwd)).await
    }

    /// The next number of this run, past any directory or branch an earlier one left behind.
    async fn next_worker_id(
        &self,
        run: &str,
        cwd: &str,
        run_dir: &std::path::Path,
    ) -> Result<String> {
        loop {
            let id = format!("w{}", self.store.next_agent(run.into()).await?);
            let branch = format!("refs/heads/fern/{run}/{id}");
            if !run_dir.join(&id).try_exists()?
                && failures::git(cwd, &["rev-parse", "--verify", "--quiet", &branch])
                    .await
                    .is_err()
            {
                return Ok(id);
            }
        }
    }

    async fn start_prepared(
        self: &Arc<Self>,
        mut w: Worker,
        slot: &Slot,
        prepared: harness::Prepared,
        kind: &str,
        folder: Result<Folder>,
    ) -> Result<bool> {
        w.repo = failures::inspect_git(&w.cwd).await.1;
        w.user = self.sync.sharing_user().await;
        if w.user.is_some() && w.base.is_none() {
            w.before = failures::snapshot_files(&w.cwd).await?;
        }
        w.workspace = local::workspace_id(std::path::Path::new(&w.cwd)).ok();
        w.start = now_ms();
        let _guard = self.workers.changes.lock().await;
        if slot.stopped() {
            return Ok(false);
        }
        let tasks = self.store.tasks(Some(w.run.clone())).await?;
        // The user or the Orchestrator can have changed this task, or one it depends on, meanwhile.
        let ready = |t: &&Task| t.state == State::Queued && waits_on(&tasks, t).is_none();
        let own = tasks.iter().find(|t| Some(&t.id) == w.task_id.as_ref());
        let Some(mut task) = own.filter(ready).cloned() else {
            return Ok(false);
        };
        task.state = State::InProgress;
        task.claimed_by = Some(w.id.clone());
        task.attempt += 1;
        task.claimed_ms = Some(now_ms());
        task.reason = None;
        task.extra.route = Some(w.route.clone());
        task.extra.same_route = false;
        task.extra.output = false;
        // Only a worktree of its own has a branch somebody still has to merge.
        let own = std::path::Path::new(&w.cwd) == w.run_dir.join(&w.id);
        task.extra.branch = w.branch.clone().filter(|_| own);
        let launch = self.launch_prepared(&w, prepared).await?;
        self.store.count_start(w.run.clone()).await?;
        let (role, base) = (w.role.clone(), w.base.clone());
        self.activate(w, launch, kind, &[], vec![task.clone()])
            .await?;
        let recorded = async {
            match keeps_results()? {
                true => self.store.start_attempt(task, role, base, folder?).await,
                false => Ok(()),
            }
        };
        if let Err(error) = recorded.await {
            eprintln!("fern: could not record that a task started: {error}");
        }
        Ok(true)
    }

    async fn capture_auto(&self, w: &Worker, by: &str, blame: &str, kind: &str, why: &str) {
        if let Err(error) = self.capture(w, by, blame, kind, why).await {
            eprintln!("fern: could not save a worker failure for sharing: {error}")
        }
    }
    async fn capture(
        &self,
        w: &Worker,
        by: &str,
        blame: &str,
        kind: &str,
        why: &str,
    ) -> Result<Value> {
        let id = failures::failure_uuid(&w.run, &w.id);
        let at = now_ms();
        let mut failure = w.failure(at);
        let mut tasks = self.store.tasks(Some(w.run.clone())).await?;
        tasks.retain(|t| Some(&t.id) == w.task_id.as_ref());
        let rubric = tasks.first().and_then(|t| t.extra.rubric.as_ref());
        let back = rubric.and_then(|r| r.returns.last()?.failed.first());
        // One public word, because every run reads it in `routing_guide`. Of a criterion that is its
        // area. The report below never holds it.
        failure["cause"] = match failure_code(why) {
            code if by == "worker_failed" && code != "unknown" => code,
            _ if by == "retry" => back.map_or(kind, |failed| failed.area.as_str()),
            _ => kind,
        }
        .into();
        let mut source = w.route.clone();
        if blame == "orchestrator" {
            source = self.driver(&w.run).await;
            failure["blame"] = blame.into();
            failure["model"] =
                failures::catalog_model_id(text(&source["harness"]), text(&source["model"])).into();
        }
        let reset = if by == "worker_failed" && kind == "too_costly" {
            router::quota_reset(text(&failure["model"]), &w.available, why, at)
        } else {
            None
        };
        if let Some(t) = reset {
            failure["quotaUntil"] = t.into()
        }
        self.sync.note_failure(failure.clone(), &id).await;
        self.workers.with(&w.run, &w.id, |worker| {
            if worker.attempt == w.attempt && worker.failure_record != FailureRecord::Reported {
                worker.failure_record = if by == "user" {
                    FailureRecord::Reported
                } else {
                    FailureRecord::Automatic
                };
            }
        })?;
        let mut shared = false;
        if let Some(user) = &w.user
            && self.sync.sharing_user().await.as_ref() == Some(user)
        {
            let trace = failures::build_doing(w.start, &w.events);
            let version = if blame == "worker" {
                &trace["harness_version"]
            } else {
                &source["harness_version"]
            };
            let mut input = w.report(rubric.is_some());
            for (key, value) in [
                ("id", json!(id)),
                ("at", json!(at)),
                ("detected_by", json!(by)),
                ("kind", json!(kind)),
                ("blame", json!(blame)),
                ("explanation", json!(why)),
                (
                    "source",
                    json!({"harness":source["harness"],"harness_version":version,"model":failure["model"],"effort":source["effort"]}),
                ),
                ("doing", trace["doing"].clone()),
            ] {
                input[key] = value;
            }
            let mut record = failures::build_failure(&input).await?;
            if let Some(d) = reset.and_then(chrono::DateTime::from_timestamp_millis) {
                record["quota_reset_at"] = d
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                    .into()
            }
            shared = self.sync.queue_failure(record, user).await?;
        }
        Ok(json!({"id":id,"recorded":true,"shared":shared}))
    }

    /// Worker activity stays on this machine. Losing a line never stops a worker.
    async fn note(&self, lines: impl IntoIterator<Item = Value>) {
        for line in lines {
            #[cfg(test)]
            let sent = line.clone();
            if let Err(error) = self.store.ledger(line).await {
                eprintln!("fern: could not save worker activity on this machine: {error}");
                continue;
            }
            #[cfg(test)]
            lifecycle::SAVED.lock().unwrap().push(sent);
        }
    }

    async fn launch_prepared(
        self: &Arc<Self>,
        w: &Worker,
        mut prepared: harness::Prepared,
    ) -> Result<Launch> {
        // Routing, failure capture and earlier broadcasts can take time after
        // preflight. Recheck this particular volume at every spawn boundary.
        disk::guard(&w.cwd).await?;
        workspace::prepare_caches(&w.run_dir)?;
        workspace::environment(&mut prepared.cmd, &w.run_dir);
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        let input = prepared.input.take().context("Missing worker input")?;
        let token = random();
        if std::path::Path::new(&w.cwd) == w.run_dir.join(&w.id) {
            self.watch_files(&w.run, &w.id, std::path::Path::new(&w.cwd))?;
        }
        if w.full {
            prepared.cmd.current_dir(&w.cwd);
        } else {
            // A restricted agent's directory is its sandbox. Start in the handle that was
            // checked, so no link swapped in from here on can move it.
            use std::os::fd::AsRawFd;
            let dir = workspace::pin(&w.cwd)?;
            prepared.cmd.env_remove("PWD");
            // SAFETY: fchdir is async-signal-safe and the handle lives as long as the closure.
            unsafe {
                prepared
                    .cmd
                    .pre_exec(move || match libc::fchdir(dir.as_raw_fd()) {
                        0 => Ok(()),
                        _ => Err(std::io::Error::last_os_error()),
                    })
            };
        }
        let child = prepared
            .cmd
            .process_group(0)
            .env("FERN_WORKER_TOKEN", &token)
            .env(OWNER, &w.owner)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        Ok(Launch {
            child,
            input,
            token,
            workspace: prepared.workspace,
        })
    }

    /// Registers a client that has read nothing yet and saves it with the tasks it changes. If that
    /// fails the client ends and nothing has happened.
    async fn activate(
        self: &Arc<Self>,
        mut w: Worker,
        launch: Launch,
        kind: &str,
        batch: &[Delivery],
        tasks: Vec<Task>,
    ) -> Result<()> {
        let Launch {
            mut child,
            input,
            token,
            workspace,
        } = launch;
        w.token = token;
        let pid = child.id().context("Worker process has no pid")? as i32;
        w.pid = Some(pid);
        w.programs.join(Descendants::led_by(pid), 0);
        let (inbox, input) = Mailbox::open(w.harness(), input, batch);
        w.inbox = Some(inbox);
        w.output = Output {
            session: w.output.session.take(),
            ..Output::default()
        };
        w.status = "working";
        w.starting = false;
        w.asking = false;
        w.failure_record = FailureRecord::None;
        w.parked = false;
        w.blocked = false;
        w.done = CancellationToken::new();
        w.cancel = CancellationToken::new();
        let agent = w.agent();
        let opened = w.open(kind);
        let resume = w.resume_info();
        let (run, id, harness, cancel, done) = (
            w.run.clone(),
            w.id.clone(),
            w.harness().to_owned(),
            w.cancel.clone(),
            w.done.clone(),
        );
        let key = (run.clone(), id.clone());
        let previous = self.workers.all.lock().unwrap().insert(key.clone(), w);
        if let Err(e) = self
            .record_with(tasks, |i| {
                let mut rows = i.worker_start(agent, source(&harness), now_ms());
                let start = rows
                    .iter_mut()
                    .find(|row| row["event"]["kind"] == "agent_start");
                start.context("Missing worker start")?["resume"] = resume;
                Ok(rows)
            })
            .await
        {
            Descendants::of(pid).signal(libc::SIGKILL);
            signal_group(pid, libc::SIGKILL);
            let _ = child.wait().await;
            let mut all = self.workers.all.lock().unwrap();
            all.remove(&key);
            if let Some(old) = previous {
                all.insert(key, old);
            }
            return Err(e);
        }
        self.note(opened).await;
        self.watch(Process {
            run,
            id,
            harness,
            cancel,
            done,
            child,
            input,
            workspace,
        });
        Ok(())
    }

    fn watch(self: &Arc<Self>, process: Process) {
        let app = self.clone();
        tokio::spawn(async move {
            let Process {
                run,
                id,
                harness,
                cancel,
                done,
                mut child,
                input,
                workspace: _workspace,
            } = process;
            let _done = done.drop_guard();
            let closed = CancellationToken::new();
            let mut writer = tokio::task::JoinSet::new();
            let stdin = child.stdin.take().unwrap();
            writer.spawn(input.write(stdin, closed.clone()));
            let pid = child.id().unwrap_or_default() as i32;
            let monitor = app.monitor(&run, &id, &harness, child, closed.clone(), cancel.clone());
            let mut outcome = AssertUnwindSafe(monitor)
                .catch_unwind()
                .await
                .unwrap_or_else(|_| {
                    Descendants::of(pid).signal(libc::SIGKILL);
                    signal_group(pid, libc::SIGKILL);
                    bail!("Fern stopped following this agent because of an internal error.")
                });
            closed.cancel();
            if let Some(result) = writer.join_next().await
                && outcome.is_ok()
            {
                outcome = match result.map_err(anyhow::Error::from) {
                    // It finished first. Mail it did not read goes into a resume.
                    Ok(Err(error)) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
                    result => result.and_then(|r| Ok(r?)),
                };
            }
            let mut guard = app.workers.changes.lock().await;
            let status = if cancel.is_cancelled() || app.stop.is_cancelled() {
                "stopped"
            } else if outcome.is_err() {
                "failed"
            } else {
                "idle"
            };
            // Keep a worker_stop distinct from shutting down the entire daemon.
            let (actor, kind, result) = match status {
                "stopped" if cancel.is_cancelled() => {
                    ("orchestrator", "worker.cancelled", "cancelled")
                }
                "stopped" => ("user", "worker.cancelled", "cancelled"),
                "failed" => ("worker", "worker.failed", "failed"),
                _ => ("worker", "worker.completed", "succeeded"),
            };
            let error = match status {
                "stopped" => Some("cancelled"),
                _ => outcome.as_ref().err().map(|e| failure_code(&e.to_string())),
            };
            let Ok((closed, mut snapshot, pending)) = app.workers.with(&run, &id, |w| {
                w.pid = None;
                if let Err(e) = outcome {
                    w.output.error = Some(e.to_string())
                }
                let pending = w.inbox.take().unwrap().finish();
                if let Some(reply) = &w.output.reply {
                    w.history.push(reply.clone());
                }
                if status != "idle" {
                    w.failure_record = FailureRecord::Automatic;
                }
                (w.activity(actor, kind, result), w.clone(), pending)
            }) else {
                return;
            };
            // A turn that leaves a question open leaves the task open. The answer
            // starts the next process, even if it arrives after this one exits.
            let waiting = !snapshot.questions.is_empty()
                && pending.is_empty()
                && snapshot.output.session.is_some();
            let suspend = app.stop.is_cancelled()
                && !cancel.is_cancelled()
                && (snapshot.output.session.is_some()
                    || !pending.is_empty()
                    || snapshot.task_id.is_some());
            // The next daemon ends this agent. A message can only start another attempt.
            if suspend {
                app.note(closed.clone()).await;
            }
            if (status == "idle" && waiting) || suspend {
                let _ = app.workers.with(&run, &id, |w| {
                    w.status = "waiting";
                    // Its task can still be cancelled before the daemon is gone, and then the result names this mail.
                    w.held.extend(pending);
                });
                let reply = snapshot.output.reply.as_deref().unwrap_or_default();
                let told = !reply.is_empty() && snapshot.parent() == LEAD;
                let (_guard, saved) = app
                    .save_end(guard, &snapshot, "waiting", || async {
                        if told {
                            app.record(|_| Ok(vec![message(&run, &id, "lead", "note", reply)]))
                                .await?;
                        }
                        Ok(())
                    })
                    .await;
                if let Err(error) = saved {
                    eprintln!("fern: could not save worker reply: {error}");
                }
                // It can have been stopped while nothing could be saved.
                let waits = app.workers.with(&run, &id, |w| w.status == "waiting");
                if !suspend && waits.unwrap_or(false) {
                    app.rest(&run, &id, &snapshot.questions).await;
                }
                return;
            }
            app.note(closed).await;
            let resuming = status == "idle" && !pending.is_empty();
            let mut stopped = false;
            let mut pending = pending;
            let mut final_status = status;
            let mut reply = snapshot.output.reply.clone().unwrap_or_default();
            let mut reason = snapshot.output.error.clone();
            if resuming {
                // Publish the finished turn before replacing its process.
                let answers = !reply.is_empty() && !snapshot.asks(&pending);
                let note = snapshot.turn_note(&reply, answers);
                let _ = app.workers.with(&run, &id, |w| w.held = pending.clone());
                let sent;
                (guard, sent) = app
                    .save_end(guard, &snapshot, "waiting", || async {
                        app.record(|i| {
                            let mut rows =
                                i.worker_end(&run, &id, source(&harness), error, now_ms());
                            if !reply.is_empty() {
                                rows.push(note.clone());
                            }
                            Ok(rows)
                        })
                        .await
                    })
                    .await;
                let state = app.workers.with(&run, &id, |w| w.status);
                if !matches!(state, Ok("working" | "waiting")) {
                    // It was stopped while nothing could be saved, and its mail is reported.
                    return;
                }
                let resumed = match sent {
                    Ok(_) => {
                        snapshot.stored(&note);
                        let _ = app.workers.with(&run, &id, |w| w.stored(&note));
                        reply.clear();
                        match app.waking(&run, &id) {
                            Ok(waking) => {
                                drop(guard);
                                let resumed = app.next_turn(&waking, None, None).await;
                                guard = app.workers.changes.lock().await;
                                stopped = waking.stop.is_cancelled();
                                resumed
                            }
                            Err(gone) => Err(gone),
                        }
                    }
                    Err(err) => Err(err.context("Could not save the completed turn")),
                };
                match resumed {
                    Ok(()) => return,
                    Err(err) => {
                        final_status = if stopped { "stopped" } else { "failed" };
                        reason = Some(err.to_string());
                        // More can have come meanwhile.
                        let held = app.workers.with(&run, &id, |w| std::mem::take(&mut w.held));
                        pending = held.unwrap_or(pending);
                    }
                }
            }
            if reply.is_empty() && final_status == "failed" {
                reply = reason.clone().unwrap_or_default();
            }
            let undelivered = !pending.is_empty();
            if undelivered {
                let why = reason.as_deref().unwrap_or("worker stopped");
                if !reply.is_empty() {
                    reply.push('\n');
                }
                reply.push_str(&format!("Undelivered messages ({why})"));
                for item in pending {
                    reply.push_str(&format!("\n{}", item.text));
                }
            }
            // The next daemon decides about a task that is still in progress when this one stops.
            let stopping = app.stop.is_cancelled() && !cancel.is_cancelled();
            let session = snapshot.output.session.is_some();
            let said = match snapshot.output.reply.as_deref() {
                None if session => reason.as_deref(),
                said => said,
            };
            let said = said.unwrap_or_default();
            let ending = std::sync::OnceLock::new();
            let saved;
            (guard, saved) = app
                .save_end(guard, &snapshot, final_status, || async {
                    let settled = match stopping {
                        true => Ok(Default::default()),
                        false => app.settle(&run, &id, final_status, said, session).await,
                    };
                    let mut settled = match settled {
                        Err(error) if unavailable(&error) => return Err(error),
                        settled => settled.unwrap_or_else(|error| {
                            eprintln!("fern: could not read the task of {id}: {error}");
                            Default::default()
                        }),
                    };
                    if let Some(open) = settled.park {
                        // Its task goes on, but whoever wrote to it meanwhile gets the reply now.
                        let told = !snapshot.unanswered.is_empty() && !reply.is_empty();
                        if told && snapshot.parent() == LEAD {
                            let mut note = message(&run, &id, LEAD, "note", &reply);
                            note["msg"]["replies_to"] = json!(snapshot.unanswered);
                            match app.record(|_| Ok(vec![note.clone()])).await {
                                Ok(_) => _ = app.workers.with(&run, &id, |w| w.stored(&note)),
                                Err(error) if unavailable(&error) => return Err(error),
                                Err(error) => {
                                    eprintln!("fern: could not save worker reply: {error}")
                                }
                            }
                        }
                        return Ok(Saved::Parked(open));
                    }
                    let task = snapshot.task_id.as_deref();
                    let reply = settled.explain(task, reason.as_deref(), reply.clone());
                    let row = if settled.requeued {
                        undelivered.then(|| lost_mail(&snapshot, &reply))
                    } else {
                        Some(app.result_row(&snapshot, final_status, &reply, false))
                    };
                    let programs = app.workers.with(&run, &id, |w| {
                        w.status = final_status;
                        w.questions.clear();
                        w.output.error = reason.clone();
                        w.leftover()
                    });
                    ending.get_or_init(|| tokio::spawn(programs.unwrap_or_default().end()));
                    let notes = std::mem::take(&mut settled.notes);
                    let seq = app
                        .record_with(std::mem::take(&mut settled.rows), |i| {
                            let mut rows = notes;
                            if !resuming {
                                let source = source(&harness);
                                rows.extend(i.worker_end(&run, &id, source, error, now_ms()));
                            }
                            rows.extend(row.clone());
                            Ok(rows)
                        })
                        .await?;
                    Ok(Saved::Ended(seq.zip(row), settled.orphans))
                })
                .await;
            let mut orphans = Vec::new();
            match saved {
                Ok(Saved::Parked(open)) => return app.park(&run, &id, open).await,
                Ok(Saved::Ended(sent, left)) => {
                    orphans = left;
                    if let Some((seq, row)) = sent {
                        app.hand_to_creator(&snapshot, row, seq).await;
                    }
                }
                Err(error) => eprintln!("fern: could not save worker completion: {error}"),
            }
            app.cleanup_disconnected_run(&run);
            drop(guard);
            app.halt_orphans(&run, orphans);
            app.kick();
            if let Some(ending) = ending.into_inner() {
                let _ = ending.await;
            }
            // Whoever stopped an agent says nothing about its model.
            if status == "failed" {
                let why = snapshot.output.error.as_deref().unwrap_or_default();
                let kind = match failure_code(why) {
                    "rate_limited" => "too_costly",
                    "timeout" => "too_slow",
                    _ => "incomplete",
                };
                app.capture_auto(&snapshot, "worker_failed", "worker", kind, why)
                    .await;
            }
        });
    }

    /// Repeats what saves the end of a turn until the ledger takes it. Each try has the changes lock
    /// for itself. In between the agent has the status `rest`, and whoever waits for its end goes on.
    async fn save_end<'a, T, F: Future<Output = Result<T>>>(
        &'a self,
        guard: MutexGuard<'a, ()>,
        w: &Worker,
        rest: &'static str,
        mut write: impl FnMut() -> F,
    ) -> (MutexGuard<'a, ()>, Result<T>) {
        let _ = self.workers.with(&w.run, &w.id, |w| w.unsaved = true);
        let mut first = Some(guard);
        let saved = self.persist(|| {
            let (first, write) = (first.take(), write());
            async move {
                let guard = match first {
                    Some(guard) => guard,
                    None => self.workers.changes.lock().await,
                };
                let saved = async {
                    self.save_read(w).await?;
                    write.await
                };
                match saved.await {
                    Err(error) if unavailable(&error) => {
                        let _ = self.workers.with(&w.run, &w.id, |w| w.status = rest);
                        w.done.cancel();
                        Err(error)
                    }
                    saved => Ok((guard, saved)),
                }
            }
        });
        let (guard, saved) = match saved.await {
            Ok(saved) => saved,
            Err(error) => (self.workers.changes.lock().await, Err(error)),
        };
        let _ = self.workers.with(&w.run, &w.id, |w| w.unsaved = false);
        (guard, saved)
    }

    /// A stop can cut the monitor off before it saved what the agent had read.
    async fn save_read(&self, w: &Worker) -> Result<()> {
        let Some(seq) = w.delivered_seq else {
            return Ok(());
        };
        let (session, read) = (w.output.session.clone(), Some((seq, w.unanswered.clone())));
        let (run, id) = (w.run.clone(), w.id.clone());
        match self
            .store
            .worker_receipt(run, id, session, read, now_ms())
            .await
        {
            Err(error) if !unavailable(&error) => {
                eprintln!("fern: could not save what {} has read: {error}", w.id);
                Ok(())
            }
            saved => saved.map(drop),
        }
    }

    /// The `done` message of an agent, addressed to whoever queued its task. Once that agent has
    /// ended or `alone` says so, the Orchestrator hears what came of a later message.
    fn result_row(&self, w: &Worker, status: &str, reply: &str, alone: bool) -> Value {
        let later = !w.briefed && self.workers.open_creator(&w.run, &w.id).is_none();
        let to = if alone || later { LEAD } else { w.parent() };
        let mut row = message(&w.run, &w.id, to, "done", reply);
        row["msg"]["status"] = status.into();
        let _ = self.workers.with(&w.run, &w.id, |w| w.claim(&mut row));
        if to != LEAD {
            row["msg"]["parent"] = true.into();
            if let Ok(info) = self.workers.with(&w.run, to, |w| w.resume_info())
                && self.workers.running(&w.run, to)
            {
                row["resume"] = json!([info]);
            }
        }
        row
    }

    /// Follows a stored result. A creator that is still working reads it now. One that waits gets
    /// it when resumed.
    async fn hand_to_creator(&self, w: &Worker, row: Value, seq: i64) {
        let _ = self.workers.with(&w.run, &w.id, |w| w.stored(&row));
        if row["resume"].is_null() {
            return;
        }
        let mut msg = row["msg"].clone();
        msg["seq"] = seq.into();
        let item = Delivery::from_message(&msg);
        let sent = self.workers.with(&w.run, w.parent(), |creator| {
            creator
                .inbox
                .as_mut()
                .context("Worker inbox closed.")?
                .send(item)
        });
        if matches!(sent, Ok(Ok(_)))
            && let Some(task) = &w.task_id
            && self.mark_reported(&w.run, task).await.is_err()
        {
            eprintln!("fern: could not save the task result");
        }
    }

    /// Leaves an agent waiting for its child tasks, without a process or a slot.
    pub(crate) async fn park(&self, run: &str, id: &str, open: usize) {
        let _ = self.workers.with(run, id, |w| {
            w.status = "waiting";
            w.parked = true;
        });
        let tasks = if open == 1 { "task" } else { "tasks" };
        self.show_waiting(run, id, &format!("Waiting on {open} child {tasks}"))
            .await;
        self.kick();
    }

    /// Leaves an agent waiting for answers, without a process or a slot.
    async fn rest(&self, run: &str, id: &str, questions: &[i64]) {
        let answers = match questions {
            [one] => format!("an answer to #{one}"),
            many => format!("answers to {}", mailbox::numbers(many)),
        };
        self.show_waiting(run, id, &format!("Waiting for {answers}"))
            .await;
        self.kick();
    }

    pub(crate) fn halt_orphans(self: &Arc<Self>, run: &str, agents: Vec<String>) {
        if agents.is_empty() {
            return;
        }
        let (app, run) = (self.clone(), run.to_owned());
        tokio::spawn(async move {
            for agent in agents {
                if app.halt_worker(&run, &agent).await.is_err() {
                    eprintln!("fern: could not stop {agent}");
                }
            }
        });
    }

    /// Finished worktrees are removed while their agents can still be written to. A message brings
    /// the folder back, but not under a process that lost it.
    async fn bring_folder(&self, run: &str, id: &str, stop: &CancellationToken) -> Result<()> {
        let gone = match self.has_folder(run, id) {
            Err(gone) => gone,
            found => return found,
        };
        let (cwd, runs) = self
            .workers
            .with(run, id, |w| (w.cwd.clone(), w.pid.is_some()))?;
        ensure!(!runs, gone);
        self.restore_folder(&cwd, stop)
            .await
            .map_err(|e| anyhow::anyhow!("{gone} ({e:#})"))?;
        self.has_folder(run, id)
    }

    /// The caller is an agent that starts or a task that is open, so nobody cleans the folder up.
    async fn restore_folder(&self, cwd: &str, stop: &CancellationToken) -> Result<()> {
        let dir = workspace::worktree(cwd.as_ref())?;
        let one = {
            let mut folders = self.workers.folders.lock().unwrap();
            folders.entry(dir.into()).or_default().clone()
        };
        let one = stop.run_until_cancelled(one.lock()).await;
        let _one = one.context("Stopped.")?;
        workspace::restore(cwd.as_ref(), stop).await?;
        // It is a new directory to the ledger, for everyone who worked in it.
        for w in self.workers.all.lock().unwrap().values_mut() {
            let cwd = std::path::Path::new(&w.cwd);
            if cwd.starts_with(dir) {
                w.workspace = local::workspace_id(cwd).ok();
            }
        }
        Ok(())
    }

    fn has_folder(&self, run: &str, id: &str) -> Result<()> {
        let gone = self.workers.with(run, id, |w| {
            let cwd = std::path::Path::new(&w.cwd);
            let own = w.branch.is_some() && cwd == w.run_dir.join(id);
            !cwd.is_dir() || own && !cwd.join(".git").exists()
        })?;
        ensure!(
            !gone,
            "The folder of {id} is gone, so it cannot work there. Queue a new task instead."
        );
        Ok(())
    }

    /// Why an agent can never be resumed, as opposed to not just now.
    fn never_resumes(&self, w: &Worker) -> Result<()> {
        ensure!(
            w.output.session.is_some(),
            "No session was established before the daemon exited."
        );
        let cwd = std::path::absolute(&w.cwd)?;
        ensure!(cwd.is_dir(), "The workspace was removed.");
        if !w.full {
            workspace::pin(&w.cwd)?;
        }
        ensure!(
            Some(local::workspace_id(&cwd)?) == w.workspace,
            "The worker workspace changed."
        );
        ensure!(
            harness::installed(w.harness()),
            "{} is no longer installed.",
            w.harness()
        );
        Ok(())
    }

    /// Takes the slot of a parked agent that has something to hear. One that can never start again fails
    /// here. The caller holds the changes lock.
    pub(crate) async fn wake_parent(
        self: &Arc<Self>,
        run: &str,
        id: &str,
    ) -> Result<Option<Waking>> {
        let w = self.workers.with(run, id, |w| w.clone())?;
        if !w.parked || w.pid.is_some() || w.status != "waiting" {
            return Ok(None);
        }
        if let Err(why) = self.never_resumes(&w) {
            self.end_waiting(&w, "failed", &format!("Could not resume. {why}"))
                .await?;
            return Ok(None);
        }
        self.waking(run, id).map(Some)
    }

    /// Starts a parked agent again, with the results of its child tasks. One that cannot start just
    /// now stays parked and the Orchestrator hears once.
    pub(crate) async fn resume_parent(
        self: Arc<Self>,
        waking: Waking,
        news: News,
    ) -> Result<tasks::Start> {
        let Err(e) = self.next_turn(&waking, Some(news), None).await else {
            return Ok(tasks::Start::Settled);
        };
        if self.stop.is_cancelled() {
            return Err(e);
        }
        if waking.stop.is_cancelled() {
            return Ok(tasks::Start::Settled);
        }
        let (run, id) = (&waking.run, &waking.id);
        if !self.workers.with(run, id, |w| w.blocked)? {
            let why = format!("{id} cannot resume yet. {e} Fern keeps trying.");
            let note = message(run, "fern", LEAD, "note", &why);
            self.record(|_| Ok(vec![note])).await?;
            self.workers.with(run, id, |w| w.blocked = true)?;
            self.show_waiting(run, id, &why).await;
        }
        Ok(tasks::Start::Later)
    }

    /// Starts the next turn of an agent, with the `news` of its children and the mail it holds, which
    /// can be the answer that `closes` a question. What can take long comes first, without a lock.
    async fn next_turn(
        self: &Arc<Self>,
        waking: &Waking,
        news: Option<News>,
        closes: Option<i64>,
    ) -> Result<()> {
        let (run, id) = (&waking.run, &waking.id);
        let news = news.unwrap_or_default();
        let ready = async {
            self.bring_folder(run, id, &waking.stop).await?;
            let w = self.workers.with(run, id, |w| w.clone())?;
            let prompt = format!("{}\n\n{}", news.text, Delivery::join(&w.held));
            anyhow::Ok((w.prepare(prompt.trim()).await?, w.held))
        };
        let ready = ready.await;
        let _guard = self.workers.changes.lock().await;
        ensure!(
            !waking.stop.is_cancelled(),
            "{id} was stopped before it could go on."
        );
        let (prepared, batch) = ready?;
        self.has_folder(run, id)?;
        let mut w = self.workers.with(run, id, |w| w.clone())?;
        let mut late = std::mem::take(&mut w.held);
        late.retain(|item| batch.iter().all(|read| read.seq != item.seq));
        let mut tasks = self.store.tasks(Some(run.clone())).await?;
        // One that goes on meanwhile is no news any more.
        let unheard = Children::of(&tasks, id).news;
        tasks.retain(|t| news.of.contains(&t.id) && unheard.contains(&t.id));
        for task in &mut tasks {
            task.extra.reported = true;
        }
        tasks.extend(self.reopened(run, id).await?);
        let launch = self.launch_prepared(&w, prepared).await?;
        self.activate(w, launch, "worker.followed_up", &batch, tasks)
            .await?;
        self.workers.with(run, id, |w| {
            w.questions.retain(|&q| Some(q) != closes);
            for item in late {
                let inbox = w.inbox.as_mut().unwrap();
                if inbox.send(item.clone()).is_err() {
                    w.held.push(item);
                }
            }
        })
    }

    async fn monitor(
        &self,
        run: &str,
        id: &str,
        harness: &str,
        mut child: Child,
        closed: CancellationToken,
        cancel: CancellationToken,
    ) -> Result<()> {
        let pid = child.id().unwrap() as i32;
        let mut stderr = child.stderr.take().unwrap();
        let stdout = child.stdout.take().unwrap();

        // A retry is live progress. Never publish diagnostic text from the harness.
        let reconnecting = || async {
            let _ = self
                .signal(run, id, "say", &json!({"text":"Codex is reconnecting."}))
                .await;
        };
        let (activity, _) = watch::channel(());
        // Handling a line can take as long as the ledger or another change does.
        let handling = AtomicBool::new(false);
        let handling_errors = AtomicBool::new(false);
        let read = async {
            let mut lines = crate::wire::lines(stdout);
            loop {
                handling.store(false, Relaxed);
                let Some(line) = crate::wire::next(&mut lines).await? else {
                    break;
                };
                handling.store(true, Relaxed);
                activity.send_replace(());
                #[cfg(test)]
                assert_ne!(line, "fern-test-panic");
                let (session, note, ended, ack, retry, began, compacting) =
                    self.workers.with(run, id, |w| {
                        let previous = w.delivered_seq;
                        let compacted = w.output.compacting;
                        let produced = w.output.produced;
                        let (session, note) = w.read_line(harness, &line);
                        let ack = w
                            .delivered_seq
                            .filter(|seq| Some(*seq) != previous)
                            .map(|seq| (seq, w.unanswered.clone()));
                        let retry = harness == "codex"
                            && !w.output.ended
                            && w.output
                                .error
                                .take_if(|err| err.starts_with(RECONNECT))
                                .is_some();
                        // Work without a session cannot be resumed or safely started over.
                        let began = !produced && w.output.produced && w.output.session.is_none();
                        let compacting = Some(w.output.compacting).filter(|now| *now != compacted);
                        (session, note, w.output.ended, ack, retry, began, compacting)
                    })?;
                if began {
                    self.persist(|| self.mark_output(run, id)).await?;
                }
                // A long pause that would otherwise look like a stuck agent.
                if let Some(now) = compacting {
                    let shown = match now {
                        true => json!({"state":"waiting","reason":"Compacting its context"}),
                        false => json!({"state":"working"}),
                    };
                    let _ = self.signal(run, id, "worker_state", &shown).await;
                }
                if retry {
                    reconnecting().await;
                }
                if session.is_some() || ack.is_some() {
                    // Do not let a session update overtake a send that captured
                    // the worker before init and is still writing its inbox row.
                    if session.is_some() {
                        drop(self.workers.changes.lock().await);
                    }
                    self.persist(|| async {
                        self.store
                            .worker_receipt(
                                run.into(),
                                id.into(),
                                session.clone(),
                                ack.clone(),
                                now_ms(),
                            )
                            .await
                    })
                    .await?;
                }
                if ended {
                    closed.cancel();
                }
                if session.is_some() || note.is_some() {
                    self.persist(|| async {
                        self.record(|i| {
                            if let Some(session) = &session {
                                i.worker_session(run, id, session);
                            }
                            Ok(note.clone().into_iter().collect())
                        })
                        .await
                    })
                    .await?;
                    if let Some(note) = &note {
                        self.workers.with(run, id, |w| {
                            w.stored(note);
                            w.history.extend(w.output.reply.take());
                        })?;
                    }
                }
            }
            closed.cancel();
            Ok::<_, anyhow::Error>(())
        };
        // Claude may start a fresh turn when background work finishes,
        // even after stdin closes. Only sustained silence can end this wait.
        let silent = async {
            closed.cancelled().await;
            let mut heard = activity.subscribe();
            while timeout(Duration::from_secs(600), heard.changed())
                .await
                .is_ok()
            {}
        };
        let hangs = async {
            let mut heard = activity.subscribe();
            loop {
                if timeout(SILENCE, heard.changed()).await.is_ok()
                    || handling.load(Relaxed)
                    || handling_errors.load(Relaxed)
                {
                    continue;
                }
                let minutes = SILENCE.as_secs() / 60;
                let why = format!(
                    "{id} has shown nothing for {minutes} minutes in the middle of its turn. It was not stopped, because a long command looks the same. Stop it with worker_stop if it hangs."
                );
                let note = message(run, "fern", LEAD, "note", &why);
                let told = self
                    .persist(|| self.record(|_| Ok(vec![note.clone()])))
                    .await;
                if let Err(error) = told {
                    eprintln!("fern: could not report that {id} is silent: {error}");
                }
                // Once is enough until it goes on.
                let _ = heard.changed().await;
            }
        };
        let drain = async {
            let mut tail = crate::lead::Tail::default();
            let mut end = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                handling_errors.store(false, Relaxed);
                let n = stderr.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                handling_errors.store(true, Relaxed);
                activity.send_replace(());
                // The marker can span two pipe reads.
                end.extend_from_slice(&buf[..n]);
                if harness == "codex" && String::from_utf8_lossy(&end).contains(RECONNECT) {
                    reconnecting().await;
                }
                end.drain(..end.len().saturating_sub(RECONNECT.len() - 1));
                tail.push(&buf[..n]);
            }
            Ok::<_, anyhow::Error>(tail.text())
        };
        // EOF on a pipe can arrive much later than the harness exit if a
        // grandchild inherited the descriptor. Reap the leader independently
        // and drain the buffered reply while its private group shuts down.
        let exited = Notify::new();
        let wait = async {
            let status = child.wait().await?;
            exited.notify_one();
            Ok::<_, anyhow::Error>(status)
        };
        let mut descendants = Descendants::default();
        let close_group = async {
            tokio::select! {
                _ = exited.notified() => {}
                // Antigravity can linger after its final response.
                _ = async { closed.cancelled().await; sleep(Duration::from_secs(2)).await }, if harness == "agy" => {
                    descendants = Descendants::of(pid);
                    descendants.signal(libc::SIGTERM);
                }
            }
            if signal_group(pid, libc::SIGTERM) {
                sleep(Duration::from_millis(1500)).await;
                signal_group(pid, libc::SIGKILL);
            }
            // A detached process outside our group can still hold the pipe for two more seconds.
            // Time that Fern spends on what the client already said does not count.
            let mut left = 20;
            while left > 0 {
                sleep(Duration::from_millis(100)).await;
                let busy = handling.load(Relaxed) || handling_errors.load(Relaxed);
                left -= usize::from(!busy);
            }
        };
        // A Mac hides the environment of its own programs, so those only show where they come from
        // while a process between them and the client runs.
        let follow = async {
            while self
                .workers
                .with(run, id, |w| w.programs.grow(None))
                .is_ok()
            {
                sleep(Duration::from_secs(1)).await;
            }
        };
        let result = tokio::select! {
            _ = follow => None,
            () = hangs => None,
            _ = cancel.cancelled() => None,
            _ = self.stop.cancelled() => None,
            res = async {tokio::try_join!(wait,read,drain)} => Some(res),
            _ = silent, if harness == "claude" => Some(Err(anyhow::anyhow!("Claude produced no output for 10 minutes after stdin closed. Background work is incomplete."))),
            _ = close_group => Some(Err(anyhow::anyhow!("worker exited but its output pipes remained open"))),
        };
        // A tool can start a new group. Snapshot before SIGTERM or it can
        // be reparented before the harness has even been reaped.
        if child.id().is_some() {
            descendants = Descendants::of(pid);
        }
        let tools = descendants.signal(libc::SIGTERM);
        if signal_group(pid, libc::SIGTERM) || tools {
            let _ = timeout(Duration::from_millis(1500), async {
                let _ = child.wait().await;
                while signal_group(pid, 0) || descendants.signal(0) {
                    sleep(Duration::from_millis(25)).await
                }
            })
            .await;
            descendants.signal(libc::SIGKILL);
            signal_group(pid, libc::SIGKILL);
        }
        let _ = child.wait().await;
        let Some(result) = result else { return Ok(()) };
        let (reply, error, ended, answered) = self.workers.with(run, id, |w| {
            (
                w.output.reply.is_some(),
                w.output.error.clone(),
                w.output.ended,
                w.output.answered,
            )
        })?;
        let (exit, (), stderr) = result?;
        if harness == "claude" && ended && error.is_none() {
            return Ok(());
        }
        let diagnostic = |line: &&str| harness != "codex" || !line.contains(RECONNECT);
        if !(harness == "codex" && exit.success() && ended && error.is_none())
            && let Some(line) = stderr
                .lines()
                .filter(diagnostic)
                .find(|s| QUOTA.is_match(s))
            && !error.as_deref().is_some_and(|e| QUOTA.is_match(e))
        {
            bail!("{}", line.trim())
        }
        if let Some(e) = error {
            bail!("{e}")
        }
        // Antigravity's reply comes with its result, so how it exits afterwards says nothing more.
        let settled = harness == "agy" && reply;
        if !(exit.success() || settled) {
            bail!(
                "{}",
                stderr
                    .trim()
                    .lines()
                    .rfind(diagnostic)
                    .map(str::to_owned)
                    .unwrap_or_else(|| exit.to_string())
            )
        }
        ensure!(
            harness != "codex" || ended,
            "Codex exited without completing the turn."
        );
        ensure!(harness != "agy" || reply, "agy returned no result");
        ensure!(
            !self
                .workers
                .with(run, id, |w| w.inbox.as_ref().unwrap().unconfirmed_resume())?,
            "The harness exited before accepting the resume."
        );
        ensure!(
            harness != "claude" || ended || answered,
            "Claude exited before echoing and answering all input."
        );
        Ok(())
    }
    pub(crate) async fn shutdown_workers(&self) {
        self.stop.cancel();
        let _guard = self.workers.changes.lock().await;
        let turns: Vec<_> = self
            .workers
            .all
            .lock()
            .unwrap()
            .values()
            .map(|w| w.done.clone())
            .collect();
        drop(_guard);
        for turn in turns {
            turn.cancelled().await
        }
        // A start that was called off takes its half-made worktree away.
        let _ = timeout(Duration::from_secs(5), async {
            loop {
                let started = self.workers.started.notified();
                if self.workers.starts.lock().unwrap().is_empty() {
                    break;
                }
                started.await;
            }
        })
        .await;
    }
}

fn signal_group(pid: i32, signal: i32) -> bool {
    // SAFETY: only the private group established for this child is targeted.
    pid > 1 && unsafe { libc::kill(-pid, signal) == 0 }
}

impl Worker {
    fn read_line(&mut self, harness: &str, line: &str) -> (Option<String>, Option<Value>) {
        let Ok(m) = serde_json::from_str::<Value>(line) else {
            if QUOTA.is_match(line) && !self.output.ended {
                self.output.error = Some(line.trim().into());
            }
            return (None, None);
        };
        // Claude replays news of its background tasks like our own input. A resume can also start
        // with an empty result for them, before the turn that reads our message.
        let background = harness == "claude" && m["origin"]["kind"] == "task-notification";
        if background
            && (m["type"] == "user"
                || (m["type"] == "result"
                    && m["num_turns"] == 0
                    && m["result"] == ""
                    && m["is_error"] != true))
        {
            return (None, None);
        }
        if harness == "claude"
            && m["type"] == "user"
            && m["isReplay"] == true
            && m["parent_tool_use_id"].is_null()
        {
            let content = &m["message"]["content"];
            if content.is_string()
                || content.as_array().is_some_and(|parts| {
                    !parts.is_empty() && parts.iter().all(|p| p["type"] == "text")
                })
            {
                self.received();
            }
        }
        // A successful pipe write alone does not prove the harness started a resume.
        if (harness == "codex" && m["type"] == "thread.started")
            || (harness == "agy" && m["event"] == "init")
        {
            let inbox = self.inbox.as_ref().unwrap();
            if inbox.has_initial() {
                self.received();
            }
        }
        // Once sealed, later messages belong to a resume. A background
        // result still supersedes the earlier reply from this process.
        let sealed = self.output.ended;
        self.output.produced |= match harness {
            "claude" => m["type"] == "assistant",
            "codex" => text(&m["type"]).starts_with("item."),
            _ => m["event"] == "step_update",
        };
        let session = self.output.read(harness, &m);
        if harness == "claude" && m["type"] == "result" {
            self.output.answered = !self.inbox.as_ref().is_some_and(Mailbox::has_initial);
        }
        if harness == "claude"
            && !sealed
            && m["type"] == "result"
            && !self.inbox.as_mut().unwrap().seal_if_answered()
        {
            self.output.ended = false;
            if let Some(reply) = self.output.reply.clone() {
                let asks = self.asks(self.inbox.iter().flat_map(Mailbox::unread));
                return (session, Some(self.turn_note(&reply, !background && !asks)));
            }
        }
        (session, None)
    }
}

impl Output {
    fn read(&mut self, harness: &str, m: &Value) -> Option<String> {
        let quota = self.error.clone().filter(|e| QUOTA.is_match(e));
        let err = |v: &Value| v.as_str().or(v["message"].as_str()).map(str::to_owned);
        let result = &m["result"];
        let mut session = None;
        match (harness, text(&m["type"]), text(&m["event"])) {
            ("codex", "thread.started", _) => session = m["thread_id"].as_str(),
            ("codex", "item.completed", _) if m["item"]["type"] == "agent_message" => {
                self.reply = m["item"]["text"].as_str().map(str::to_owned)
            }
            ("codex", "turn.completed", _) => {
                // A successful final event supersedes any diagnostics during retries.
                self.ended = true;
                self.error = None;
                return None;
            }
            ("codex", "turn.failed", _) => {
                self.ended = true;
                self.error = err(&m["error"]).or(Some("turn failed".into()))
            }
            ("codex", "error", _) if self.ended => {}
            ("codex", "error", _) | ("agy", _, "error") => {
                self.error = err(&m["error"])
                    .or_else(|| err(&m["message"]))
                    .or(Some("error".into()))
            }
            ("claude", "system", _) if m["subtype"] == "init" => session = m["session_id"].as_str(),
            ("claude", "system", _) if m["subtype"] == "status" => {
                self.compacting = m["status"] == "compacting";
            }
            ("claude", "result", _) => {
                self.ended = true;
                self.compacting = false;
                self.reply = result.as_str().map(str::to_owned);
                if m["is_error"] == true {
                    self.error = self.reply.clone().or(Some("error".into()))
                }
            }
            ("agy", _, "init") => session = m["conversation_id"].as_str(),
            ("agy", _, "result") => {
                session = result["conversation_id"].as_str();
                if result["status"] == "SUCCESS" {
                    let reply = result["response"].as_str();
                    if reply.is_none_or(|text| text.trim().is_empty())
                        && result["denied_actions"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty())
                    {
                        self.error =
                            Some("Antigravity denied a tool request and returned no reply.".into());
                    } else {
                        self.reply = reply.map(str::to_owned);
                    }
                } else {
                    // Nobody can answer a worker's prompt, so a turn that waits for one is over.
                    let waiting = "Antigravity needs an approval to continue. Its own settings decide what a worker can do without full_access.";
                    self.error = err(&result["error"])
                        .or_else(|| (result["status"] == "WAITING").then(|| waiting.into()))
                        .or_else(|| err(&result["response"]))
                        .or(Some("agy turn failed".into()))
                }
            }
            _ => {}
        }
        self.ended |= harness == "agy" && matches!(text(&m["event"]), "result" | "error");
        if quota.is_some() {
            self.error = quota
        }
        let value = session.filter(|s| !s.is_empty() && Some(*s) != self.session.as_deref())?;
        self.session = Some(value.into());
        self.session.clone()
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_step_counts_as_work_from_agy() {
        let mut w = Worker {
            route: json!({"harness":"agy"}),
            ..Default::default()
        };
        w.read_line("agy", r#"{"event":"something_else"}"#);
        assert!(!w.output.produced);
        w.read_line("agy", r#"{"event":"step_update"}"#);
        assert!(w.output.produced);
    }

    #[tokio::test]
    async fn local_worktrees_are_scoped_to_the_run() -> Result<()> {
        let app = Daemon::new(
            crate::store::Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let listener = local::listen(&crate::state_dir())?;
        let server = tokio::spawn(local::serve(listener, app.clone()));
        for (run, id, cwd) in [
            ("r", "w1", "/project"),
            ("r", "w2", "/runs/r/w2"),
            ("s", "w3", "/runs/s/w3"),
        ] {
            let worker = Worker {
                id: id.into(),
                run: run.into(),
                cwd: cwd.into(),
                run_dir: format!("/runs/{run}").into(),
                branch: Some(format!("fern/{run}/{id}")),
                base: Some("original".into()),
                prompt: "private".into(),
                ..Default::default()
            };
            app.workers.insert_test(worker);
        }
        assert_eq!(
            local::request("worktrees", json!({"run":"r"})).await?,
            json!({"w2":{"path":"/runs/r/w2","branch":"fern/r/w2","base":"original","repo":null}})
        );
        let _lead = local::lead("r", None).await?;
        let attached = local::request("worktrees", json!({"run":"r"})).await?;
        assert_eq!(
            attached["lead"]["path"],
            json!(std::env::current_dir()?.canonicalize()?)
        );
        assert!(app.worktrees("s").get("lead").is_none());
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn an_agents_process_gets_nothing_private_from_the_local_socket() -> Result<()> {
        let app = Daemon::new(
            crate::store::Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let home = crate::state_dir();
        let server = tokio::spawn(local::serve(local::listen(&home)?, app.clone()));
        let folder = local::workspace_id(&std::env::current_dir()?)?;
        let list = json!({"op":"list","profile_id":"local","workspace_id":folder});
        let search = json!({"op":"search","query":"","profile_id":"local","workspace_id":folder});
        // Whether an agent may ask too.
        let requests = [
            ("health", json!({}), true),
            ("tasks", json!({"run":"r","agent":true}), true),
            ("tasks", json!({"run":"r","agent":false}), false),
            ("tasks", json!({"run":"r"}), false),
            ("files", json!({"run":"r","agent":null,"after":0}), false),
            ("worktrees", json!({"run":"r"}), false),
            ("ledger", search, false),
            ("memory", list, false),
            ("awake", json!({}), false),
        ];
        for agent in [false, true] {
            // This test process is the agent.
            app.workers.insert_test(Worker {
                id: "w1".into(),
                run: "r".into(),
                pid: agent.then(|| std::process::id() as i32),
                ..Default::default()
            });
            for (area, body, open) in &requests {
                let reply = local::request(area, body.clone()).await;
                assert_eq!(reply.is_ok(), !agent || *open, "{agent} {area} {body}");
            }
        }
        let session = local::Session::new(&home);
        let limit = Duration::from_secs(5);
        let asked = timeout(limit, session.call(&json!({"op":"draft"}))).await?;
        assert_eq!(asked.unwrap_err()["code"], "agent");
        let mut frames = session.open(&json!({"op":"open"})).await?;
        let frame = timeout(limit, frames.next()).await?.unwrap();
        assert_eq!(frame["type"], "trouble");
        assert!(timeout(limit, frames.next()).await?.is_none());
        server.abort();
        Ok(())
    }

    #[test]
    fn outputs_preserve_quota_and_resume_ids() {
        for (h, m) in [
            ("codex", json!({"type":"thread.started","thread_id":"s"})),
            (
                "claude",
                json!({"type":"system","subtype":"init","session_id":"s"}),
            ),
            (
                "agy",
                json!({"event":"result","result":{"conversation_id":"s","status":"SUCCESS","response":"ok"}}),
            ),
        ] {
            let mut out = Output::default();
            assert_eq!(out.read(h, &m).as_deref(), Some("s"));
            assert_eq!(out.read(h, &m), None);
        }
        let mut w = Worker::default();
        w.read_line("codex", "quota exceeded");
        w.read_line(
            "codex",
            r#"{"type":"turn.failed","error":{"message":"generic"}}"#,
        );
        assert_eq!(w.output.error.as_deref(), Some("quota exceeded"));
    }

    #[test]
    fn antigravity_ends_its_turn_and_a_missing_approval_is_named() {
        let result = |fields: Value| json!({"event":"result","result":fields});
        for (record, ended, error) in [
            (json!({"event":"init"}), false, None),
            (json!({"event":"step_update"}), false, None),
            (json!({"event":"error","error":"down"}), true, Some("down")),
            (
                result(json!({"status":"SUCCESS","response":"ok","denied_actions":[{}]})),
                true,
                None,
            ),
            (
                result(json!({"status":"SUCCESS","response":"","denied_actions":[{}]})),
                true,
                Some("Antigravity denied a tool request"),
            ),
            (
                result(json!({"status":"SUCCESS","response":"","denied_actions":[]})),
                true,
                None,
            ),
            (
                result(json!({"status":"WAITING","response":"half a reply"})),
                true,
                Some("Antigravity needs an approval"),
            ),
            (
                result(json!({"status":"WAITING","error":"review this","response":"half"})),
                true,
                Some("review this"),
            ),
        ] {
            let mut out = Output::default();
            out.read("agy", &record);
            assert_eq!(out.ended, ended, "{record}");
            let said = out.error.as_deref();
            assert_eq!(said.is_some(), error.is_some(), "{record}");
            assert!(
                said.unwrap_or_default()
                    .starts_with(error.unwrap_or_default()),
                "{record}: {said:?}"
            );
        }
        let mut out = Output::default();
        out.read("claude", &json!({"type":"result","result":"ok"}));
        assert!(out.reply.is_some() && out.ended);
    }

    #[test]
    fn ledger_lines_carry_the_workers_own_model_and_access_and_no_other_field() {
        for (harness, model, id, full, access) in [
            (
                "agy",
                "claude-opus-5-5",
                "agy:claude-opus-5-5",
                true,
                "full",
            ),
            (
                "claude",
                "claude-opus-5-5",
                "claude-opus-5-5",
                false,
                "restricted",
            ),
        ] {
            let mut w = started(harness, model, full);
            assert!(w.open("worker.started").is_empty(), "no workspace, no line");
            w.workspace = Some("ws-1".into());
            let lines = w.open("worker.started");
            let kinds = lines
                .iter()
                .map(|line| (text(&line["kind"]), text(&line["status"])));
            assert_eq!(
                kinds.collect::<Vec<_>>(),
                [("worker.started", "running"), ("worker.access", access)]
            );
            for line in lines {
                assert_eq!(
                    (&line["harness"], &line["model"]),
                    (&json!(harness), &json!(id))
                );
                let mut fields: Vec<_> = line.as_object().unwrap().keys().collect();
                fields.sort();
                assert_eq!(
                    fields,
                    [
                        "agent_id",
                        "attempt_id",
                        "event_id",
                        "harness",
                        "kind",
                        "model",
                        "op",
                        "parent_id",
                        "profile_id",
                        "run_id",
                        "source",
                        "status",
                        "workspace_id",
                    ]
                );
            }
        }
    }

    fn started(harness: &str, model: &str, full: bool) -> Worker {
        Worker {
            id: "w1".into(),
            run: "r".into(),
            title: "Edit".into(),
            role: "implementer".into(),
            full,
            route: json!({"harness":harness,"model":model,"effort":"high"}),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn slow_failure_capture_leaves_worker_changes_unlocked() -> Result<()> {
        let app = Daemon::new(
            crate::store::Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let worker = started("claude", "claude-haiku-5-5", true);
        let child = tokio::process::Command::new("/usr/bin/false")
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let launch = Launch {
            child,
            input: String::new(),
            token: "test".into(),
            workspace: None,
        };
        let pause = app.sync.pause_snapshots().await;
        app.activate(worker, launch, "worker.started", &[], Vec::new())
            .await?;
        timeout(Duration::from_secs(3), async {
            while !app
                .workers
                .with("r", "w1", |w| w.status == "failed")
                .unwrap()
            {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        // Let the final event finish saving. The failure snapshot is still blocked.
        drop(
            timeout(Duration::from_secs(1), app.workers.changes.lock())
                .await
                .context("automatic capture held the lock")?,
        );
        let done = app.workers.with("r", "w1", |w| w.done.clone())?;
        assert!(!done.is_cancelled());
        drop(pause);
        timeout(Duration::from_secs(3), done.cancelled()).await?;

        let pause = app.sync.pause_snapshots().await;
        let args = json!({"worker":"w1","kind":"incomplete","blame":"worker","explanation":"missing file"});
        let report = app.worker_call("r", "report_failure", &args);
        tokio::pin!(report);
        assert!(futures_util::poll!(&mut report).is_pending());
        assert!(
            app.workers.changes.try_lock().is_ok(),
            "report_failure held the lock"
        );
        drop(pause);
        assert_eq!(report.await?["recorded"], true);
        app.store.close().await
    }

    #[test]
    fn only_sandboxed_claude_warns_about_restricted_shell_network() {
        for (harness, full, restricted) in [
            ("claude", false, true),
            ("claude", true, false),
            ("codex", false, false),
            ("agy", false, false),
        ] {
            let prompt = started(harness, "test", full).prompt("task");
            assert_eq!(
                prompt.contains("Bash has no general internet access"),
                restricted
            );
        }
    }

    #[test]
    fn only_top_level_claude_replays_confirm_delivery() {
        let mut w = started("claude", "claude-haiku-5-5", true);
        let batch = [Delivery {
            seq: 42,
            text: "next".into(),
            answer: false,
        }];
        let (inbox, _input) = Mailbox::open("claude", "next".into(), &batch);
        w.inbox = Some(inbox);
        for event in [
            json!({"type":"user","message":{"role":"user","content":"subagent task"}}),
            json!({"type":"user","parent_tool_use_id":"toolu_1","message":{"content":"nested"}}),
            json!({"type":"user","isReplay":true,"parent_tool_use_id":"toolu_1","message":{"content":"nested"}}),
            json!({"type":"user","isReplay":true,"message":{"content":[{"type":"tool_result","content":"ok"}]}}),
        ] {
            w.read_line("claude", &event.to_string());
            assert_eq!(w.delivered_seq, None, "{event}");
        }
        w.read_line("claude", r#"{"type":"user","isReplay":true,"parent_tool_use_id":null,"message":{"content":"next"}}"#);
        assert_eq!(w.delivered_seq, Some(42));
    }

    #[test]
    fn a_claude_task_notification_is_neither_an_echo_nor_a_result() {
        let mut w = started("claude", "claude-haiku-5-5", true);
        w.briefed = true;
        let batch = [Delivery {
            seq: 42,
            text: "next".into(),
            answer: false,
        }];
        let (inbox, _input) = Mailbox::open("claude", "next".into(), &batch);
        w.inbox = Some(inbox);
        let origin = json!({"kind":"task-notification"});
        let leftover =
            json!({"type":"result","num_turns":0,"result":"","origin":origin}).to_string();
        let (_, note) = w.read_line("claude", &leftover);
        assert_eq!(note, None);
        assert!(w.briefed && !w.output.ended && w.output.reply.is_none());
        let replay = json!({"type":"user","isReplay":true,"parent_tool_use_id":null,
            "origin":origin,"message":{"content":"A task finished"}});
        w.read_line("claude", &replay.to_string());
        assert_eq!(w.delivered_seq, None);

        w.read_line(
            "claude",
            r#"{"type":"user","isReplay":true,"message":{"content":"next"}}"#,
        );
        w.read_line("claude", r#"{"type":"result","num_turns":1,"result":"ok"}"#);
        assert_eq!((w.delivered_seq, &w.unanswered), (Some(42), &vec![42]));
        w.read_line("claude", &leftover);
        assert_eq!(w.output.reply.as_deref(), Some("ok"));
        // A turn that background work started still replaces the reply.
        let turn = json!({"type":"result","num_turns":1,"result":"more","origin":origin});
        w.read_line("claude", &turn.to_string());
        assert_eq!(w.output.reply.as_deref(), Some("more"));
        // With mail still unread it is a note of its own, and answers nothing the agent has read.
        let (inbox, _input) = Mailbox::open("claude", "next".into(), &batch);
        w.inbox = Some(inbox);
        w.output = Output::default();
        let (_, note) = w.read_line("claude", &turn.to_string());
        assert_eq!(note.unwrap()["msg"].get("replies_to"), None);
        assert!(w.briefed && w.unanswered == [42]);
        // An error has no text of its own, but it is one.
        let failed =
            json!({"type":"result","num_turns":0,"result":"","is_error":true,"origin":origin});
        w.read_line("claude", &failed.to_string());
        assert!(w.output.error.is_some());
    }

    #[test]
    fn role_catalog_and_avatar_match_the_start_schema() {
        let roles: Value =
            serde_json::from_str(include_str!("../../defaults/roles.default.json")).unwrap();
        let tools: Value = serde_json::from_str(include_str!("../../prompts/tools.json")).unwrap();
        let schema = &tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "task_queue")
            .unwrap()["inputSchema"]["properties"]["tasks"]["items"]["properties"];
        assert!(schema.get("specialist").is_none());
        let names = roles["roles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|role| role["name"].clone())
            .collect::<Vec<_>>();
        assert_eq!(schema["role"]["enum"], json!(names));
        for name in names {
            let mut worker = started("codex", "gpt-6-luna", true);
            worker.role = name.as_str().unwrap().into();
            assert_eq!(worker.agent()["role"], name);
            assert_eq!(worker.status()["role"], name);
            assert!(worker.agent().get("specialist").is_none());
        }
    }
}
