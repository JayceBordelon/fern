//! The process monitor owns the child, its private workspace and both pipes until exit.
//! The directory is locked only for short in-memory changes, never while waiting for I/O.
use crate::{
    daemon::{Daemon, messages::message},
    failures, harness, local, now_ms,
    process::Descendants,
    router, workspace,
};
use anyhow::{Context, Result, bail, ensure};
use futures_util::TryStreamExt;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::Child,
    sync::Notify,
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

static QUOTA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:quota (?:has been |is )?(?:reached|exceeded|exhausted|depleted)|(?:usage|rate) limit (?:reached|exceeded)|hit your usage limit|out of quota|quota_exceeded|insufficient_quota)\b").unwrap()
});

/// Only a fixed, public failure category can reach telemetry. Harness errors may contain secrets.
fn failure_code(reason: &str) -> &'static str {
    let lower = reason.to_ascii_lowercase();
    if QUOTA.is_match(reason) {
        "rate_limited"
    } else if lower.contains("permission denied") {
        "permission_denied"
    } else if lower.contains("timeout") || lower.contains("timed out") {
        "timeout"
    } else {
        "unknown"
    }
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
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
    changes: tokio::sync::Mutex<()>,
}

// Claim one predecessor while the changes lock is released for worktree setup.
// Only a successful launch consumes the retry, even if the start is cancelled.
struct RetryClaim<'a> {
    workers: &'a Workers,
    previous: Option<&'a Worker>,
}

impl Drop for RetryClaim<'_> {
    fn drop(&mut self) {
        if let Some(p) = self.previous {
            let _ = self.workers.with(&p.run, &p.id, |w| {
                if w.attempt == p.attempt {
                    w.retried = false;
                }
            });
        }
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
    start_title: String,
    task: String,
    role: String,
    size: String,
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
    user: Option<String>,
    base: Option<String>,
    repo: Option<String>,
    head: Option<String>,
    before: Value,
    start: i64,
    events: Vec<Value>,
    failure_record: FailureRecord,
    retried: bool,
    committing: bool,
    status: &'static str,
    output: Output,
    history: Vec<String>,
    delivered_seq: Option<i64>,
    question: Option<i64>,
    token: String,
    pid: Option<i32>,
    inbox: Option<Mailbox>,
    held: Vec<Delivery>,
    cancel: CancellationToken,
    done: CancellationToken,
}
#[derive(Default, Clone)]
struct Output {
    session: Option<String>,
    reply: Option<String>,
    error: Option<String>,
    /// The harness sent its final turn event.
    ended: bool,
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

    fn failed_route(&self) -> Option<&Value> {
        (self.status == "failed" || self.failure_record == FailureRecord::Reported)
            .then_some(&self.route)
    }

