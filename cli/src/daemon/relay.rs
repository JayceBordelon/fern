//! Lead credentials live for one private IPC connection. Tool calls arrive
//! separately on the private API socket. Neither a run name nor a caller-supplied role grants access.
use super::*;
use std::sync::Mutex as Directory;

#[derive(Default)]
pub(super) struct Relays {
    leads: Directory<HashMap<String, Lead>>,
    streams: Directory<HashSet<String>>,
}

pub(super) struct Subscription(App, String);

impl Drop for Subscription {
    fn drop(&mut self) {
        self.0.relays.streams.lock().unwrap().remove(&self.1);
    }
}

struct Lead {
    connection: std::sync::Weak<Connection>,
    secret: String,
    desktop: bool,
    checkout: Option<Value>,
    wait: Option<(Value, CancellationToken)>,
}

pub(crate) struct Connection {
    app: App,
    run: String,
    pub(crate) secret: String,
}

impl Drop for Connection {
    fn drop(&mut self) {
        let mut leads = self.app.relays.leads.lock().unwrap();
        if let Some(lead) = leads.remove(&self.run)
            && let Some((_, cancel)) = lead.wait
        {
            cancel.cancel();
        }
        drop(leads);
        self.app.cleanup_disconnected_run(&self.run);
        self.app.queue_changed(&self.run);
    }
}

impl Daemon {
    // Desktop takes its own snapshot before opening a chat. A terminal lead
    // needs its starting commit even when Desktop attaches much later.
    pub(crate) async fn watch_lead(self: &App, run: &str, cwd: &str, desktop: bool) {
        let path = std::path::Path::new(cwd);
        if let Err(error) = self.watch_files(run, "lead", path) {
            eprintln!("heldout: cannot watch Orchestrator files for {run}: {error}");
            let notice = messages::message(
                run,
                "heldout",
                "lead",
                "note",
                "File watching is unavailable for the Orchestrator. The file record may be incomplete.",
            );
            if let Err(error) = self.record(|_| Ok(vec![notice])).await {
                eprintln!("heldout: cannot record file watch notice: {error}");
            }
        }
        if !desktop && let Ok(root) = path.canonicalize() {
            let head = crate::failures::git(cwd, &["rev-parse", "--verify", "HEAD^{commit}"]);
            let base = tokio::time::timeout(Duration::from_secs(1), head)
                .await
                .ok()
                .and_then(Result::ok);
            if let Some(lead) = self.relays.leads.lock().unwrap().get_mut(run) {
                lead.checkout = Some(json!({"path":root,"base":base}));
            }
        }
    }

    // Absolute paths and base commits travel only over the private local socket.
    pub(crate) fn worktrees(&self, run: &str) -> Value {
        let mut trees = self.workers.worktrees(run);
        if let Some(tree) = self
            .relays
            .leads
            .lock()
            .unwrap()
            .get(run)
            .and_then(|l| l.checkout.clone())
        {
            trees.insert("lead".into(), tree);
        } else if let Some(tree) = self.session.checkout(run) {
            trees.insert("lead".into(), tree);
        }
        trees.into()
    }

    // Reserve delivery for the lifetime of the stream body, including replay.
    // Unfiltered telemetry subscribers do not consume any lead's inbox.
    pub(super) fn subscribe_lead(self: &App, run: &str) -> Result<Subscription> {
        let leads = self.relays.leads.lock().unwrap();
        let mut streams = self.relays.streams.lock().unwrap();
        ensure!(
            leads.get(run).is_none_or(|lead| lead.desktop) && streams.insert(run.into()),
            "The Orchestrator already has an inbox consumer."
        );
        Ok(Subscription(self.clone(), run.into()))
    }

