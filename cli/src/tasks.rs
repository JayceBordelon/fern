//! The task queue. The Orchestrator and agents queue tasks, the dispatcher starts one agent per
//! task and every result goes back to whoever queued it. Every change to a task happens under the
//! workers' changes lock. Only `Daemon::dispatch` starts queued work.
use crate::{
    daemon::{Daemon, messages::message},
    failures, now_ms, router,
    store::tasks::{State, Task},
    workers::Claim,
    workspace,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
};

pub(crate) const LEAD: &str = "lead";
/// Breaks the next dispatch pass of a test.
#[cfg(test)]
pub(crate) static FAULT: std::sync::Mutex<Option<Fault>> = std::sync::Mutex::new(None);
#[cfg(test)]
pub(crate) type Fault = fn() -> Result<()>;
const MAX_BATCH: usize = 20;
const MAX_BRIEF: usize = 16 * 1024;
/// What `queue_extend` adds after the user agrees in chat.
const EXTENSION: i64 = 60;

/// Why a task waits or ended. Only these public strings, task ids and what `router::Facts` says about
/// a model ever reach a reason.
pub(crate) mod reason {
    pub const READY: &str = "Ready";
    pub const PAUSED: &str = "Paused";
    pub const HELD: &str = "Held for review";
    pub const DEPENDENCY_FAILED: &str = "Dependency failed";
    pub const DEPENDENCY_CANCELLED: &str = "Dependency cancelled";
    pub const BUSY: &str = "Waiting for a free agent";
    pub const STARTS: &str = "Start limit reached";
    pub const DISK: &str = "Low disk space";
    pub const SETTINGS: &str = "Settings cannot be read";
    pub const USAGE: &str = "Usage lookup failed";
    pub const NO_MODEL: &str = "No model chosen";
    pub const LAUNCH_FAILED: &str = "Launch failed";
    pub const WORKER_FAILED: &str = "Worker failed";
    pub const REPORTED_FAILED: &str = "Could not finish";
    pub const BLOCKED: &str = "Child tasks are blocked";
    pub const CANCELLED: &str = "Cancelled";
    pub const STOPPED: &str = "Stopped";
    pub const INTERRUPTED: &str = "Interrupted by a restart";
}

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub depth: usize,
    pub running: usize,
    pub running_total: usize,
    pub open: usize,
    pub children: usize,
    pub starts: i64,
    pub attempts: i64,
}

/// The defaults, with any override from `limits` in `config.json`.
pub(crate) fn limits() -> Limits {
    let config = workspace::config().unwrap_or_default();
    let set = |key: &str, default: u64| {
        config
            .get("limits")
            .and_then(|limits| limits[key].as_u64())
            .unwrap_or(default)
    };
    Limits {
        depth: set("depth", 3) as usize,
        running: set("running", 8) as usize,
        running_total: set("running_total", 16) as usize,
        open: set("open", 100) as usize,
        children: set("children", 8) as usize,
        starts: set("starts", 60) as i64,
        attempts: set("attempts", 3) as i64,
    }
}

fn find<'a>(tasks: &'a [Task], id: &str) -> Option<&'a Task> {
    tasks.iter().find(|t| t.id == id)
}

/// How many levels below the Orchestrator a task sits. A root task is at 1.
pub(crate) fn depth(tasks: &[Task], id: &str) -> usize {
    let mut depth = 0;
    let mut next = find(tasks, id);
    while let Some(task) = next {
        depth += 1;
        if depth > tasks.len() {
            break;
        }
        next = task.parent.as_deref().and_then(|p| find(tasks, p));
    }
    depth
}

/// A task and everything queued beneath it, parents before children.
pub(crate) fn subtree(tasks: &[Task], id: &str) -> Vec<String> {
    let mut found = vec![id.to_owned()];
    let mut next = 0;
    while next < found.len() {
        let parent = found[next].clone();
        found.extend(
            tasks
                .iter()
                .filter(|t| t.parent.as_deref() == Some(&parent) && !found.contains(&t.id))
                .map(|t| t.id.clone())
                .collect::<Vec<_>>(),
        );
        next += 1;
    }
    found
}

/// Why a queued task cannot start whatever the limits are.
fn waits_on(tasks: &[Task], task: &Task) -> Option<String> {
    if task.held {
        return Some(reason::HELD.into());
    }
    let after = |state| {
        task.after
            .iter()
            .any(|id| find(tasks, id).is_some_and(|t| t.state == state))
    };
    if after(State::Failed) {
        return Some(reason::DEPENDENCY_FAILED.into());
    }
    if after(State::Cancelled) {
        return Some(reason::DEPENDENCY_CANCELLED.into());
    }
    let open: Vec<_> = task
        .after
        .iter()
        .filter(|id| find(tasks, id).is_some_and(|t| t.state != State::Done))
        .map(String::as_str)
        .collect();
    (!open.is_empty()).then(|| format!("After {}", open.join(", ")))
}

/// What the dispatcher could not start in one pass, why, and whether its model is the reason.
type Refused = HashMap<(String, String), (String, bool)>;

/// Whether an open task can only move once `parent` acts on it.
fn stuck(tasks: &[Task], task: &Task, parent: &str, seen: &mut HashSet<String>) -> bool {
    if !seen.insert(task.id.clone()) {
        return true;
    }
    match task.state {
        State::InProgress => task.claimed_by.as_deref() == Some(parent),
        State::Queued => {
            task.held
                || task.after.iter().any(|id| {
                    find(tasks, id).is_some_and(|dep| match dep.state {
                        State::Failed | State::Cancelled => true,
                        State::Done => false,
                        _ => stuck(tasks, dep, parent, seen),
                    })
                })
        }
        _ => false,
    }
}

/// Where the children of one agent stand when it has nothing else to do.
pub(crate) struct Children {
    /// Ids it has not been told about: finished, or waiting on it.
    pub news: Vec<String>,
    pub open: usize,
    /// One failed or needs another model.
    urgent: bool,
    progressing: bool,
}

impl Children {
    pub fn of(tasks: &[Task], agent: &str) -> Self {
        let mut out = Children {
            news: Vec::new(),
            open: 0,
            urgent: false,
            progressing: false,
        };
        for task in tasks.iter().filter(|t| t.created_by == agent) {
            let blocked = task.state.open() && stuck(tasks, task, agent, &mut HashSet::new());
            if task.state.open() {
                out.open += 1;
                out.progressing |= !blocked;
            }
            // It starts by itself once its model can, so this is news but no deadlock.
            let no_model = task.state == State::Queued && task.extra.blocked;
            if !task.extra.reported && (blocked || no_model || !task.state.open()) {
                out.urgent |= task.state == State::Failed || no_model;
                out.news.push(task.id.clone());
            }
        }
        out
    }

    /// What is urgent reports at once. Everything else waits until no child can move on its own.
    pub fn resume(&self) -> bool {
        !self.news.is_empty() && (self.urgent || !self.progressing)
    }

    /// Nothing will ever wake this agent again.
    pub fn deadlocked(&self) -> bool {
        self.open > 0 && !self.progressing && self.news.is_empty()
    }
}