    fn harness(&self) -> &str {
        text(&self.route["harness"])
    }
    fn model(&self) -> &str {
        text(&self.route["model"])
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
    fn state(&self) -> &'static str {
        if self.question.is_some() && self.status == "working" && self.harness() != "claude" {
            "waiting"
        } else {
            self.status
        }
    }
    fn location(&self) -> Value {
        json!({"path":self.cwd,"branch":self.branch,"base":self.base})
    }
    fn resolved(&self) -> Value {
        json!({
            "worker":self.id,"title":self.title,"status":self.state(),"task":self.task,"role":self.role,
            "harness":self.harness(),"model":self.model(),"effort":self.route["effort"],
            "effort_source":self.route["effort_source"],"access":{"full":self.full,"internet":true},
            "workspace":self.location()
        })
    }
    fn status(&self) -> Value {
        let mut status = self.resolved();
        let fields = json!({
            "question":self.question,"reason":self.route["reason"],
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
        let family = if self.model().starts_with("claude-") {
            "anthropic"
        } else if self.harness() == "codex" {
            "openai"
        } else {
            "neutral"
        };
        json!({"run_id":self.run,"agent_id":self.id,"role":self.role,"title":self.title,"family":family,"model":self.model(),
            "effort":self.route["effort"],"effort_source":self.route["effort_source"],
            "access":self.full.then_some("full"),"first_ms":now_ms()})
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
            .map(|w| (w.id.clone(), w.location()))
            .collect()
    }

    fn with<T>(&self, run: &str, id: &str, f: impl FnOnce(&mut Worker) -> T) -> Result<T> {
        let mut all = self.all.lock().unwrap();
        let w = all
            .get_mut(&(run.to_owned(), id.to_owned()))
            .with_context(|| format!("No worker \"{id}\" in this run."))?;
        Ok(f(w))
    }
    pub(crate) fn check_lead(&self, pid: i32) -> Result<()> {
        let workers = self.all.lock().unwrap();
        let pids: Vec<_> = workers.values().filter_map(|w| w.pid).collect();
        crate::process::check_lead(pid, &pids)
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
    // Match only the latest worker. A later success or an active attempt
    // must prevent climbing from an older failure with the same title.
    fn previous(&self, run: &str, task: &str, title: &str) -> Option<Worker> {
        self.all
            .lock()
            .unwrap()
            .values()
            .filter(|w| {
                w.run == run && w.task == task && (w.start_title == title || w.title == title)
            })
            .max_by_key(|w| w.number())
            .filter(|w| !w.retried && !matches!(w.status, "working" | "waiting"))
            .cloned()
    }

    pub(crate) fn tasks(&self, run: &str) -> Vec<Value> {
        let all = self.all.lock().unwrap();
        let mut rows: Vec<_> = all.values().filter(|w| w.run == run).collect();
        rows.sort_by_key(|w| w.number());
        rows.into_iter().map(Worker::resolved).collect()
    }
    pub(crate) fn list(&self) -> Vec<Value> {
        let all = self.all.lock().unwrap();
        let mut rows: Vec<_> = all.values().collect();
        rows.sort_by(|a, b| (&a.run, a.number()).cmp(&(&b.run, b.number())));
        rows.iter().map(|w|json!({"id":w.id,"run":w.run,"role":w.role,"harness":w.harness(),"model":w.model(),"status":w.state(),"pid":w.pid})).collect()
    }
    pub(crate) fn observe(&self, event: &Value) {
        let _ = self.with(text(&event["run_id"]), text(&event["agent_id"]), |w| {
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
        if name == "worker_start" {
            return self.start_worker(run, args).await;
        }
        if name == "worker_send" {
            return self.send_worker(run, args, false).await;
        }
        let _guard = self.workers.changes.lock().await;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        let w = self.workers.with(run, id, |w| w.clone())?;
        match name {
            "worker_stop" => {
                if w.status == "waiting" {
                    self.end_waiting(&w, "stopped", "Stopped while waiting for an answer.")
                        .await?;
                    return Ok(json!({"worker":id,"status":"stopped"}));
                }
                ensure!(w.status == "working", "{id} is already {}.", w.status);
                w.cancel.cancel();
                drop(_guard);
                w.done.cancelled().await;
                Ok(json!({"worker":id,"status":"stopped"}))
            }
            "report_failure" => {
                ensure!(
                    !matches!(w.status, "working" | "waiting"),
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
                // Hosted reports say "user" here, but only the driver can call this tool.
                self.note(w.activity("orchestrator", "worker.failure_reported", "failed"))
                    .await;
                Ok(report)
            }
            _ => bail!("No tool named {name}."),
        }
    }
    async fn start_worker(self: &Arc<Self>, run: &str, args: &Value) -> Result<Value> {
        let prompt = text(&args["prompt"]);
        let title = text(&args["title"])
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        ensure!(
            !prompt.trim().is_empty(),
            "Give the worker its task as prompt."
        );
        ensure!(
            !title.is_empty(),
            "Give the worker a short plain-language title."
        );
        let task = text(&args["task"]);
        ensure!(
            args.get("specialist").is_none(),
            "Choose a role with role, using roles_list."
        );
        let role = args
            .get("role")
            .map(|v| v.as_str().context("Choose a role from roles_list."))
            .transpose()?
            .unwrap_or(role_name(task)?);
        let roles: Value = serde_json::from_str(include_str!("../../defaults/roles.default.json"))?;
        let spec = roles["roles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == role)
            .context("Unknown role. Call roles_list to see them.")?;
        let size = args["size"].as_str().unwrap_or("medium");
        let cwd = match args["cwd"].as_str() {
            Some(s) => s.to_string(),
            None => std::env::current_dir()?.to_string_lossy().to_string(),
        };
        let own = workspace::own(task, args)?;
        let full = args
            .get("full_access")
            .map(|v| v.as_bool().context("full_access must be a boolean."))
            .transpose()?
            .unwrap_or(true);
        disk::guard(&cwd).await?;
        let model = args["model"].as_str();
        let available = self.usage.available_for(model).await?;
        let guard = self.workers.changes.lock().await;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        let mut past = self.sync.failures().await;
        let previous = self.workers.previous(run, task, &title);
        let effort = router::Effort::for_attempt(
            args.get("effort")
                .map(|v| v.as_str().context("Choose a named effort."))
                .transpose()?,
            previous.as_ref().and_then(Worker::failed_route),
        )?;
        let rewritten = previous
            .as_ref()
            .is_some_and(|p| p.prompt.trim() != prompt.trim());
        if let Some(p) = &previous
            && p.failure_record == FailureRecord::None
            && !rewritten
        {
            past.push(p.failure(now_ms()))
        }
        let route = router::worker_route(task, size, &available, &past, model, effort, now_ms())?;
        let (kind, attempt) = match &previous {
            Some(p) => ("worker.retried", p.attempt.clone()),
            None => ("worker.started", None),
        };
        if let Some(p) = &previous {
            self.workers.with(run, &p.id, |w| w.retried = true)?;
        }
        let mut claim = RetryClaim {
            workers: &self.workers,
            previous: previous.as_ref(),
        };
        drop(guard);
        if let Some(p) = claim.previous
            && p.failure_record == FailureRecord::None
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
        let run_dir = workspace::run_dir(run)?;
        disk::guard(run_dir.to_str().context("Invalid run directory")?).await?;
        let id = self.next_worker_id(run, &cwd, &run_dir).await?;
        let place = workspace::Place::plan(&cwd, &run_dir, &id, own).await?;
        let mut request = format!("{}\n\n{prompt}", text(&spec["preamble"]));
        if let Some(note) = &place.note {
            request.push_str(&format!("\n\n{note}"));
        }
        let w = Worker {
            id,
            run: run.into(),
            start_title: title.clone(),
            title,
            task: task.into(),
            size: size.into(),
            role: role.into(),
            prompt: prompt.into(),
            full,
            run_dir,
            branch: place.branch.clone(),
            cwd: place.path.clone(),
            attempt,
            route,
            available,
            base: place.base.clone(),
            status: "working",
            ..Default::default()
        };
        let mut result = w.resolved();
        if let Some(note) = &place.note {
            result["workspace"]["shared"] = place.shared().into();
            result["workspace"]["note"] = note.as_str().into();
        }
        let prepared = w.prepare(&request).await?;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        place.create(&cwd).await?;
        if let Err(e) = self.start_prepared(w, prepared, kind).await {
            return Err(place.rollback(&cwd, e).await);
        }
        claim.previous = None;
        Ok(result)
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
        prepared: harness::Prepared,
        kind: &str,
    ) -> Result<()> {
        w.repo = failures::inspect_git(&w.cwd).await.1;
        w.user = self.sync.sharing_user().await;
        if w.user.is_some() && w.base.is_none() {
            w.before = failures::snapshot_files(&w.cwd).await?;
        }
        w.workspace = local::workspace_id(std::path::Path::new(&w.cwd)).ok();
        w.start = now_ms();
        let _guard = self.workers.changes.lock().await;
        let launch = self.launch_prepared(&w, prepared).await?;
        self.activate(w, launch, kind, &[]).await
    }

    async fn capture_auto(&self, w: &Worker, by: &str, blame: &str, kind: &str, why: &str) {
        if self.capture(w, by, blame, kind, why).await.is_err() {
            eprintln!("fern: could not save a worker failure for sharing")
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
            let input = json!({"id":id,"at":at,"title":w.title,"reply":w.output.reply,"error":w.output.error,
                "detected_by":by,"kind":kind,"blame":blame,"explanation":why,"cwd":w.cwd,"task":w.task,"size":w.size,"role":w.role,"prompt":w.prompt,
                "source":{"harness":source["harness"],"harness_version":version,"model":failure["model"],"effort":source["effort"]},
                "doing":trace["doing"],"repo":w.repo,"base_sha":w.base,"head_sha":w.head,"beforeFiles":w.before});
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
            if self.store.ledger(line).await.is_err() {
                eprintln!("fern: could not save worker activity on this machine");
                continue;
            }
            #[cfg(test)]
            lifecycle::SAVED.lock().unwrap().push(sent);
        }
    }

    async fn launch(self: &Arc<Self>, w: &Worker, prompt: &str) -> Result<Launch> {
        self.launch_prepared(w, w.prepare(prompt).await?).await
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
        let token = uuid::Uuid::new_v4().to_string();
        if std::path::Path::new(&w.cwd) == w.run_dir.join(&w.id) {
            self.watch_files(&w.run, &w.id, std::path::Path::new(&w.cwd))?;
        }
        let child = prepared
            .cmd
            .current_dir(&w.cwd)
            .process_group(0)
            .env("FERN_WORKER_TOKEN", &token)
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

    async fn activate(
        self: &Arc<Self>,
        mut w: Worker,
        launch: Launch,
        kind: &str,
        batch: &[Delivery],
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
        let (inbox, input) = Mailbox::open(w.harness(), input, batch);
        w.inbox = Some(inbox);
        w.output = Output {
            session: w.output.session.take(),
            ..Output::default()
        };
        w.status = "working";
        w.question = None;
        w.failure_record = FailureRecord::None;
        w.retried = false;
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
            .record(|i| {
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
            let mut outcome = app
                .monitor(&run, &id, &harness, child, closed.clone(), cancel.clone())
                .await;
            closed.cancel();
            if let Some(result) = writer.join_next().await
                && outcome.is_ok()
            {
                outcome = result.map_err(anyhow::Error::from).and_then(|r| Ok(r?));
            }
            let _guard = app.workers.changes.lock().await;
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
                "stopped" => Some("unknown"),
                _ => outcome.as_ref().err().map(|e| failure_code(&e.to_string())),
            };
            let Ok((closed, snapshot, pending)) = app.workers.with(&run, &id, |w| {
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
            // A successful question turn leaves the task open. Its answer
            // starts the next process, even if it arrives after this one exits.
            let waiting = snapshot.question.is_some()
                && pending.is_empty()
                && snapshot.output.session.is_some();
            let suspend = app.stop.is_cancelled()
                && !cancel.is_cancelled()
                && (snapshot.output.session.is_some() || !pending.is_empty());
            if (status == "idle" && waiting) || suspend {
                let _ = app.workers.with(&run, &id, |w| w.status = "waiting");
                if let Some(reply) = &snapshot.output.reply
                    && !reply.is_empty()
                    && app
                        .record(|_| Ok(vec![message(&run, &id, "lead", "note", reply)]))
                        .await
                        .is_err()
                {
                    eprintln!("fern: could not save worker reply");
                }
                return;
            }
            app.note(closed).await;
            let resuming = status == "idle" && !pending.is_empty();
            let mut final_status = status;
            let mut reply = snapshot.output.reply.clone().unwrap_or_default();
            let mut reason = snapshot.output.error.clone();
            if resuming {
                // Publish the finished turn before replacing its process.
                let sent = app
                    .record(|i| {
                        let mut rows = i.worker_end(&run, &id, source(&harness), error, now_ms());
                        if !reply.is_empty() {
                            rows.push(message(&run, &id, "lead", "note", &reply));
                        }
                        Ok(rows)
                    })
                    .await;
                let resumed = match sent {
                    Ok(_) => {
                        reply.clear();
                        app.resume_queued(&snapshot, &pending).await
                    }
                    Err(err) => Err(err.context("Could not save the completed turn")),
                };
                match resumed {
                    Ok(()) => return,
                    Err(err) => {
                        final_status = "failed";
                        reason = Some(err.to_string());
                    }
                }
            }
            if !pending.is_empty() {
                let why = reason.as_deref().unwrap_or("worker stopped");
                if !reply.is_empty() {
                    reply.push('\n');
                }
                reply.push_str(&format!("Undelivered messages ({why})"));
                for item in pending {
                    reply.push_str(&format!("\n#{} {}", item.seq, item.text));
                }
            }
            let mut row = message(&run, &id, "lead", "done", &reply);
            row["msg"]["status"] = final_status.into();
            let sent = app
                .record(|i| {
                    app.workers.with(&run, &id, |w| {
                        w.status = final_status;
                        w.question = None;
                        w.output.error = reason;
                    })?;
                    let mut rows = if resuming {
                        Vec::new()
                    } else {
                        i.worker_end(&run, &id, source(&harness), error, now_ms())
                    };
                    rows.push(row);
                    Ok(rows)
                })
                .await;
            if sent.is_err() {
                eprintln!("fern: could not save worker completion");
            }
            app.cleanup_disconnected_run(&run);
            drop(_guard);
            if status != "idle" {
                let why = snapshot.output.error.as_deref().unwrap_or("worker stopped");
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

    async fn resume_queued(self: &Arc<Self>, w: &Worker, pending: &[Delivery]) -> Result<()> {
        ensure!(
            w.output.session.is_some(),
            "Cannot deliver queued messages without a session."
        );
        let prompt = Delivery::join(pending);
        let launch = self.launch(w, &prompt).await?;
        self.activate(w.clone(), launch, "worker.followed_up", pending)
            .await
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
        let activity = Notify::new();
        let read = async {
            let mut lines = crate::wire::lines(stdout);
            while let Some(line) = lines.try_next().await? {
                activity.notify_one();
                let (session, note, ended, ack, retry) = self.workers.with(run, id, |w| {
                    let previous = w.delivered_seq;
                    let (session, note) = w.read_line(harness, &line);
                    let ack = w.delivered_seq.filter(|seq| Some(*seq) != previous);
                    let retry = harness == "codex"
                        && !w.output.ended
                        && w.output
                            .error
                            .take_if(|err| err.starts_with(RECONNECT))
                            .is_some();
                    (session, note, w.output.ended, ack, retry)
                })?;
                if retry {
                    reconnecting().await;
                }
                if session.is_some() || ack.is_some() {
                    // Do not let a session update overtake a send that captured
                    // the worker before init and is still writing its inbox row.
                    let _guard = if session.is_some() {
                        Some(self.workers.changes.lock().await)
                    } else {
                        None
                    };
                    self.store
                        .worker_receipt(run.into(), id.into(), session.clone(), ack, now_ms())
                        .await?;
                }
                if ended {
                    closed.cancel();
                }
                if session.is_some() || note.is_some() {
                    self.record(|i| {
                        if let Some(session) = session {
                            i.worker_session(run, id, &session);
                        }
                        Ok(note.into_iter().collect())
                    })
                    .await?;
                }
            }
            closed.cancel();
            Ok::<_, anyhow::Error>(())
        };
        // Claude may start a fresh turn when background work finishes,
        // even after stdin closes. Only sustained silence can end this wait.
        let silent = async {
            closed.cancelled().await;
            while timeout(Duration::from_secs(600), activity.notified())
                .await
                .is_ok()
            {}
        };
        let drain = async {
            let mut tail = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                let n = stderr.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                activity.notify_one();
                // The marker can span two pipe reads.
                let start = tail.len().saturating_sub(RECONNECT.len() - 1);
                tail.extend_from_slice(&buf[..n]);
                if harness == "codex" && String::from_utf8_lossy(&tail[start..]).contains(RECONNECT)
                {
                    reconnecting().await;
                }
                tail.drain(..tail.len().saturating_sub(8192));
            }
            Ok::<_, anyhow::Error>(String::from_utf8_lossy(&tail).into_owned())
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
            // A detached process outside our group can still hold the pipe.
            sleep(Duration::from_secs(2)).await;
        };
        let result = tokio::select! {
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
        let (reply, error, ended) = self.workers.with(run, id, |w| {
            (
                w.output.reply.is_some(),
                w.output.error.clone(),
                w.output.ended,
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
            harness != "claude" || ended,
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
        let session = self.output.read(harness, &m);
        if harness == "claude"
            && !sealed
            && m["type"] == "result"
            && !self.inbox.as_mut().unwrap().seal_if_answered()
        {
            self.output.ended = false;
            if let Some(reply) = self.output.reply.take() {
                let note = message(&self.run, &self.id, "lead", "note", &reply);
                self.history.push(reply);
                return (session, Some(note));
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
            ("claude", "result", _) => {
                self.ended = true;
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
            json!({"w2":{"path":"/runs/r/w2","branch":"fern/r/w2","base":"original"}})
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
        app.activate(worker, launch, "worker.started", &[]).await?;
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
    fn retry_identity_is_local_to_the_latest_matching_worker() {
        let workers = Workers::default();
        let mut failed = started("claude", "claude-sonnet-5-6", true);
        failed.task = "implement".into();
        failed.start_title = "First title".into();
        failed.status = "failed";
        workers.insert_test(failed.clone());
        for title in ["First title", "Edit"] {
            assert!(
                workers
                    .previous("r", "implement", title)
                    .unwrap()
                    .failed_route()
                    .is_some()
            );
        }
        for (run, task, title) in [
            ("other", "implement", "Edit"),
            ("r", "review", "Edit"),
            ("r", "implement", "edit"),
        ] {
            assert!(workers.previous(run, task, title).is_none());
        }
        let mut latest = failed;
        latest.id = "w2".into();
        for status in ["working", "waiting", "idle", "stopped"] {
            latest.status = status;
            workers.insert_test(latest.clone());
            assert!(
                workers
                    .previous("r", "implement", "Edit")
                    .as_ref()
                    .and_then(Worker::failed_route)
                    .is_none()
            );
        }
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
            .find(|t| t["name"] == "worker_start")
            .unwrap()["inputSchema"]["properties"];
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
