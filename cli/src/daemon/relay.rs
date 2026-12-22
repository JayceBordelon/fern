//! Lead credentials live for one private IPC connection. Tool calls arrive
//! separately over HTTP. Neither a run name nor a caller-supplied role grants access.
use super::*;
use std::sync::Mutex as Directory;

#[derive(Default)]
pub(super) struct Relays {
    leads: Directory<HashMap<String, Lead>>,
    streams: Directory<HashSet<Option<String>>>,
}

pub(super) struct Subscription(App, Option<String>);

impl Drop for Subscription {
    fn drop(&mut self) {
        self.0.relays.streams.lock().unwrap().remove(&self.1);
    }
}

struct Lead {
    session: String,
    connection: std::sync::Weak<Connection>,
    secret: String,
    desktop: bool,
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
    }
}

impl Daemon {
    // Reserve delivery for the lifetime of the stream body, including replay.
    // Unfiltered telemetry subscribers do not consume any lead's inbox.
    pub(super) fn subscribe_lead(self: &App, run: Option<String>) -> Result<Subscription> {
        let leads = self.relays.leads.lock().unwrap();
        let mut streams = self.relays.streams.lock().unwrap();
        ensure!(
            !leads
                .iter()
                .any(|(id, lead)| !lead.desktop && run.as_ref().is_none_or(|r| r == id))
                && !streams
                    .iter()
                    .any(|id| run.is_none() || id.is_none() || *id == run),
            "The lead already has an inbox consumer."
        );
        streams.insert(run.clone());
        Ok(Subscription(self.clone(), run))
    }

    pub(crate) fn lead_session(&self, run: &str) -> Option<String> {
        self.relays
            .leads
            .lock()
            .unwrap()
            .get(run)
            .map(|l| l.session.clone())
    }

    pub(crate) fn lead_connected(&self, run: &str) -> bool {
        self.relays.leads.lock().unwrap().contains_key(run)
    }

    pub(crate) fn cleanup_disconnected_run(&self, run: &str) {
        if !self.lead_connected(run) && self.workers.clear_finished_mailboxes(run) {
            self.files.close(run);
            if crate::workspace::valid_run(run)
                && let Ok(root) = crate::workspace::root()
                && let Err(e) = crate::workspace::finish(&root.join("runs").join(run))
            {
                eprintln!("fern: could not remove run temporary files: {e}");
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
        let session = self.workers.check_lead(run, pid)?;
        ensure!(
            !leads.contains_key(run),
            "A lead relay is already connected."
        );
        if !desktop {
            let streams = self.relays.streams.lock().unwrap();
            ensure!(
                !streams.contains(&None) && !streams.contains(&Some(run.into())),
                "A stream already delivers this lead's inbox."
            );
        }
        let secret = uuid::Uuid::new_v4().to_string();
        let connection = Arc::new(Connection {
            app: self.clone(),
            run: run.into(),
            secret: secret.clone(),
        });
        leads.insert(
            run.into(),
            Lead {
                session,
                connection: Arc::downgrade(&connection),
                secret,
                desktop,
                wait: None,
            },
        );
        Ok(connection)
    }

    pub(super) fn authorize(&self, headers: &mut HeaderMap) -> Result<Option<Arc<Connection>>> {
        headers.remove("x-fern-desktop");
        let run = header(headers, "x-fern-run").context("Missing run")?;
        let secret = header(headers, "x-fern-token").context("Missing relay token")?;
        if let Some(id) = header(headers, "x-fern-agent") {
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
                .context("This lead relay is no longer registered for this run.")?;
            if lead.desktop {
                headers.insert("x-fern-desktop", "1".parse().unwrap());
            }
            Ok(Some(
                lead.connection
                    .upgrade()
                    .context("The lead relay disconnected.")?,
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
                .context("Only terminal leads can wait.")?;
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
