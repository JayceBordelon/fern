//! Reattach only after the lead reconnects. Persist the information needed
//! to resume a session, never a prompt, access token or child environment.
use super::*;
use std::collections::BTreeMap;

impl Worker {
    pub(super) fn resume_info(&self) -> Value {
        json!({"id":self.id,"lead_session":self.lead_session,"title":self.title,"start_title":self.start_title,"task":self.task,"role":self.role,
            "size":self.size,
            "cwd":self.cwd,"branch":self.branch,"base":self.base,"run_dir":self.run_dir,"workspace":self.workspace,"full":self.full,
            "attempt":self.attempt,"route":self.route,"session":self.output.session,
            "delivered_seq":self.delivered_seq})
    }

    fn restore(run: &str, info: &Value) -> Result<Self> {
        let owned = |key: &str| info[key].as_str().map(str::to_owned);
        let mut w = Self {
            run: run.to_owned(),
            lead_session: owned("lead_session"),
            id: owned("id").context("Missing worker id")?,
            title: owned("title").unwrap_or_default(),
            start_title: owned("start_title").unwrap_or_default(),
            task: owned("task").unwrap_or_default(),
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
            status: "waiting",
            start: now_ms(),
            ..Default::default()
        };
        w.output.session = owned("session");
        w.done.cancel();
        Ok(w)
    }
}

impl Daemon {
    pub(crate) async fn initialize_workers(&self) -> Result<()> {
        self.workers
            .next
            .store(self.store.worker_cursor().await?, Ordering::Relaxed);
        Ok(())
    }

    pub(crate) async fn recover_workers(self: &Arc<Self>, run: &str) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let mut batches = BTreeMap::new();
        for (info, msg) in self.store.worker_pending(run.into()).await? {
            let id = text(&info["id"]);
            // A reconnect to the same daemon must not dispatch a second copy.
            if self.workers.with(run, id, |_| ()).is_ok() {
                continue;
            }
            let (latest, messages) = batches
                .entry(id.to_owned())
                .or_insert_with(|| (Value::Null, Vec::new()));
            *latest = info;
            messages.push(msg);
        }
        for (id, (info, messages)) in batches {
            let mut worker = Worker::restore(run, &info)?;
            let mut pending = Vec::new();
            for msg in messages {
                let seq = msg["seq"].as_i64().unwrap();
                if msg["kind"] == "question" && msg["from"] == id {
                    worker.question = Some(seq);
                } else {
                    pending.push(Delivery::from_message(&msg));
                }
            }
            if info["held"] == true {
                worker.status = "idle";
                worker.held = std::mem::take(&mut pending);
            }
            self.restore_task(worker.agent()).await;
            self.workers.all.lock().unwrap().insert(id, worker.clone());
            let resume = async {
                ensure!(
                    worker.output.session.is_some(),
                    "No session was established before the daemon exited."
                );
                let cwd = std::path::absolute(&worker.cwd)?;
                ensure!(
                    Some(local::workspace_id(&cwd)?) == worker.workspace,
                    "The worker workspace changed."
                );
                if !pending.is_empty() {
                    self.resume_queued(&worker, &pending).await?;
                }
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if let Err(error) = resume {
                let mut reason = format!("Could not resume after restart. {error}");
                for item in pending {
                    reason.push_str(&format!("\nUndelivered #{} {}", item.seq, item.text));
                }
                self.end_waiting(&worker, "failed", &reason).await?;
            }
        }
        Ok(())
    }
}