    /// The queue pauses without an Orchestrator, so viewers and the dispatcher hear of it.
    pub(crate) fn queue_changed(self: &App, run: &str) {
        let (app, run) = (self.clone(), run.to_owned());
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                if app.has_tasks(&run).await {
                    app.kick();
                    app.publish_queue(&run).await;
                }
            });
        }
    }

    pub(super) fn connected_runs(&self) -> Vec<String> {
        self.relays.leads.lock().unwrap().keys().cloned().collect()
    }

    pub(crate) fn lead_connected(&self, run: &str) -> bool {
        self.relays.leads.lock().unwrap().contains_key(run)
    }

    /// Whether a run has an Orchestrator. The client of an awake session can end after every turn.
    pub(crate) fn led(&self, run: &str) -> bool {
        self.lead_connected(run) || self.session.awake(run)
    }

    pub(crate) fn cleanup_disconnected_run(&self, run: &str) {
        // Keep a reconnect from reusing tmp until the old directory has moved.
        let leads = self.relays.leads.lock().unwrap();
        if !leads.contains_key(run)
            && !self.session.awake(run)
            && self.workers.clear_finished_mailboxes(run)
        {
            self.files.close(run);
            if crate::workspace::valid_run(run)
                && let Ok(root) = crate::workspace::root()
                && let Err(e) = crate::workspace::disconnect(
                    &root.join("runs").join(run),
                    self.stop.is_cancelled(),
                )
            {
                eprintln!("heldout: could not clean up the run directory: {e}");
            }
        }
    }

    pub(crate) fn connect_lead(
        self: &App,
        run: &str,
        desktop: bool,
        pid: i32,
    ) -> Result<Arc<Connection>> {
        ensure!(crate::workspace::valid_run(run), "Invalid run.");
        let mut leads = self.relays.leads.lock().unwrap();
        ensure!(
            !self.workers.runs(pid)?,
            "A worker or its shell cannot register as the Orchestrator. Use the worker's Heldout tools."
        );
        ensure!(
            !leads.contains_key(run),
            "An Orchestrator relay is already connected."
        );
        if !desktop {
            let streams = self.relays.streams.lock().unwrap();
            ensure!(
                !streams.contains(run),
                "A stream already delivers this Orchestrator's inbox."
            );
        }
        crate::workspace::run_dir(run)?;
        let secret = uuid::Uuid::new_v4().to_string();
        let connection = Arc::new(Connection {
            app: self.clone(),
            run: run.into(),
            secret: secret.clone(),
        });
        leads.insert(
            run.into(),
            Lead {
                connection: Arc::downgrade(&connection),
                secret,
                desktop,
                checkout: None,
                wait: None,
            },
        );
        drop(leads);
        self.queue_changed(run);
        Ok(connection)
    }

    pub(super) fn authorize(&self, headers: &mut HeaderMap) -> Result<Option<Arc<Connection>>> {
        headers.remove("x-heldout-desktop");
        let run = header(headers, "x-heldout-run").context("Missing run")?;
        let secret = header(headers, "x-heldout-token").context("Missing relay token")?;
        if let Some(id) = header(headers, "x-heldout-agent") {
            ensure!(
                self.workers.authenticated(run, id, secret),
                "This worker's credentials are no longer valid."
            );
            Ok(None)
        } else {
            let leads = self.relays.leads.lock().unwrap();
            let lead = leads
                .get(run)
                .filter(|lead| lead.secret == secret)
                .context("This Orchestrator relay is no longer registered for this run.")?;
            if lead.desktop {
                headers.insert("x-heldout-desktop", "1".parse().unwrap());
            }
            Ok(Some(
                lead.connection
                    .upgrade()
                    .context("The Orchestrator relay disconnected.")?,
            ))
        }
    }

    pub(super) fn cancel_wait(&self, run: &str, id: &Value) {
        if let Some((request, cancel)) = self
            .relays
            .leads
            .lock()
            .unwrap()
            .get(run)
            .and_then(|lead| lead.wait.as_ref())
            && id == request
        {
            cancel.cancel();
        }
    }

    pub(super) async fn wait_for_lead(
        &self,
        run: &str,
        secret: &str,
        id: &Value,
        args: &Value,
    ) -> Result<Value> {
        struct Waiting<'a>(&'a Relays, &'a str, &'a str);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                if let Some(lead) = self.0.leads.lock().unwrap().get_mut(self.1)
                    && lead.secret == self.2
                {
                    lead.wait = None;
                }
            }
        }

        let cancel = CancellationToken::new();
        {
            let mut leads = self.relays.leads.lock().unwrap();
            let lead = leads
                .get_mut(run)
                .filter(|lead| lead.secret == secret && !lead.desktop)
                .context("Only terminal Orchestrators can wait.")?;
            ensure!(lead.wait.is_none(), "A wait is already in progress.");
            lead.wait = Some((id.clone(), cancel.clone()));
        }
        let _waiting = Waiting(&self.relays, run, secret);
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(json!([])),
            result = self.worker_wait(run, args) => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_preserves_tmp_and_reconnecting_repairs_it() -> Result<()> {
        let pid = std::process::id() as i32;
        let tmp = crate::workspace::root()?.join("runs/restart/tmp");
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let connection = app.connect_lead("restart", false, pid)?;
        std::fs::write(tmp.join("scratch"), "open")?;
        app.shutdown_workers().await;
        drop(connection);
        assert_eq!(std::fs::read_to_string(tmp.join("scratch"))?, "open");
        app.store.close().await?;

        std::fs::remove_dir_all(&tmp)?;
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let connection = app.connect_lead("restart", true, pid)?;
        assert!(tmp.is_dir());
        drop(connection);
        assert!(!tmp.exists());
        app.store.close().await
    }
}
