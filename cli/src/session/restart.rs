//! `/restart`: the session is closed, and an empty one opens in the same folder with the same client,
//! model and effort. The old conversation stays in the store for 30 days.
use super::*;
use crate::{
    daemon::folders::Kept,
    store::tasks::{State, Task},
    tasks::{LEAD, reason},
};

/// How many worktrees that stay the note names.
const NAMED: usize = 5;

impl Hub {
    /// `cancel` first ends the agents and tasks that it would wait for.
    pub(super) async fn restart(&mut self, cancel: bool) -> Answer {
        if self.turn.is_some() || self.flight.is_some() {
            return Err(fault("busy", "A turn is running. Stop it first."));
        }
        if self.switch.is_some() {
            return Err(fault("busy", switch::BUSY));
        }
        if self.handing() {
            return Err(fault("busy", "A handoff is running. Stop it first."));
        }
        if !self.commands.is_empty() {
            return Err(fault("busy", "A command is running. Stop it first."));
        }
        match self.waiting.len() {
            0 => {}
            1 => return Err(fault("busy", "1 message waits. Send or remove it first.")),
            n => {
                let message = format!("{n} messages wait. Send or remove them first.");
                return Err(fault("busy", message));
            }
        }
        let (app, old) = (self.app.clone(), self.session.clone());
        if cancel {
            self.cancel_all().await.map_err(unsaved)?;
        }
        // No agent starts or ends until the new session is open.
        let guard = app.workers.changes.lock().await;
        let mut tasks = app.store.tasks(Some(old.run.clone())).await;
        let tasks = tasks.as_mut().map_err(|error| {
            eprintln!("heldout: could not read the tasks for /restart: {error:#}");
            fault(
                "store",
                "Heldout could not read the task queue from its database.",
            )
        })?;
        let agents = self.unfinished(tasks);
        if !agents.is_empty() {
            return Err(Fault {
                agents,
                ..fault("agents", "Finish or cancel these first.")
            });
        }
        // What the Orchestrator took over itself ends with it.
        tasks.retain(|task| task.state.open());
        for task in &mut *tasks {
            task.state = State::Cancelled;
            task.reason = Some(reason::CANCELLED.into());
            task.finished_ms = Some(now_ms());
            task.extra.reported = true;
        }
        if !tasks.is_empty() {
            app.save_tasks(std::mem::take(tasks))
                .await
                .map_err(unsaved)?;
        }
        self.write(Change::default()).await.map_err(unsaved)?;
        let next = successor(&old);
        app.store
            .session_restart(next.clone())
            .await
            .map_err(unsaved)?;
        drop(guard);

        app.leave_folders(&old.run);
        let fresh = Self::new(app.clone(), next, self.events.clone());
        let earlier = std::mem::replace(self, fresh);
        // Dropping the rest ends the client.
        (self.windows, self.clients) = (earlier.windows, earlier.clients);
        // Late words of an earlier handoff never fit a request of this session.
        let (desk, _) = earlier.desk.lock().unwrap().next(&self.session.driver);
        self.desk = Arc::new(Mutex::new(desk));
        self.look();
        for frame in self.frames().await {
            self.tell(frame);
        }
        let (events, run) = (self.events.clone(), self.session.run.clone());
        tokio::spawn(async move {
            if let Some(root) = &old.workspace {
                base::forget(root, &old.run).await;
            }
            if let Some(text) = summary(&app.clean_folders(&old.run).await) {
                let _ = events.send((HELDOUT, json!({"type":"note","run":run,"text":text})));
            }
        });
        Ok(json!({}))
    }

    /// Cancels every open task and stops every agent. Whatever goes on regardless is among the
    /// unfinished ones afterwards.
    async fn cancel_all(&self) -> anyhow::Result<()> {
        let (app, run) = (&self.app, &*self.session.run);
        let mut tasks = app.store.tasks(Some(run.into())).await?;
        tasks.retain(|task| task.state.open());
        // Those in the queue go first, or they would start in the place of a cancelled one.
        tasks.sort_by_key(|task| task.state != State::Queued);
        for task in tasks {
            // A task ends with the one above it, so it can be over by now.
            let _ = app.cancel_task(run, LEAD, &task.id).await;
        }
        // An agent whose task is done can still answer a message.
        for agent in app.workers.list() {
            if agent["run"] == *run {
                app.halt_worker(run, agent["id"].as_str().unwrap_or_default())
                    .await?;
            }
        }
        Ok(())
    }

