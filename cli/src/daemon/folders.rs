//! Removes the folders of finished agents. `workspace` knows what would be lost with a folder, and
//! this file knows who still needs it.
use super::*;
use crate::workspace::{self, Crew};
use std::path::{Path, PathBuf};

/// How long an agent has to be finished, and how long until a folder that stayed is looked at again.
const HOUR: i64 = 3_600_000;

pub(super) struct Folders {
    /// The run and the agent whose folder the viewer shows.
    shown: std::sync::Mutex<Option<(String, String)>>,
    /// The runs that a `/restart` closed. Their Orchestrator can still be connected for a moment.
    closed: std::sync::Mutex<HashSet<String>>,
    /// When each folder that stayed was last looked at. Held while one folder is cleaned up.
    looked: Mutex<HashMap<PathBuf, i64>>,
    /// An agent this daemon knows nothing about ended before it.
    since: i64,
}

impl Folders {
    pub(super) fn new() -> Self {
        Self {
            shown: std::sync::Mutex::default(),
            closed: std::sync::Mutex::default(),
            looked: Mutex::default(),
            since: now_ms(),
        }
    }
}

/// What a look at every folder of a run came to.
#[derive(Default)]
pub(crate) struct Kept {
    pub removed: usize,
    /// Each agent whose folder stayed, and why, as a sentence for the user.
    pub kept: Vec<(String, String)>,
}

/// A task that still needs the folder `dir` of the agent `id`: an open one, or its own while the
/// Orchestrator is there to grade the work, which `lead` says. After a `/restart` the branch keeps the
/// work and a message brings the folder back.
fn needed<'a>(tasks: &'a [Task], run: &str, id: &str, dir: &Path, lead: bool) -> Option<&'a Task> {
    let is = |who: &Option<String>| who.as_deref() == Some(id);
    let own: Vec<_> = tasks
        .iter()
        .filter(|t| t.run == run && is(&t.claimed_by))
        .collect();
    let inside = |cwd: &String| {
        let cwd = Path::new(cwd);
        cwd.starts_with(dir) || cwd.canonicalize().is_ok_and(|cwd| cwd.starts_with(dir))
    };
    let undecided = own.iter().copied().find(|own| lead && own.undecided());
    undecided.or_else(|| {
        tasks.iter().filter(|t| t.state.open()).find(|t| {
            let waits = |own: &&Task| {
                t.after.contains(&own.id)
                    || t.parent.as_ref() == Some(&own.id)
                    || own.parent.as_ref() == Some(&t.id) && !own.extra.reported
            };
            t.cwd.as_ref().is_some_and(inside)
                || t.run == run
                    && (is(&t.claimed_by)
                        || is(&t.extra.previous)
                        || t.created_by == id
                        || own.iter().any(waits))
        })
    })
}

impl Crew for Daemon {
    // While the guard lives, no message reaches an agent and none starts or ends.
    async fn free(
        &self,
        run: &str,
        id: &str,
        dir: &Path,
    ) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self.workers.changes.lock().await;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        if let Some(agent) = self.workers.busy_in(dir) {
            anyhow::bail!("{agent} is not finished or has unread messages.");
        }
        let shown = self.folders.shown.lock().unwrap().clone();
        ensure!(
            shown.is_none_or(|(r, agent)| r != run || agent != id),
            "Open in the viewer."
        );
        let tasks = self.store.tasks(None).await;
        let tasks = tasks.context("The task queue could not be read.")?;
        let lead = self.led(run) && !self.folders.closed.lock().unwrap().contains(run);
        if let Some(task) = needed(&tasks, run, id, dir, lead) {
            let why = match task.undecided() {
                true => "is not accepted yet",
                false => "is still open and depends on it",
            };
            anyhow::bail!("Task {} {why}.", task.id);
        }
        // Both scheduled pruning and manual cleanup must detach before renaming the folder.
        self.files.leave(dir);
        Ok(guard)
    }
}

impl Daemon {
    /// Tells which agent's folder the viewer shows now, if any.
    pub(crate) fn view_folder(&self, folder: Option<(&str, &str)>) {
        *self.folders.shown.lock().unwrap() =
            folder.map(|(run, agent)| (run.to_owned(), agent.to_owned()));
    }

    /// After a `/restart` nobody looks at the folders of this run or grades its work.
    pub(crate) fn leave_folders(&self, run: &str) {
        self.view_folder(None);
        self.folders.closed.lock().unwrap().insert(run.to_owned());
    }

    /// Cleans up one folder and keeps the reason if it stays. Returns what is left to delete.
    async fn clean_folder(&self, run: &str, id: &str, dir: &Path) -> (Vec<PathBuf>, Result<()>) {
        let mut rest = Vec::new();
        let cleaned = workspace::clean(dir, &mut rest, self).await;
        let why = cleaned.as_ref().err().map(ToString::to_string);
        if let Err(error) = self.explain_folder(run, id, why).await {
            eprintln!("heldout: could not save why the folder of {id} stays: {error}");
        }
        (rest, cleaned)
    }

