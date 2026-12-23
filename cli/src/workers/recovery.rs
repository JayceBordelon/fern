//! Restore sessions and inboxes once at startup. Persist the information needed
//! to resume a session, never a prompt, access token or child environment.
use super::*;
use crate::tasks::Children;
use std::collections::BTreeMap;

impl Worker {
    pub(super) fn resume_info(&self) -> Value {
        json!({"id":self.id,"title":self.title,"task":self.task,"role":self.role,
            "task_id":self.task_id,"creator":self.creator,
            "size":self.size,
            "cwd":self.cwd,"branch":self.branch,"base":self.base,"run_dir":self.run_dir,"workspace":self.workspace,"full":self.full,
            "process":self.pid.and_then(crate::process::identity),
            "attempt":self.attempt,"route":self.route,"session":self.output.session,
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
            size: owned("size").unwrap_or_default(),
            cwd: owned("cwd").context("Missing worker directory")?,
            workspace: owned("workspace"),
            branch: owned("branch"),
            base: owned("base"),
            run_dir: match owned("run_dir") {
                Some(dir) => dir.into(),
                None => workspace::run_dir(run)?,
            },
            full: info["full"] == true,
            attempt: owned("attempt"),
            route: info["route"].clone(),
            delivered_seq: info["delivered_seq"].as_i64(),
            unanswered: info["unanswered"]
                .as_array()
                .map(|seqs| seqs.iter().filter_map(Value::as_i64).collect())
                .unwrap_or_default(),
            briefed: info["briefed"] == true,
            status: "idle",
            start: now_ms(),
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
                eprintln!("fern: could not recover worker inboxes for {run}: {error}");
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
            for key in [
                "delivered_seq",
                "unanswered",
                "briefed",
                "resting",
                "process",
            ] {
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
        for (id, (info, messages)) in batches {
            // Never replace an already registered process.
            if self.workers.with(run, &id, |_| ()).is_ok() {
                continue;
            }
            // One that cannot be read must not cost the others their recovery.
            if let Err(error) = self.recover_worker(run, id.clone(), info, messages).await {
                eprintln!("fern: could not recover {id} of {run}: {error}");
            }
        }
        Ok(())
    }

    async fn recover_worker(
        self: &Arc<Self>,
        run: &str,
        id: String,
        info: Value,
        messages: Vec<Value>,
    ) -> Result<()> {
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
                return Ok(());
            }
        };
        let mut pending = Vec::new();
        for msg in messages {
            let seq = msg["seq"].as_i64().unwrap();
            if msg["kind"] == "question" && msg["from"] == id {
                worker.questions.push(seq);
                worker.status = "waiting";
            } else {
                pending.push(Delivery::from_message(&msg));
            }
        }
        if info["held"] == true {
            worker.held = std::mem::take(&mut pending);
        }
        // It waits for its answers unless the daemon stopped while it read something newer.
        let waits = !worker.questions.is_empty()
            && (info["resting"] == true || worker.unanswered.last() < worker.questions.last());
        self.restore_task(worker.agent()).await;
        let key = (run.to_owned(), id);
        self.workers.all.lock().unwrap().insert(key, worker.clone());
        let working = self.restore_progress(&worker).await?;
        let resume = async {
            self.never_resumes(&worker)?;
            if !pending.is_empty() {
                self.resume_owed(&worker, pending.clone(), "").await?;
            } else if waits {
                self.rest(run, &worker.id, &worker.questions).await;
            } else if working {
                self.resume_interrupted(&worker).await?;
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = resume {
            let mut reason = format!("Could not resume after restart. {error}");
            for item in pending {
                reason.push_str(&format!("\nUndelivered {}", item.text));
            }
            self.end_waiting(&worker, "failed", &reason).await?;
        }
        Ok(())
    }
}

impl Daemon {
    /// Shows the task's last progress again. `true` when the agent had not finished its task.
    async fn restore_progress(&self, w: &Worker) -> Result<bool> {
        let Some(id) = &w.task_id else {
            return Ok(false);
        };
        let tasks = self.store.tasks(Some(w.run.clone())).await?;
        let Some(task) = tasks
            .iter()
            .find(|t| &t.id == id && t.claimed_by.as_deref() == Some(&w.id))
        else {
            return Ok(false);
        };
        if let Some(progress) = &task.extra.progress {
            self.restore_milestone(&w.run, &w.id, progress).await;
        }
        Ok(task.state == State::InProgress)
    }

    /// An agent that was working when the daemon stopped carries on in the same session. One that
    /// was waiting for child tasks goes on waiting.
    async fn resume_interrupted(self: &Arc<Self>, w: &Worker) -> Result<()> {
        let tasks = self.store.tasks(Some(w.run.clone())).await?;
        let children = Children::of(&tasks, &w.id);
        if children.open > 0 || !children.news.is_empty() {
            self.park(&w.run, &w.id, children.open).await;
            return Ok(());
        }
        let prompt = include_str!("../../../prompts/resume-interrupted.txt");
        self.resume_owed(w, Vec::new(), prompt.trim()).await
    }

    /// Resumes an agent with what the restart left it. If that cannot happen yet it stays parked
    /// and the dispatcher tries again.
    async fn resume_owed(
        self: &Arc<Self>,
        w: &Worker,
        pending: Vec<Delivery>,
        prompt: &str,
    ) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        self.workers.with(&w.run, &w.id, |w| {
            w.status = "waiting";
            w.parked = true;
            w.owed = Some(prompt.to_owned());
            w.held.extend(pending);
        })?;
        if !self
            .resume_worker(&w.run, &w.id, prompt, Vec::new())
            .await?
        {
            self.kick();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn startup_reports_broken_inboxes_without_a_lead_or_the_changes_lock() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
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
}
