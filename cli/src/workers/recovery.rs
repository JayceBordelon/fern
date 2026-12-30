//! Restore sessions and inboxes once at startup, and end what the restart interrupted. Persist the
//! information needed to resume a session, never a prompt, access token or child environment.
use super::*;
use crate::tasks::reason;
use std::collections::BTreeMap;

impl Worker {
    pub(super) fn resume_info(&self) -> Value {
        json!({"id":self.id,"title":self.title,"task":self.task,"role":self.role,
            "task_id":self.task_id,"creator":self.creator,
            "cwd":self.cwd,"source":self.source,"branch":self.branch,"base":self.base,"run_dir":self.run_dir,"workspace":self.workspace,"full":self.full,
            "process":self.pid.and_then(crate::process::identity),
            "attempt":self.attempt,"owner":self.owner,"route":self.route,"session":self.output.session,
            "delivered_seq":self.delivered_seq,"unanswered":self.unanswered,"briefed":self.briefed})
    }

    fn restore(run: &str, info: &Value) -> Result<Self> {
        let owned = |key: &str| info[key].as_str().map(str::to_owned);
        let mut w = Self {
            run: run.to_owned(),
            id: owned("id").context("Missing worker id")?,
            title: owned("title").unwrap_or_default(),
            task: owned("task").unwrap_or_default(),
            task_id: owned("task_id"),
            creator: owned("creator").unwrap_or_default(),
            role: owned("role").unwrap_or_default(),
            cwd: owned("cwd").context("Missing worker directory")?,
            source: owned("source"),
            workspace: owned("workspace"),
            branch: owned("branch"),
            base: owned("base"),
            run_dir: match owned("run_dir") {
                Some(dir) => dir.into(),
                None => workspace::run_dir(run)?,
            },
            full: info["full"] == true,
            attempt: owned("attempt"),
            owner: owned("owner").unwrap_or_else(random),
            route: info["route"].clone(),
            delivered_seq: info["delivered_seq"].as_i64(),
            unanswered: info["unanswered"]
                .as_array()
                .map(|seqs| seqs.iter().filter_map(Value::as_i64).collect())
                .unwrap_or_default(),
            briefed: info["briefed"] == true,
            status: "idle",
            ..Default::default()
        };
        workspace::prepare_caches(&w.run_dir)?;
        w.output.session = owned("session");
        w.done.cancel();
        Ok(w)
    }
}

impl Daemon {
    pub(crate) async fn initialize_workers(self: &Arc<Self>) -> Result<()> {
        // The listeners are bound but no calls can race registration yet.
        // One broken inbox must not prevent other leads from connecting.
        for run in self.store.pending_runs().await? {
            if let Err(error) = self.recover_workers(&run).await {
                eprintln!("heldout: could not recover worker inboxes for {run}: {error}");
            }
        }
        if !self.store.tasks(None).await?.is_empty() {
            self.recover_tasks().await?;
        }
        Ok(())
    }

    async fn recover_workers(self: &Arc<Self>, run: &str) -> Result<()> {
        let mut batches = BTreeMap::new();
        for info in self.store.worker_sessions(run.into()).await? {
            batches.insert(text(&info["id"]).to_owned(), (info, Vec::new()));
        }
        for (info, msg) in self.store.worker_pending(run.into()).await? {
            let id = text(&info["id"]);
            let (latest, messages) = batches
                .entry(id.to_owned())
                .or_insert_with(|| (Value::Null, Vec::new()));
            // Receipts reach only the session, so what it says about them is newer.
            let session = std::mem::replace(latest, info);
            for key in ["delivered_seq", "unanswered", "briefed", "process"] {
                if let Some(value) = session.get(key) {
                    latest[key] = value.clone();
                }
            }
            messages.push(msg);
        }
        // Clients outlive a daemon that was killed. Nobody reads them any more, and a second one in
        // the same session and workspace would do the work twice.
        let left = batches
            .values()
            .map(|(info, _)| crate::process::end_leftover(&info["process"]));
        futures_util::future::join_all(left).await;
        let mut interrupted = Vec::new();
        // Read once, because a long run has hundreds of agents and tasks.
        let tasks = self.store.tasks(Some(run.into())).await?;
        for (id, (info, messages)) in batches {
            // Never replace an already registered process.
            if self.workers.with(run, &id, |_| ()).is_ok() {
                continue;
            }
            // One that cannot be read must not cost the others their recovery.
            match self
                .recover_worker(run, id.clone(), info, messages, &tasks)
                .await
            {
                Ok(ended) => interrupted.extend(ended),
                Err(error) => eprintln!("heldout: could not recover {id} of {run}: {error}"),
            }
        }
        // Children first, so each task still has its agent when it ends.
        interrupted.sort_by_key(|(w, _)| std::cmp::Reverse(w.number()));
        for (w, why) in interrupted {
            self.session.interrupted(run, &w.id);
            if let Err(error) = self.end_waiting(&w, "interrupted", &why).await {
                eprintln!("heldout: could not end {} of {run}: {error}", w.id);
            }
        }
        Ok(())
    }