    /// The agents and tasks that are not finished. A subagent of a client that never reported its end
    /// is in no list of Heldout's agents, so it counts as nothing here.
    fn unfinished(&self, tasks: &[Task]) -> Vec<Value> {
        let run = &*self.session.run;
        let mut agents = self.app.workers.list();
        agents.retain(|agent| {
            agent["run"] == *run && matches!(agent["status"].as_str(), Some("working" | "waiting"))
        });
        let mut rows: Vec<_> = agents
            .iter()
            .map(|agent| {
                let id = agent["id"].as_str().unwrap_or_default();
                let row = self.app.workers.resolved_row(run, id).unwrap_or_default();
                json!({"id":id,"title":row["title"],"state":agent["status"]})
            })
            .collect();
        rows.extend(tasks.iter().filter_map(|task| {
            let by = task.claimed_by.as_deref();
            let known = by == Some(LEAD) || agents.iter().any(|agent| agent["id"].as_str() == by);
            let state = match task.state {
                State::Queued => "queued",
                State::InProgress if !known => "working",
                _ => return None,
            };
            Some(json!({"id":task.id,"title":task.title,"state":state}))
        }));
        rows
    }
}

/// An empty session where `old` was.
fn successor(old: &Session) -> Session {
    let models = lead::models();
    let of = |id: &str| models.iter().find(|m| m["id"] == *id);
    let known = models.iter().find(|m| m["harness"] == *old.driver);
    // An update can have taken the old model out of the catalog.
    let (model, effort) = match (of(&old.model), known) {
        (None, Some(known)) => (text(&known["id"]), text(&known["defaultEffort"])),
        _ => (old.model.clone(), old.effort.clone()),
    };
    Session {
        workspace: old.workspace.clone().filter(|root| root.is_dir()),
        driver: old.driver.clone(),
        model,
        effort,
        draft: old.draft.clone(),
        solo: old.solo,
        ..first()
    }
}

/// What the cleanup did, for the first row of the new session.
fn summary(cleaned: &Kept) -> Option<String> {
    let count = |n: usize| match n {
        1 => "1 worktree".to_owned(),
        n => format!("{n} worktrees"),
    };
    let mut parts = Vec::new();
    if cleaned.removed > 0 {
        parts.push(format!(
            "Removed {}, kept the branches.",
            count(cleaned.removed)
        ));
    }
    let kept = &cleaned.kept;
    if !kept.is_empty() {
        parts.push(format!("Kept {}.", count(kept.len())));
        parts.extend(
            kept.iter()
                .take(NAMED)
                .map(|(agent, why)| format!("{agent}: {why}")),
        );
    }
    if kept.len() > NAMED {
        parts.push(format!("And {} more.", kept.len() - NAMED));
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_note_says_what_was_removed_and_why_the_rest_stays() {
        let kept = |removed, kept: usize| Kept {
            removed,
            kept: (1..=kept)
                .map(|n| (format!("w{n}"), "Uncommitted changes.".into()))
                .collect(),
        };
        let cases = [
            (kept(0, 0), None),
            (kept(1, 0), Some("Removed 1 worktree, kept the branches.")),
            (
                kept(5, 1),
                Some(
                    "Removed 5 worktrees, kept the branches. Kept 1 worktree. w1: Uncommitted changes.",
                ),
            ),
        ];
        for (cleaned, text) in cases {
            assert_eq!(summary(&cleaned).as_deref(), text);
        }
        let many = summary(&kept(0, 7)).unwrap();
        assert!(
            many.starts_with("Kept 7 worktrees. w1:")
                && many.ends_with(" w5: Uncommitted changes. And 2 more."),
            "{many}"
        );
    }
}