/// One line for each child the agent has not heard about.
pub(crate) fn news(tasks: &[Task], ids: &[String]) -> String {
    ids.iter()
        .filter_map(|id| find(tasks, id))
        .map(|t| {
            let who = t
                .claimed_by
                .as_deref()
                .map(|w| format!(" ({w})"))
                .unwrap_or_default();
            let state = match t.state {
                State::Queued => format!(
                    "is queued and needs you: {}",
                    waits_on(tasks, t)
                        .or_else(|| t.reason.clone())
                        .unwrap_or_default()
                ),
                State::InProgress => "is claimed by you and still open".into(),
                State::Done => match &t.extra.branch {
                    Some(branch) => format!("is done on branch {branch}"),
                    None => "is done".into(),
                },
                State::Failed => format!(
                    "failed{}: {}",
                    ran_on(t.extra.route.as_ref()),
                    t.reason.as_deref().unwrap_or(reason::WORKER_FAILED)
                ),
                State::Cancelled => t.cancelled().into(),
            };
            let result = t
                .result
                .as_deref()
                .map(|r| format!("\n{r}"))
                .unwrap_or_default();
            format!("{}{who} \"{}\" {state}{result}", t.id, t.title)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// The model and effort of an attempt, for whoever has to choose the next one.
pub(crate) fn ran_on(route: Option<&Value>) -> String {
    let Some(route) = route else {
        return String::new();
    };
    let field = |key: &str| route[key].as_str().unwrap_or_default();
    let model = failures::catalog_model_id(field("harness"), field("model"));
    format!(" on {model} at {} effort", field("effort"))
}

pub(crate) const MAX_RESULT: usize = 16 * 1024;
pub(crate) const MAX_TITLE: usize = 200;

/// At most `max` bytes of `text`, cut between characters.
pub(crate) fn cut(mut text: String, max: usize) -> String {
    if text.len() > max {
        let end = (0..=max).rev().find(|&n| text.is_char_boundary(n));
        text.truncate(end.unwrap_or_default());
    }
    text
}

/// Holds or explains the queued tasks that waited on a task in `changed`, adding them to it.
/// Returns what the Orchestrator should hear about the ones it queued.
fn dependents(tasks: &[Task], changed: &mut Vec<Task>) -> Vec<Value> {
    let mut notes = Vec::new();
    for done in changed.clone() {
        let how = match (done.state, &done.extra.branch) {
            (State::Done, Some(_)) => None,
            (State::Failed, _) => Some((reason::DEPENDENCY_FAILED, "failed")),
            (State::Cancelled, _) => Some((reason::DEPENDENCY_CANCELLED, done.cancelled())),
            _ => continue,
        };
        for task in tasks {
            if task.run != done.run
                || task.state != State::Queued
                || !task.after.contains(&done.id)
                || changed.iter().any(|t| t.run == task.run && t.id == task.id)
            {
                continue;
            }
            let mut task = task.clone();
            let (id, title, dep) = (&task.id, &task.title, &done.id);
            let text = match how {
                None => format!(
                    "Task {id} \"{title}\" is held until you merge {} from {dep}. Then call task_release.",
                    done.extra.branch.as_deref().unwrap_or_default()
                ),
                Some((_, what)) => format!(
                    "Task {id} \"{title}\" cannot start because {dep} {what}. Retry {dep} or cancel {id}."
                ),
            };
            task.held |= how.is_none();
            task.reason = Some(how.map_or(reason::HELD, |(why, _)| why).into());
            // A worker hears with its other children, the Orchestrator through its inbox.
            task.extra.reported = task.created_by == LEAD;
            if task.created_by == LEAD {
                let mut note = message(&task.run, "fern", LEAD, "note", "");
                note["msg"]["text"] = text.into();
                notes.push(note);
            }
            changed.push(task);
        }
    }
    notes
}

/// What the end of one agent means for its task.
#[derive(Default)]
pub(crate) struct Settled {
    /// The agent waits for this many open child tasks instead of finishing.
    pub park: Option<usize>,
    /// Agents of child tasks that were cancelled with it.
    pub orphans: Vec<String>,
    /// The task went back to the queue, so there is no result to send yet.
    pub requeued: bool,
    /// The changed tasks and what the Orchestrator hears about them. The caller stores them with
    /// the end of the agent.
    pub rows: Vec<Task>,
    pub notes: Vec<Value>,
}

impl Settled {
    /// The reply of an agent. One whose task failed opens with what the next choice depends on: the
    /// model, the effort and the cause.
    pub fn explain(&self, task: Option<&str>, error: Option<&str>, reply: String) -> String {
        let mut own = self.rows.iter().filter(|t| Some(t.id.as_str()) == task);
        let Some(task) = own.find(|t| t.state == State::Failed) else {
            return reply;
        };
        let cause = error.or(task.reason.as_deref()).unwrap_or_default();
        let head = format!("Failed{}: {cause}", ran_on(task.extra.route.as_ref()));
        match reply.strip_prefix(cause) {
            Some(rest) => head + rest,
            None if reply.is_empty() => head,
            None => format!("{head}\n\n{reply}"),
        }
    }
}

/// What one item of `task_queue` asks for, checked before anything is stored.
struct Item {
    title: String,
    prompt: String,
    kind: String,
    role: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    workspace: Option<String>,
    full: Option<bool>,
    cwd: Option<String>,
    after: Vec<String>,
    hold: bool,
}

const ITEM_FIELDS: [&str; 11] = [
    "title",
    "prompt",
    "kind",
    "role",
    "model",
    "effort",
    "workspace",
    "full_access",
    "cwd",
    "after",
    "hold",
];

fn optional<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(Some)
            .with_context(|| format!("Set {key} to text.")),
    }
}

fn brief(value: &str) -> Result<&str> {
    ensure!(
        !value.trim().is_empty(),
        "Give the worker its task as prompt."
    );
    ensure!(value.len() <= MAX_BRIEF, "Keep the prompt under 16 KiB.");
    ensure!(!value.contains('\0'), "Give the worker its task as prompt.");
    Ok(value)
}

fn known_kind(kind: &str) -> Result<()> {
    let kinds = failures::TASKS;
    ensure!(
        kinds.contains(&kind),
        "Choose a task type from {}.",
        kinds.join(", ")
    );
    Ok(())
}

fn only_fields(args: &Value, fields: &[&str]) -> Result<()> {
    let object = args
        .as_object()
        .context("Supply the arguments as an object.")?;
    let unknown = object.keys().find(|k| !fields.contains(&k.as_str()));
    ensure!(unknown.is_none(), "Supply only {}.", fields.join(", "));
    Ok(())
}

fn role_exists(role: &str) -> Result<()> {
    let roles: Value = serde_json::from_str(include_str!("../../defaults/roles.default.json"))?;
    ensure!(
        roles["roles"]
            .as_array()
            .is_some_and(|all| all.iter().any(|r| r["name"] == role)),
        "Unknown role. Call roles_list to see them."
    );
    Ok(())
}

impl Item {
    fn parse(args: &Value, index: usize, tasks: &[Task], ids: &[String]) -> Result<Self> {
        only_fields(args, &ITEM_FIELDS)?;
        let title = args["title"]
            .as_str()
            .unwrap_or_default()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let title = cut(title, MAX_TITLE);
        ensure!(
            !title.is_empty(),
            "Give the worker a short plain-language title."
        );
        let prompt = brief(args["prompt"].as_str().unwrap_or_default())?.to_owned();
        let kind = args["kind"]
            .as_str()
            .context("Choose a known worker task.")?;
        known_kind(kind)?;
        let role = optional(args, "role")?;
        if let Some(role) = role {
            role_exists(role)?;
        }
        let model = optional(args, "model")?;
        let effort = optional(args, "effort")?;
        let workspace = optional(args, "workspace")?;
        workspace::own(kind, args)?;
        let flag = |key: &str| {
            args.get(key)
                .filter(|v| !v.is_null())
                .map(|v| {
                    v.as_bool()
                        .with_context(|| format!("{key} must be a boolean."))
                })
                .transpose()
        };
        let mut after = Vec::new();
        if let Some(list) = args.get("after").filter(|v| !v.is_null()) {
            for value in list
                .as_array()
                .context("Set after to a list of task ids.")?
            {
                let name = value.as_str().context("Set after to a list of task ids.")?;
                let id = match name.strip_prefix('#') {
                    Some(n) => n
                        .parse::<usize>()
                        .ok()
                        .filter(|&n| n < index)
                        .map(|n| ids[n].clone())
                        .context("\"#0\" may only name an earlier item of this call.")?,
                    None => find(tasks, name)
                        .map(|t| t.id.clone())
                        .with_context(|| format!("No task \"{name}\" in this run."))?,
                };
                if !after.contains(&id) {
                    after.push(id);
                }
            }
        }
        Ok(Self {
            title,
            prompt,
            kind: kind.into(),
            role: role.map(Into::into),
            model: model.map(Into::into),
            effort: effort.map(Into::into),
            workspace: workspace.map(Into::into),
            full: flag("full_access")?,
            cwd: optional(args, "cwd")?.map(Into::into),
            after,
            hold: flag("hold")?.unwrap_or(false),
        })
    }
}

fn writes(kind: &str, workspace: Option<&str>) -> bool {
    workspace::own(kind, &json!({})).unwrap_or(true) || workspace == Some("own")
}

/// The agent queuing work, as far as it limits what its children may do.
pub(crate) struct Creator {
    pub task: Option<String>,
    pub cwd: String,
    pub full: bool,
}

impl Creator {
    /// A child is never more privileged than its creator, and a writer child starts from a commit.
    async fn allows(&self, kind: &str, workspace: Option<&str>) -> Result<()> {
        let writer = writes(kind, workspace);
        ensure!(
            self.full || !writer,
            "Without full access you can only queue read-only kinds, because you cannot merge."
        );
        if !writer {
            return Ok(());
        }
        ensure!(
            workspace != Some("shared"),
            "Tasks you queue that write use their own workspace, not yours."
        );
        let dirty = failures::git(&self.cwd, &["status", "--porcelain"]).await;
        ensure!(
            dirty.map(|out| out.is_empty()).unwrap_or(true),
            "Commit your changes before queuing tasks that write, so they start from them."
        );
        Ok(())
    }
}

/// Refuses models that cannot start now, all of them at once, and names those that can.
fn startable<'a>(
    facts: &router::Facts,
    outcome: &str,
    choices: impl Iterator<Item = (&'a String, Option<&'a str>, Option<&'a str>)>,
) -> Result<()> {
    let refused: Vec<_> = choices
        .filter_map(|(title, model, effort)| {
            let why = match model {
                Some(model) => facts.check(model, effort).err()?,
                None => "name its model".into(),
            };
            Some(format!("\"{title}\": {why}."))
        })
        .collect();
    ensure!(
        refused.is_empty(),
        "{outcome} {} {} Choose again. routing_guide compares them.",
        refused.join(" "),
        facts.alternatives()?
    );
    Ok(())
}

/// Gives a waiting task the model and effort that `caller` named. What is not named stays.
fn choose(
    task: &mut Task,
    caller: &str,
    model: Option<&str>,
    effort: Option<&str>,
    facts: &router::Facts,
) -> Result<()> {
    if model.is_some() {
        task.extra.chosen_by = Some(caller.into());
    }
    task.model = model.map(Into::into).or(task.model.take());
    task.effort = effort.map(Into::into).or(task.effort.take());
    let choice = (&task.title, task.model.as_deref(), task.effort.as_deref());
    startable(facts, "Nothing changed.", std::iter::once(choice))?;
    task.extra.blocked = false;
    Ok(())
}

/// `true` when the caller may act on the task. The Orchestrator manages every task.
fn owns(caller: &str, task: &Task) -> bool {
    caller == LEAD || task.created_by == caller
}

fn owned<'a>(tasks: &'a [Task], caller: &str, id: &Value) -> Result<&'a Task> {
    let id = id.as_str().context("Name a task, such as t2.")?;
    let task = find(tasks, id).with_context(|| format!("No task \"{id}\" in this run."))?;
    ensure!(owns(caller, task), "{id} is not a task you queued.");
    Ok(task)
}