    async fn explain_folder(&self, run: &str, id: &str, why: Option<String>) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let mut tasks = self.store.tasks(Some(run.into())).await?;
        tasks.retain(|t| {
            t.claimed_by.as_deref() == Some(id) && !t.state.open() && t.extra.folder != why
        });
        for task in &mut tasks {
            task.extra.folder = why.clone();
        }
        match tasks.is_empty() {
            true => Ok(()),
            false => self.save_tasks(tasks).await,
        }
    }

    /// Every agent's folder, and garbage that an interrupted pass left.
    async fn list_folders(&self) -> Result<(Vec<workspace::Folder>, Vec<PathBuf>)> {
        // While this is held, no folder is set aside by a pass that still goes on.
        let _looked = self.folders.looked.lock().await;
        let root = workspace::root()?;
        tokio::task::spawn_blocking(move || workspace::folders(&root)).await?
    }

    /// Removes the folder of every agent that finished an hour before `now`, if nothing is lost and
    /// nobody needs it.
    pub(crate) async fn clean_finished(&self, now: i64) -> Result<()> {
        let (folders, rest) = self.list_folders().await?;
        let _ = workspace::delete(rest).await;
        for folders in folders.chunk_by(|a, b| a.run == b.run) {
            let run = &folders[0].run;
            // Another Heldout can use the same workspace, and only that one knows if its agents work.
            let (_, agents, _) = self.store.replay_start(Some(run.clone())).await?;
            let tasks = self.store.tasks(Some(run.clone())).await?;
            for workspace::Folder { id, dir, .. } in folders {
                if !agents.iter().any(|agent| agent["agent_id"] == **id) {
                    continue;
                }
                let mut looked = self.folders.looked.lock().await;
                let finished = tasks
                    .iter()
                    .filter(|t| t.claimed_by.as_ref() == Some(id))
                    .filter_map(|t| t.finished_ms);
                let last = finished
                    .chain(self.workers.heard_in(dir))
                    .chain(looked.get(dir).copied())
                    .max()
                    .unwrap_or(self.folders.since);
                // Whoever needs it now is done some time later, so that is no reason to show.
                if now - last < HOUR || self.free(run, id, dir).await.is_err() {
                    continue;
                }
                let (rest, cleaned) = self.clean_folder(run, id, dir).await;
                match cleaned {
                    Ok(()) => looked.remove(dir),
                    Err(_) => looked.insert(dir.clone(), now),
                };
                drop(looked);
                let _ = workspace::delete(rest).await;
            }
        }
        Ok(())
    }

    /// Cleans up every folder of a run now, however short ago its agent finished. Big folders are
    /// still being deleted when this returns. The caller must not hold the workers' changes lock.
    pub(crate) async fn clean_folders(self: &Arc<Self>, run: &str) -> Kept {
        let mut found = Kept::default();
        let folders = match self.list_folders().await {
            Ok((folders, _)) => folders,
            Err(error) => {
                eprintln!("heldout: could not list the folders of {run}: {error}");
                return found;
            }
        };
        let mut left = Vec::new();
        for workspace::Folder { id, dir, .. } in folders.iter().filter(|f| f.run == run) {
            let _looked = self.folders.looked.lock().await;
            // The hourly pass can be faster.
            if dir.exists() {
                if let Err(why) = self.free(run, id, dir).await {
                    found.kept.push((id.clone(), why.to_string()));
                    continue;
                }
                let (rest, cleaned) = self.clean_folder(run, id, dir).await;
                left.extend(rest);
                if let Err(why) = cleaned {
                    found.kept.push((id.clone(), why.to_string()));
                    continue;
                }
            }
            found.removed += 1;
        }
        drop(workspace::delete(left));
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tasks::State as Stage;

    #[test]
    fn a_folder_is_needed_while_an_open_task_depends_on_it() {
        let dir = Path::new("/runs/r/w1");
        let task = |id: &str, by: &str, agent: Option<&str>| Task {
            run: "r".into(),
            id: id.into(),
            created_by: by.into(),
            claimed_by: agent.map(Into::into),
            state: Stage::InProgress,
            ..Default::default()
        };
        let own = Task {
            state: Stage::Done,
            parent: Some("t9".into()),
            ..task("t1", "w9", Some("w1"))
        };
        let reported = |mut own: Task| {
            own.extra.reported = true;
            own
        };
        type Change = fn(&mut Task);
        let cases: [(&str, Change, bool); 10] = [
            ("unrelated", |_| (), false),
            ("its own", |t| t.claimed_by = Some("w1".into()), true),
            ("a dependent", |t| t.after = vec!["t1".into()], true),
            ("a child", |t| t.parent = Some("t1".into()), true),
            ("one it queued", |t| t.created_by = "w1".into(), true),
            ("a retry", |t| t.extra.previous = Some("w1".into()), true),
            (
                "one that works there",
                |t| t.cwd = Some("/runs/r/w1/src".into()),
                true,
            ),
            (
                "one that works beside it",
                |t| t.cwd = Some("/runs/r/w10".into()),
                false,
            ),
            (
                "one of another run there",
                |t| (t.run, t.cwd) = ("other".into(), Some("/runs/r/w1".into())),
                true,
            ),
            (
                "one of another run",
                |t| (t.run, t.after) = ("other".into(), vec!["t1".into()]),
                false,
            ),
        ];
        for (name, change, needs) in cases {
            let mut other = task("t2", "lead", Some("w2"));
            change(&mut other);
            let mut tasks = vec![reported(own.clone()), other];
            assert_eq!(
                needed(&tasks, "r", "w1", dir, true).is_some(),
                needs,
                "{name}"
            );
            tasks[1].state = Stage::Cancelled;
            assert!(
                needed(&tasks, "r", "w1", dir, true).is_none(),
                "{name}, closed"
            );
        }
        // Its parent needs it until the result was delivered.
        let parent = task("t9", "lead", Some("w9"));
        assert!(needed(&[own.clone(), parent.clone()], "r", "w1", dir, true).is_some());
        assert!(needed(&[reported(own.clone()), parent], "r", "w1", dir, true).is_none());

        // Work that is not accepted keeps it while the Orchestrator is there.
        let mut mine = reported(own);
        mine.extra.rubric = Some(crate::rubric::Rubric::one());
        let needs = |lead| needed(std::slice::from_ref(&mine), "r", "w1", dir, lead).is_some();
        assert!(needs(true) && !needs(false));
    }
}