    /// Registers an agent as it was. Returns it with what to say if it had not finished.
    async fn recover_worker(
        self: &Arc<Self>,
        run: &str,
        id: String,
        info: Value,
        messages: Vec<Value>,
        tasks: &[Task],
    ) -> Result<Option<(Worker, String)>> {
        let mut worker = match Worker::restore(run, &info) {
            Ok(worker) => worker,
            Err(error) => {
                let mut row = message(
                    run,
                    &id,
                    "lead",
                    "done",
                    &format!("Could not restore worker after restart. {error}"),
                );
                row["msg"]["status"] = "failed".into();
                row["msg"]["replies_to"] = info["unanswered"].clone();
                self.record(|_| Ok(vec![row])).await?;
                return Ok(None);
            }
        };
        let mut unread = Vec::new();
        for msg in messages {
            let seq = msg["seq"].as_i64().unwrap();
            if msg["kind"] == "question" && msg["from"] == id {
                worker.questions.push(seq);
            } else {
                unread.push(Delivery::from_message(&msg));
            }
        }
        let task = tasks
            .iter()
            .find(|t| Some(&t.id) == worker.task_id.as_ref())
            .filter(|t| t.claimed_by.as_deref() == Some(&id));
        // Quiet mail for a finished agent waits until something else wakes it.
        let quiet = info["held"] == true;
        let unfinished = task.is_some_and(|t| t.state == State::InProgress)
            || !worker.questions.is_empty()
            || !worker.unanswered.is_empty()
            || !unread.is_empty() && !quiet;
        worker.held = unread;
        if unfinished || task.is_some_and(Task::interrupted) {
            worker.failure_record = FailureRecord::Automatic;
        }
        self.restore_task(worker.agent()).await;
        let key = (run.to_owned(), id);
        self.workers.all.lock().unwrap().insert(key, worker.clone());
        if let Some(progress) = task.and_then(|t| t.extra.progress.as_ref()) {
            self.restore_milestone(run, &worker.id, progress).await;
        }
        Ok(unfinished.then(|| {
            let mut why = format!("{}.", reason::INTERRUPTED);
            // It may have been done except for the end of its turn.
            if let Some((summary, _)) = task.and_then(|t| t.extra.verdict.as_ref()) {
                why.push_str(&format!(" It had already reported:\n{summary}"));
            }
            (worker, why)
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn startup_reports_broken_inboxes_without_a_lead_or_the_changes_lock() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let store = crate::store::Store::open(&path).await?;
        let app = Daemon::new(store, HashMap::new(), None);
        for (run, id) in [("one", "w0"), ("one", "w1"), ("two", "w2")] {
            let mut row = message(run, "lead", id, "note", "queued work");
            row["resume"] = json!([{"id":id}]);
            app.record(|_| Ok(vec![row])).await?;
        }
        // Not even the report about the first one can be stored. The others must not pay for it.
        rusqlite::Connection::open(&path)?.execute_batch(
            "CREATE TRIGGER refuse BEFORE INSERT ON events WHEN new.agent_id = 'w0'
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )?;
        let guard = app.workers.changes.lock().await;
        timeout(Duration::from_secs(2), app.initialize_workers()).await??;
        drop(guard);
        for run in ["one", "two"] {
            assert!(!app.lead_connected(run));
            let rows = app.store.pending_messages(run.into(), now_ms()).await?.0;
            assert_eq!(rows[0]["status"], "failed", "{rows:?}");
            assert!(
                rows[0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("Missing worker directory")
            );
            drop(app.connect_lead(run, false, std::process::id() as i32)?);
        }
        assert_eq!(
            app.store.pending_runs().await?,
            ["one"],
            "for the next start"
        );
        app.store.close().await
    }

    #[tokio::test]
    async fn a_long_run_is_restored_quickly() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = crate::store::Store::open(&dir.path().join("heldout.db")).await?;
        let app = Daemon::new(store, HashMap::new(), None);
        let brief = "x".repeat(4_000);
        let tasks = (0..600).map(|n| Task {
            id: format!("t{n}"),
            run: "r".into(),
            brief: brief.clone(),
            state: State::Done,
            ..Default::default()
        });
        app.save_tasks(tasks.collect()).await?;
        let rows = (0..400).map(|n| {
            let mut row = message("r", "lead", &format!("w{n}"), "note", "later");
            row["resume"] = json!([{"id":format!("w{n}"),"cwd":dir.path(),"held":true}]);
            row
        });
        let rows: Vec<_> = rows.collect();
        app.record(|_| Ok(rows)).await?;
        let started = std::time::Instant::now();
        app.initialize_workers().await?;
        let took = started.elapsed();
        assert_eq!(app.workers.list().len(), 400);
        assert!(took < Duration::from_secs(3), "took {took:?}");
        app.store.close().await
    }
}