impl Daemon {
    /// Runs one task tool for `caller`, which is `lead` or a worker of this run.
    pub(crate) async fn task_call(
        self: &Arc<Self>,
        run: &str,
        caller: &str,
        name: &str,
        args: &Value,
    ) -> Result<Value> {
        match name {
            "task_queue" => self.task_queue(run, caller, args).await,
            "task_list" => {
                ensure!(
                    args.is_null() || args.as_object().is_some_and(|o| o.is_empty()),
                    "task_list takes no arguments."
                );
                self.task_list(run, caller).await
            }
            "task_release" => self.task_release(run, caller, args).await,
            "task_retry" => self.task_retry(run, caller, args).await,
            "task_cancel" => {
                only_fields(args, &["task"])?;
                let id = args["task"].as_str().context("Name a task, such as t2.")?;
                self.cancel_task(run, caller, id).await
            }
            "task_claim" => self.task_claim(run, caller, args).await,
            "task_done" => self.task_done(run, caller, args).await,
            "queue_extend" => {
                only_fields(args, &[])?;
                self.store.extend_starts(run.into(), EXTENSION).await?;
                self.publish_queue(run).await;
                self.kick();
                Ok(json!({"starts_left": self.starts_left(run).await?}))
            }
            _ => bail!("No tool named {name}."),
        }
    }

    /// What is true about every model now.
    pub(crate) async fn facts(&self) -> Result<router::Facts> {
        router::window_days()?;
        let available = self.usage.recent().await?;
        router::Facts::read(&available, &self.sync.failures().await, now_ms())
    }

    pub(crate) async fn routing_guide(&self) -> Result<String> {
        let facts = self.facts().await?;
        facts.guide(&self.sync.failures().await, now_ms())
    }

    /// Starts what a stored change made ready. The change stands, so trouble here must not make its
    /// caller repeat it. The dispatcher tries again.
    async fn start_queued(self: &Arc<Self>) {
        if let Err(error) = self.dispatch().await {
            eprintln!("fern: could not start queued tasks: {error}");
            self.kick();
        }
    }

    pub(crate) fn kick(&self) {
        self.queue_wake.notify_one();
    }

    pub(crate) async fn has_tasks(&self, run: &str) -> bool {
        self.store
            .tasks(Some(run.into()))
            .await
            .is_ok_and(|tasks| !tasks.is_empty())
    }

    /// Keeps an agent's latest milestone with its task, so a restart does not lose it.
    pub(crate) async fn keep_progress(
        &self,
        run: &str,
        agent: &str,
        progress: Value,
        title: Option<String>,
    ) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let Some(id) = self.workers.task_of(run, agent) else {
            return Ok(());
        };
        let tasks = self.store.tasks(Some(run.into())).await?;
        if let Some(task) = find(&tasks, &id).filter(|t| t.claimed_by.as_deref() == Some(agent)) {
            let mut task = task.clone();
            task.extra.progress = Some(progress);
            if let Some(title) = title {
                task.title = title;
            }
            self.save_tasks(vec![task]).await?;
        }
        Ok(())
    }

    /// Remembers that an attempt without a session did something.
    pub(crate) async fn mark_output(&self, run: &str, agent: &str) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let Some(id) = self.workers.task_of(run, agent) else {
            return Ok(());
        };
        let tasks = self.store.tasks(Some(run.into())).await?;
        if let Some(task) = find(&tasks, &id).filter(|t| t.claimed_by.as_deref() == Some(agent)) {
            let mut task = task.clone();
            task.extra.output = true;
            self.save_tasks(vec![task]).await?;
        }
        Ok(())
    }

    /// Ends the tasks that a restart left in progress without an agent to end them.
    pub(crate) async fn recover_tasks(&self) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let tasks = self.store.tasks(None).await?;
        let mut lost: Vec<Task> = Vec::new();
        let mut notes = Vec::new();
        for run in tasks.chunk_by(|a, b| a.run == b.run) {
            for task in run.iter().filter(|t| t.state == State::InProgress) {
                let agent = task.claimed_by.as_deref().unwrap_or_default();
                if agent == LEAD || self.workers.task_of(&task.run, agent).is_some() {
                    continue;
                }
                for row in self.cancel_rows(run, &task.id, reason::INTERRUPTED) {
                    if lost.iter().any(|t| t.run == row.run && t.id == row.id) {
                        continue;
                    }
                    if row.created_by == LEAD {
                        let (id, title) = (&row.id, &row.title);
                        let text = format!("Task {id} \"{title}\" {}.", row.cancelled());
                        notes.push(message(&row.run, "fern", LEAD, "note", &text));
                    }
                    lost.push(row);
                }
            }
        }
        notes.extend(dependents(&tasks, &mut lost));
        self.save_with(lost, notes).await?;
        self.kick();
        Ok(())
    }

    /// Stores changed rows and sends each one to viewers in the order they were stored.
    pub(crate) async fn save_tasks(&self, tasks: Vec<Task>) -> Result<()> {
        self.save_with(tasks, Vec::new()).await
    }

    /// Stores changed rows together with what the Orchestrator hears about them.
    async fn save_with(&self, tasks: Vec<Task>, notes: Vec<Value>) -> Result<()> {
        self.record_with(tasks, |_| Ok(notes)).await.map(drop)
    }

    pub(crate) async fn starts_left(&self, run: &str) -> Result<i64> {
        let starts = self.store.starts(run.into()).await?;
        Ok((limits().starts + starts.extra - starts.used).max(0))
    }

    /// The queue row of a run: whether it is paused, how many agents run and how many may start.
    pub(crate) async fn queue_row(&self, run: &str) -> Result<Value> {
        let paused = (!self.lead_connected(run)).then_some("No Orchestrator is connected");
        Ok(json!({"queue":{"run_id":run,"paused":paused,
            "running":self.workers.busy(Some(run)),"starts_left":self.starts_left(run).await?}}))
    }

    pub(crate) async fn publish_queue(&self, run: &str) {
        match self.queue_row(run).await {
            Ok(row) => self.publish_row(row).await,
            Err(error) => eprintln!("fern: could not read the task queue: {error}"),
        }
    }

    /// Whether an agent may still queue work of its own.
    pub(crate) async fn below_depth(&self, run: &str, agent: &str) -> bool {
        let Some(id) = self.workers.task_of(run, agent) else {
            return false;
        };
        self.store
            .tasks(Some(run.into()))
            .await
            .is_ok_and(|tasks| depth(&tasks, &id) < limits().depth)
    }

    async fn creator(&self, run: &str, caller: &str) -> Result<Option<Creator>> {
        if caller == LEAD {
            return Ok(None);
        }
        self.workers.creator(run, caller).map(Some)
    }

    async fn task_queue(self: &Arc<Self>, run: &str, caller: &str, args: &Value) -> Result<Value> {
        only_fields(args, &["tasks"])?;
        let items = args["tasks"]
            .as_array()
            .filter(|items| (1..=MAX_BATCH).contains(&items.len()))
            .context("Queue 1 to 20 tasks in tasks.")?;
        let lead_cwd = std::env::current_dir()?.to_string_lossy().into_owned();
        let facts = self.facts().await?;
        let ids = {
            let _guard = self.workers.changes.lock().await;
            ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
            let creator = self.creator(run, caller).await?;
            let limits = limits();
            let tasks = self.store.tasks(Some(run.into())).await?;
            let parent = creator.as_ref().and_then(|c| c.task.clone());
            if let Some(parent) = &parent {
                ensure!(
                    depth(&tasks, parent) < limits.depth,
                    "You are at the depth limit of {}. Do this task yourself.",
                    limits.depth
                );
                ensure!(
                    find(&tasks, parent).is_some_and(|t| t.state == State::InProgress),
                    "Your task is no longer in progress."
                );
                let open = tasks
                    .iter()
                    .filter(|t| t.state.open() && t.parent.as_ref() == Some(parent))
                    .count();
                ensure!(
                    open + items.len() <= limits.children,
                    "One task can have {} open child tasks. You have {open}.",
                    limits.children
                );
            }
            let open = tasks.iter().filter(|t| t.state.open()).count();
            ensure!(
                open + items.len() <= limits.open,
                "This run can have {} open tasks. It has {open}.",
                limits.open
            );
            // Check every item before any id is spent or any row is stored.
            let placeholders: Vec<_> = (0..items.len()).map(|n| format!("#{n}")).collect();
            let mut parsed = Vec::new();
            for (index, item) in items.iter().enumerate() {
                let item = Item::parse(item, index, &tasks, &placeholders)?;
                if let Some(creator) = &creator {
                    creator
                        .allows(&item.kind, item.workspace.as_deref())
                        .await?;
                }
                parsed.push(item);
            }
            let choices = parsed
                .iter()
                .map(|item| (&item.title, item.model.as_deref(), item.effort.as_deref()));
            startable(&facts, "Nothing was queued.", choices)?;
            let first = self
                .store
                .next_tasks(run.into(), parsed.len() as i64)
                .await?;
            let ids: Vec<_> = (0..parsed.len())
                .map(|n| format!("t{}", first + n as i64))
                .collect();
            let now = now_ms();
            let mut rows = Vec::new();
            for (n, item) in parsed.into_iter().enumerate() {
                let cwd = match (&creator, item.cwd) {
                    (None, cwd) => Some(cwd.unwrap_or_else(|| lead_cwd.clone())),
                    (Some(creator), Some(cwd)) => {
                        let mut cwd = Path::new(&creator.cwd).join(cwd);
                        let real = cwd.canonicalize();
                        let within = real.as_ref().is_ok_and(|path| {
                            Path::new(&creator.cwd)
                                .canonicalize()
                                .is_ok_and(|root| path.starts_with(root))
                        });
                        ensure!(
                            creator.full || within,
                            "Without full access cwd must stay inside your directory."
                        );
                        // A restricted task keeps the real path, so a link swapped in later
                        // cannot move it.
                        if !(creator.full && item.full.unwrap_or(true))
                            && let Ok(real) = real
                        {
                            cwd = real;
                        }
                        Some(cwd.to_string_lossy().into_owned())
                    }
                    (Some(_), None) => None,
                };
                let base = cwd
                    .clone()
                    .or_else(|| creator.as_ref().map(|c| c.cwd.clone()))
                    .unwrap_or_else(|| lead_cwd.clone());
                let mut task = Task {
                    run: run.into(),
                    id: ids[n].clone(),
                    parent: parent.clone(),
                    created_by: caller.into(),
                    title: item.title,
                    brief: item.prompt,
                    kind: item.kind,
                    role: item.role,
                    model: item.model,
                    effort: item.effort,
                    full: item.full.unwrap_or(true) && creator.as_ref().is_none_or(|c| c.full),
                    workspace: item.workspace,
                    cwd,
                    after: item
                        .after
                        .into_iter()
                        .map(|id| match id.strip_prefix('#') {
                            Some(n) => ids[n.parse::<usize>().unwrap_or_default()].clone(),
                            None => id,
                        })
                        .collect(),
                    held: item.hold,
                    position: first + n as i64,
                    created_ms: now,
                    ..Default::default()
                };
                task.extra.chosen_by = Some(caller.into());
                // A child is filed with the task above it, so erasing the workspace finds it.
                task.extra.workspace_id = match parent.as_deref().and_then(|p| find(&tasks, p)) {
                    Some(parent) => parent.extra.workspace_id.clone(),
                    None => crate::local::workspace_id(Path::new(&base)).ok(),
                };
                let known: Vec<_> = tasks.iter().chain(&rows).cloned().collect();
                task.reason =
                    Some(waits_on(&known, &task).unwrap_or_else(|| self.idle_reason(run)));
                rows.push(task);
            }
            self.save_tasks(rows).await?;
            ids
        };
        self.start_queued().await;
        let tasks = self.store.tasks(Some(run.into())).await?;
        let rows: Vec<_> = ids
            .iter()
            .filter_map(|id| find(&tasks, id))
            .map(|t| {
                let mut row = json!({"task":t.id,"state":t.state,"position":t.position,
                    "reason":t.reason});
                if t.state == State::Failed {
                    row["error"] = json!(t.result);
                }
                let agent = t.claimed_by.as_deref();
                if let Some(Value::Object(agent)) =
                    agent.and_then(|id| self.workers.resolved_row(run, id))
                    && let Value::Object(row) = &mut row
                {
                    for (key, value) in agent {
                        if key != "task" {
                            row.insert(key, value);
                        }
                    }
                }
                row
            })
            .collect();
        Ok(json!({"tasks":rows}))
    }

    fn idle_reason(&self, run: &str) -> String {
        if self.lead_connected(run) {
            reason::READY.into()
        } else {
            reason::PAUSED.into()
        }
    }

    async fn task_list(&self, run: &str, caller: &str) -> Result<Value> {
        let tasks = self.store.tasks(Some(run.into())).await?;
        let shown: HashSet<String> = if caller == LEAD {
            tasks.iter().map(|t| t.id.clone()).collect()
        } else {
            tasks
                .iter()
                .filter(|t| t.created_by == caller)
                .flat_map(|t| subtree(&tasks, &t.id))
                .collect()
        };
        let mut rows = Vec::new();
        for task in tasks.iter().filter(|t| shown.contains(&t.id)) {
            let mut row = json!({"task":task.id,"title":task.title,"kind":task.kind,
                "model":task.model,"effort":task.effort,
                "state":task.state,"position":task.position,"created_by":task.created_by,
                "parent_task_id":task.parent,"after":task.after,"held":task.held,
                "attempt":task.attempt,"reason":task.reason,"claimed_by":task.claimed_by});
            if let Some(agent) = task.claimed_by.as_deref()
                && let Some(Value::Object(agent)) = self.agent_row(run, agent).await
                && let Value::Object(row) = &mut row
            {
                for (key, value) in agent {
                    if key != "task" && key != "title" {
                        row.insert(key, value);
                    }
                }
            }
            rows.push(row);
        }
        Ok(json!({"tasks":rows}))
    }

    async fn task_release(
        self: &Arc<Self>,
        run: &str,
        caller: &str,
        args: &Value,
    ) -> Result<Value> {
        only_fields(args, &["task", "kind", "prompt", "model", "effort"])?;
        let (model, effort) = (optional(args, "model")?, optional(args, "effort")?);
        let change = model.is_some() || effort.is_some();
        let facts = self.facts().await?;
        let id = {
            // Not while a pass may be starting this task on the model it had.
            let _pass = self.dispatching.lock().await;
            let _guard = self.workers.changes.lock().await;
            let tasks = self.store.tasks(Some(run.into())).await?;
            let mut task = owned(&tasks, caller, &args["task"])?.clone();
            ensure!(
                task.state == State::Queued,
                "{} is {} and cannot be changed.",
                task.id,
                task.state.as_str().replace('_', " ")
            );
            ensure!(
                task.held || change,
                "{} is not held. Name a model or an effort to change it while it waits.",
                task.id
            );
            if let Some(kind) = optional(args, "kind")? {
                known_kind(kind)?;
                task.kind = kind.into();
            }
            if let Some(prompt) = optional(args, "prompt")? {
                task.brief = brief(prompt)?.into();
            }
            choose(&mut task, caller, model, effort, &facts)?;
            if let Some(creator) = self.creator(run, &task.created_by).await.ok().flatten() {
                creator
                    .allows(&task.kind, task.workspace.as_deref())
                    .await?;
            }
            if change {
                // The one repeat of a launch was for the route it had.
                task.extra.same_route = false;
                task.extra.requeued = false;
            }
            task.held = false;
            task.extra.reported = false;
            task.reason = Some(waits_on(&tasks, &task).unwrap_or_else(|| self.idle_reason(run)));
            let id = task.id.clone();
            self.save_tasks(vec![task]).await?;
            id
        };
        self.start_queued().await;
        self.task_state(run, &id).await
    }

    async fn task_state(&self, run: &str, id: &str) -> Result<Value> {
        let tasks = self.store.tasks(Some(run.into())).await?;
        let task = find(&tasks, id).context("The task is gone.")?;
        Ok(
            json!({"task":task.id,"state":task.state,"reason":task.reason,
            "claimed_by":task.claimed_by}),
        )
    }

    async fn task_retry(self: &Arc<Self>, run: &str, caller: &str, args: &Value) -> Result<Value> {
        only_fields(args, &["task", "prompt", "model", "effort"])?;
        let (model, effort) = (optional(args, "model")?, optional(args, "effort")?);
        let facts = self.facts().await?;
        let id = {
            let _guard = self.workers.changes.lock().await;
            let tasks = self.store.tasks(Some(run.into())).await?;
            let mut task = owned(&tasks, caller, &args["task"])?.clone();
            let limits = limits();
            let interrupted = task.interrupted();
            ensure!(
                task.state == State::Failed
                    || interrupted
                    || (task.state == State::Done && task.extra.failure_reported),
                "Retry a failed or interrupted task. Call report_failure first to retry one that is done."
            );
            if interrupted && task.claimed_by.is_some() {
                // The restart cut this attempt off.
                task.attempt -= 1;
            }
            ensure!(
                task.attempt < limits.attempts,
                "{} has used its {} attempts.",
                task.id,
                limits.attempts
            );
            ensure!(
                task.parent
                    .as_deref()
                    .is_none_or(|p| find(&tasks, p).is_some_and(|t| t.state.open())),
                "The task that queued {} has ended.",
                task.id
            );
            ensure!(
                tasks.iter().filter(|t| t.state.open()).count() < limits.open,
                "This run can have {} open tasks.",
                limits.open
            );
            if let Some(prompt) = optional(args, "prompt")? {
                task.brief = brief(prompt)?.into();
            }
            // Up to 1.0.2 the route of an attempt was not what its task asked for.
            if let Some(route) = &task.extra.route {
                let field = |key: &str| route[key].as_str().unwrap_or_default();
                if task.model.is_none() {
                    let model = failures::catalog_model_id(field("harness"), field("model"));
                    task.model = Some(model);
                }
                if task.effort.is_none() && field("effort_source") == "climbed" {
                    task.effort = Some(field("effort").into());
                }
            }
            choose(&mut task, caller, model, effort, &facts)?;
            if let Some(creator) = self.creator(run, caller).await? {
                creator
                    .allows(&task.kind, task.workspace.as_deref())
                    .await?;
            }
            task.extra.previous = task.claimed_by.take().filter(|w| w != LEAD);
            task.extra.output = false;
            task.extra.reported = false;
            task.extra.failure_reported = false;
            task.extra.requeued = false;
            task.extra.same_route = false;
            task.extra.verdict = None;
            task.extra.folder = None;
            task.extra.progress = None;
            task.state = State::Queued;
            task.held = false;
            task.result = None;
            task.finished_ms = None;
            task.reason = Some(waits_on(&tasks, &task).unwrap_or_else(|| self.idle_reason(run)));
            let id = task.id.clone();
            self.save_tasks(vec![task]).await?;
            id
        };
        self.start_queued().await;
        self.task_state(run, &id).await
    }

    /// Cancels a task with everything beneath it. Its agent stops first, then every descendant
    /// agent from the deepest up.
    pub(crate) async fn cancel_task(
        self: &Arc<Self>,
        run: &str,
        caller: &str,
        id: &str,
    ) -> Result<Value> {
        let (agents, cancelled) = {
            let _guard = self.workers.changes.lock().await;
            let tasks = self.store.tasks(Some(run.into())).await?;
            let task = owned(&tasks, caller, &json!(id))?;
            ensure!(
                task.state.open() || task.state == State::Failed,
                "{id} is already {}.",
                task.state.as_str()
            );
            let mut rows = self.cancel_rows(&tasks, id, reason::CANCELLED);
            // Only a creator that did not cancel it has something to hear.
            if let Some(root) = rows.iter_mut().find(|t| t.id == id) {
                root.extra.reported = root.created_by == caller;
            }
            let mut agents: Vec<_> = rows
                .iter()
                .filter_map(|t| Some((depth(&tasks, &t.id), t.id == id, self.agent_of(t)?)))
                .collect();
            agents.sort_by_key(|(depth, root, _)| (!root, usize::MAX - depth));
            let cancelled: Vec<_> = rows.iter().map(|t| t.id.clone()).collect();
            let notes = dependents(&tasks, &mut rows);
            self.save_with(rows, notes).await?;
            (agents, cancelled)
        };
        for (_, _, agent) in agents {
            self.halt_worker(run, &agent).await?;
        }
        self.kick();
        Ok(json!({"task":id,"state":"cancelled","cancelled":cancelled}))
    }

    /// The agent launched for a task. A claim by the Orchestrator or a parent has none, and
    /// cancelling it must not stop them.
    fn agent_of(&self, task: &Task) -> Option<String> {
        task.claimed_by
            .clone()
            .filter(|agent| self.workers.task_of(&task.run, agent).as_ref() == Some(&task.id))
    }

    /// The rows of a task and its descendants that are not finished, marked cancelled.
    pub(crate) fn cancel_rows(&self, tasks: &[Task], id: &str, why: &str) -> Vec<Task> {
        let now = now_ms();
        subtree(tasks, id)
            .iter()
            .filter_map(|id| find(tasks, id))
            .filter(|t| t.state.open() || (t.id == id && t.state == State::Failed))
            .map(|t| {
                let mut t = t.clone();
                t.state = State::Cancelled;
                t.reason = Some(why.into());
                t.finished_ms = Some(now);
                t.extra.reported = t.id != id;
                t
            })
            .collect()
    }

    async fn task_claim(self: &Arc<Self>, run: &str, caller: &str, args: &Value) -> Result<Value> {
        only_fields(args, &["task"])?;
        let _guard = self.workers.changes.lock().await;
        let tasks = self.store.tasks(Some(run.into())).await?;
        let mut task = owned(&tasks, caller, &args["task"])?.clone();
        ensure!(task.state == State::Queued, "{} is not queued.", task.id);
        if let Some(why) = waits_on(&tasks, &task) {
            bail!("{} cannot start: {why}.", task.id);
        }
        task.state = State::InProgress;
        task.claimed_by = Some(caller.into());
        task.attempt += 1;
        task.claimed_ms = Some(now_ms());
        task.reason = None;
        task.extra.branch = None;
        let reply = json!({"task":task.id,"title":task.title,"prompt":task.brief});
        self.save_tasks(vec![task]).await?;
        Ok(reply)
    }

    async fn task_done(self: &Arc<Self>, run: &str, caller: &str, args: &Value) -> Result<Value> {
        only_fields(args, &["task", "summary", "outcome"])?;
        let summary = brief(args["summary"].as_str().unwrap_or_default())
            .context("Summarize the result in summary, under 16 KiB.")?;
        let failed = match args["outcome"].as_str() {
            Some("done") | None if args["outcome"].is_null() || args["outcome"] == "done" => false,
            Some("failed") => true,
            _ => bail!("Set outcome to done or failed."),
        };
        let _guard = self.workers.changes.lock().await;
        let tasks = self.store.tasks(Some(run.into())).await?;
        let own = if caller == LEAD {
            None
        } else {
            self.workers.creator(run, caller)?.task
        };
        let id = match args["task"].as_str() {
            Some(id) => id.to_owned(),
            None => own
                .clone()
                .context("Name the task you claimed, such as t2.")?,
        };
        let mut task = find(&tasks, &id)
            .with_context(|| format!("No task \"{id}\" in this run."))?
            .clone();
        let claimed = task.claimed_by.as_deref() == Some(caller);
        ensure!(
            claimed && task.state == State::InProgress,
            "{id} is not a task you are working on."
        );
        ensure!(
            !tasks
                .iter()
                .any(|t| t.state.open() && t.parent.as_deref() == Some(&id) && t.id != id),
            "{id} still has open child tasks. Wait for them or cancel them."
        );
        if own.as_deref() == Some(&id) {
            // An agent's own task ends with its turn.
            task.extra.verdict = Some((summary.into(), failed));
            self.save_tasks(vec![task]).await?;
            // Nothing it asked can change the result any more.
            self.close_questions(run, caller).await?;
            return Ok(json!({"task":id,"recorded":true,"next":"Finish your turn."}));
        }
        task.state = if failed { State::Failed } else { State::Done };
        task.reason = failed.then(|| reason::REPORTED_FAILED.into());
        task.result = Some(summary.into());
        task.finished_ms = Some(now_ms());
        task.extra.reported = task.created_by == caller;
        let reply = json!({"task":task.id,"state":task.state});
        let row = (task.created_by != caller && task.created_by == LEAD).then(|| {
            let mut row = message(run, caller, LEAD, "done", summary);
            row["msg"]["status"] = if failed { "failed" } else { "idle" }.into();
            row
        });
        let mut rows = vec![task];
        let notes = dependents(&tasks, &mut rows);
        self.save_with(rows, row.into_iter().chain(notes).collect())
            .await?;
        self.kick();
        Ok(reply)
    }

    /// Starts and resumes whatever the queue allows: waiting parents first, then ready tasks in
    /// order. One pass runs at a time.
    pub(crate) async fn dispatch(self: &Arc<Self>) -> Result<bool> {
        let _one = self.dispatching.lock().await;
        #[cfg(test)]
        {
            let fault = FAULT.lock().unwrap().take();
            fault.map_or(Ok(()), |fault| fault())?;
        }
        // Without tasks there is nothing to lock the workers for.
        if self.store.tasks(None).await?.is_empty() {
            return Ok(false);
        }
        let deferred = self.resume_parents().await?;
        let mut refused = Refused::new();
        loop {
            let next = {
                let _guard = self.workers.changes.lock().await;
                if self.stop.is_cancelled() {
                    return Ok(false);
                }
                self.next_ready(&refused).await?
            };
            let Some(task) = next else { break };
            let key = (task.run.clone(), task.id.clone());
            // One task that cannot be read must not hold up the others. Without a database nothing
            // can start, and the pass is tried again.
            let claim = match self.claim(&task).await {
                Err(error) if !crate::store::unavailable(&error) => {
                    Claim::Failed(error.to_string(), None)
                }
                claim => claim?,
            };
            match claim {
                Claim::Started | Claim::Gone => {}
                Claim::Refused(why) => {
                    refused.insert(key, (why.to_owned(), false));
                }
                Claim::Blocked(why) => {
                    refused.insert(key, (why, true));
                }
                Claim::Failed(why, route) => self.launch_failed(&task, &why, route).await?,
            }
        }
        let limited = self.refresh_reasons(&refused).await?;
        // What was refused is worth another try later without any change, and the start limit
        // begins again at midnight.
        Ok(deferred || limited || !refused.is_empty())
    }

    /// The first queued task that may start now.
    async fn next_ready(&self, refused: &Refused) -> Result<Option<Task>> {
        let tasks = self.store.tasks(None).await?;
        let limits = limits();
        for run in tasks.chunk_by(|a, b| a.run == b.run) {
            let id = &run[0].run;
            if !self.lead_connected(id)
                || self.workers.busy(Some(id)) >= limits.running
                || self.workers.busy(None) >= limits.running_total
            {
                continue;
            }
            let ready = run.iter().find(|t| {
                t.state == State::Queued
                    && waits_on(run, t).is_none()
                    && !refused.contains_key(&(t.run.clone(), t.id.clone()))
            });
            let Some(ready) = ready else { continue };
            if self.starts_left(id).await? > 0 {
                return Ok(Some(ready.clone()));
            }
            if !self.store.starts(id.clone()).await?.told {
                let note = message(
                    id,
                    "fern",
                    LEAD,
                    "note",
                    "This run reached today's limit of agent starts, so queued tasks are waiting. Ask the user in chat, and only if they agree call queue_extend.",
                );
                self.record(|_| Ok(vec![note])).await?;
                self.store.mark_told(id.clone()).await?;
            }
        }
        Ok(None)
    }

    /// Records why each queued task still waits. Whoever queued one whose model cannot start hears
    /// it once. Returns whether one waits for more agent starts.
    async fn refresh_reasons(&self, refused: &Refused) -> Result<bool> {
        let _guard = self.workers.changes.lock().await;
        let tasks = self.store.tasks(None).await?;
        let limits = limits();
        let mut changed = Vec::new();
        let mut notes = Vec::new();
        let mut limited = false;
        for run in tasks.chunk_by(|a, b| a.run == b.run) {
            let id = &run[0].run;
            let starts = self.starts_left(id).await?;
            let mut stuck = Vec::new();
            for task in run.iter().filter(|t| t.state == State::Queued) {
                let no_model = refused
                    .get(&(task.run.clone(), task.id.clone()))
                    .is_some_and(|(_, no_model)| *no_model);
                let why = waits_on(run, task).unwrap_or_else(|| {
                    if !self.lead_connected(id) {
                        reason::PAUSED.into()
                    } else if let Some((why, _)) = refused.get(&(task.run.clone(), task.id.clone()))
                    {
                        why.clone()
                    } else if starts == 0 {
                        reason::STARTS.into()
                    } else if self.workers.busy(Some(id)) >= limits.running
                        || self.workers.busy(None) >= limits.running_total
                    {
                        reason::BUSY.into()
                    } else {
                        match task.reason.as_deref() {
                            Some(why @ reason::LAUNCH_FAILED) => why.into(),
                            _ => reason::READY.into(),
                        }
                    }
                });
                limited |= why == reason::STARTS;
                let mut task = task.clone();
                let tell = no_model && !task.extra.blocked;
                if tell {
                    task.extra.blocked = true;
                    // A worker hears with its other children, the Orchestrator through its inbox.
                    task.extra.reported = task.created_by == LEAD;
                    if task.created_by == LEAD {
                        stuck.push(format!("{} \"{}\": {why}.", task.id, task.title));
                    } else {
                        self.kick();
                    }
                }
                // It can start again before anybody heard that it could not.
                let unheard = !no_model && task.extra.blocked && !task.extra.reported;
                if unheard {
                    task.extra.blocked = false;
                }
                if tell || unheard || task.reason.as_deref() != Some(&why) {
                    task.reason = Some(why);
                    changed.push(task);
                }
            }
            if !stuck.is_empty() {
                let text = format!(
                    "Queued tasks cannot start on their model. {} Each starts by itself once its model can. To use another one now, call task_release with model.",
                    stuck.join(" ")
                );
                notes.push(message(id, "fern", LEAD, "note", &text));
            }
        }
        self.save_with(changed, notes).await?;
        Ok(limited)
    }

    /// Resumes each agent that ended its turn to wait for children and now has something to hear.
    /// Resuming never waits for a slot, so parents and children cannot deadlock.
    async fn resume_parents(self: &Arc<Self>) -> Result<bool> {
        let mut deferred = false;
        for (run, agent) in self.workers.parked() {
            let _guard = self.workers.changes.lock().await;
            if self.stop.is_cancelled() {
                break;
            }
            let tasks = self.store.tasks(Some(run.clone())).await?;
            let children = Children::of(&tasks, &agent);
            if !children.resume() {
                continue;
            }
            let prompt = crate::prompts::fill(
                include_str!("../../prompts/child-results.txt"),
                &[("FERN_RESULTS", &news(&tasks, &children.news))],
            );
            let told: Vec<_> = children
                .news
                .iter()
                .filter_map(|id| find(&tasks, id))
                .map(|t| {
                    let mut t = t.clone();
                    t.extra.reported = true;
                    t
                })
                .collect();
            deferred |= !self.resume_worker(&run, &agent, &prompt, told).await?;
        }
        Ok(deferred)
    }

    /// Works out what the end of an agent means for its task. The caller holds the changes lock.
    /// `status` is `idle`, `failed`, `stopped` or, after a restart, `interrupted`.
    pub(crate) async fn settle(
        &self,
        run: &str,
        agent: &str,
        status: &str,
        reply: &str,
        session: bool,
    ) -> Result<Settled> {
        let mut settled = Settled::default();
        let Some(id) = self.workers.task_of(run, agent) else {
            return Ok(settled);
        };
        let tasks = self.store.tasks(Some(run.into())).await?;
        let Some(current) = find(&tasks, &id)
            .filter(|t| t.state == State::InProgress && t.claimed_by.as_deref() == Some(agent))
        else {
            return Ok(settled);
        };
        let mut task = current.clone();
        let verdict = task.extra.verdict.take();
        let children = Children::of(&tasks, agent);
        let result = (!reply.is_empty()).then(|| reply.to_owned());
        let (state, why, result) = match status {
            "idle" if verdict.is_none() && !children.news.is_empty() => {
                settled.park = Some(children.open);
                return Ok(settled);
            }
            "idle" if children.deadlocked() => (State::Failed, Some(reason::BLOCKED), result),
            "idle" if children.open > 0 => {
                settled.park = Some(children.open);
                return Ok(settled);
            }
            "idle" => match verdict {
                Some((summary, true)) => {
                    (State::Failed, Some(reason::REPORTED_FAILED), Some(summary))
                }
                Some((summary, false)) => (State::Done, None, Some(summary)),
                None => (State::Done, None, result),
            },
            "stopped" => (State::Cancelled, Some(reason::STOPPED), result),
            "interrupted" => (
                State::Cancelled,
                Some(reason::INTERRUPTED),
                verdict.map(|(summary, _)| summary),
            ),
            _ if !session && reply.is_empty() && !task.extra.output => {
                settled.requeued = !task.extra.requeued;
                if settled.requeued {
                    task.extra.requeued = true;
                    task.extra.same_route = true;
                    task.extra.previous = Some(agent.into());
                    task.claimed_by = None;
                    // Nothing came of it, so it does not count against the limit.
                    task.attempt -= 1;
                    (State::Queued, Some(reason::LAUNCH_FAILED), None)
                } else {
                    (State::Failed, Some(reason::LAUNCH_FAILED), None)
                }
            }
            _ => (State::Failed, Some(reason::WORKER_FAILED), result),
        };
        task.state = state;
        task.reason = why.map(Into::into);
        task.result = result.map(|text| cut(text, MAX_RESULT));
        task.finished_ms = (!state.open()).then(now_ms);
        // The Orchestrator hears through its inbox.
        task.extra.reported = task.created_by == LEAD;
        let rows = &mut settled.rows;
        if matches!(state, State::Failed | State::Cancelled) {
            for child in tasks.iter().filter(|t| t.parent.as_deref() == Some(&id)) {
                if child.state.open() {
                    let why = match status {
                        "interrupted" => reason::INTERRUPTED,
                        _ => reason::CANCELLED,
                    };
                    rows.extend(self.cancel_rows(&tasks, &child.id, why));
                }
            }
            settled.orphans = rows.iter().filter_map(|t| self.agent_of(t)).collect();
        }
        rows.push(task);
        settled.notes = dependents(&tasks, rows);
        if settled.requeued {
            self.close_questions(run, agent).await?;
            self.store.forget_session(run.into(), agent.into()).await?;
        }
        Ok(settled)
    }

    /// Marks the result of an agent's task as delivered to the agent that queued it.
    pub(crate) async fn mark_reported(&self, run: &str, id: &str) -> Result<()> {
        let tasks = self.store.tasks(Some(run.into())).await?;
        if let Some(task) = find(&tasks, id).filter(|t| !t.state.open()) {
            let mut task = task.clone();
            task.extra.reported = true;
            self.save_tasks(vec![task]).await?;
        }
        Ok(())
    }

    /// A reported failure lets a finished task be retried.
    pub(crate) async fn report_task(&self, run: &str, agent: &str) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let Some(id) = self.workers.task_of(run, agent) else {
            return Ok(());
        };
        let tasks = self.store.tasks(Some(run.into())).await?;
        if let Some(task) = find(&tasks, &id).filter(|t| t.claimed_by.as_deref() == Some(agent)) {
            let mut task = task.clone();
            task.extra.failure_reported = true;
            self.save_tasks(vec![task]).await?;
        }
        Ok(())
    }

    /// A follow-up to a finished or interrupted agent puts its task back in progress.
    pub(crate) async fn reopened(&self, run: &str, agent: &str) -> Result<Vec<Task>> {
        let Some(id) = self.workers.task_of(run, agent) else {
            return Ok(Vec::new());
        };
        let mut tasks = self.store.tasks(Some(run.into())).await?;
        tasks.retain(|t| {
            t.id == id
                && (matches!(t.state, State::Done | State::Failed) || t.interrupted())
                && t.claimed_by.as_deref() == Some(agent)
        });
        for task in &mut tasks {
            task.state = State::InProgress;
            task.reason = None;
            task.result = None;
            task.finished_ms = None;
            task.extra.folder = None;
            task.extra.reported = false;
        }
        Ok(tasks)
    }

    /// A launch that produced nothing is tried again once on the same route, then fails.
    async fn launch_failed(&self, task: &Task, why: &str, route: Option<Value>) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let tasks = self.store.tasks(Some(task.run.clone())).await?;
        let Some(current) = find(&tasks, &task.id).filter(|t| t.state == State::Queued) else {
            return Ok(());
        };
        let mut next = current.clone();
        if let Some(route) = route {
            next.extra.route = Some(route);
        }
        next.reason = Some(reason::LAUNCH_FAILED.into());
        if next.extra.requeued {
            next.attempt += 1;
            next.state = State::Failed;
            next.result = Some(why.into());
            next.finished_ms = Some(now_ms());
        } else {
            next.extra.requeued = true;
            next.extra.same_route = next.extra.route.is_some();
        }
        let mut notes = Vec::new();
        if next.state == State::Failed && next.created_by == LEAD {
            let mut note = message(&next.run, "fern", LEAD, "note", "");
            let on = ran_on(next.extra.route.as_ref());
            note["msg"]["text"] = format!(
                "Task {} \"{}\" could not start{on}. {why}",
                next.id, next.title
            )
            .into();
            notes.push(note);
        }
        let mut rows = vec![next];
        notes.extend(dependents(&tasks, &mut rows));
        self.save_with(rows, notes).await?;
        // A parent may be waiting on exactly this, and this pass has already looked.
        self.kick();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str, parent: Option<&str>, state: State) -> Task {
        Task {
            run: "r".into(),
            id: id.into(),
            parent: parent.map(Into::into),
            created_by: parent.map_or_else(|| LEAD.into(), |p| format!("w{}", &p[1..])),
            state,
            ..Default::default()
        }
    }

    #[test]
    fn dependencies_and_holds_decide_what_waits() {
        let mut tasks = vec![
            task("t1", None, State::InProgress),
            task("t2", None, State::Queued),
        ];
        tasks[1].after = vec!["t1".into()];
        assert_eq!(waits_on(&tasks, &tasks[1]).as_deref(), Some("After t1"));
        for (state, why) in [
            (State::Failed, reason::DEPENDENCY_FAILED),
            (State::Cancelled, reason::DEPENDENCY_CANCELLED),
        ] {
            tasks[0].state = state;
            assert_eq!(waits_on(&tasks, &tasks[1]).as_deref(), Some(why));
        }
        tasks[0].state = State::Done;
        assert_eq!(waits_on(&tasks, &tasks[1]), None);
        tasks[1].held = true;
        assert_eq!(waits_on(&tasks, &tasks[1]).as_deref(), Some(reason::HELD));
    }

    #[test]
    fn depth_and_subtrees_follow_the_parent_chain() {
        let tasks = vec![
            task("t1", None, State::InProgress),
            task("t2", Some("t1"), State::InProgress),
            task("t3", Some("t2"), State::Queued),
            task("t4", None, State::Queued),
        ];
        assert_eq!(depth(&tasks, "t1"), 1);
        assert_eq!(depth(&tasks, "t3"), 3);
        assert_eq!(subtree(&tasks, "t1"), ["t1", "t2", "t3"]);
        assert_eq!(subtree(&tasks, "t4"), ["t4"]);
    }

    #[test]
    fn a_parent_hears_of_failures_at_once_and_of_the_rest_together() {
        let mut tasks = vec![
            task("t2", Some("t1"), State::Done),
            task("t3", Some("t1"), State::InProgress),
        ];
        let status = |tasks: &[Task]| Children::of(tasks, "w1");
        assert!(!status(&tasks).resume(), "one child is still working");
        tasks[1].state = State::Failed;
        assert!(status(&tasks).resume());
        assert_eq!(status(&tasks).news, ["t2", "t3"]);
        tasks[1].state = State::Done;
        assert!(status(&tasks).resume());
        for t in &mut tasks {
            t.extra.reported = true;
        }
        assert!(!status(&tasks).resume());
        assert!(!status(&tasks).deadlocked());

        // A held child only moves once the parent acts, so it is news once and then a deadlock.
        let mut held = task("t4", Some("t1"), State::Queued);
        held.held = true;
        tasks.push(held);
        assert!(status(&tasks).resume());
        tasks[2].extra.reported = true;
        assert!(status(&tasks).deadlocked());
        tasks[2].held = false;
        assert!(!status(&tasks).deadlocked() && !status(&tasks).resume());
    }
}
