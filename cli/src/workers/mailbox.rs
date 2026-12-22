//! A mailbox belongs to exactly one process. The worker directory owns its
//! sending end. The monitor owns the reader and always joins its writer.
use super::*;
use crate::daemon::messages::{message, message_text};
use std::collections::VecDeque;
use tokio::{io::AsyncWriteExt, process::ChildStdin, sync::mpsc};

const CAPACITY: usize = 32;

#[derive(Clone)]
pub(super) struct Delivery {
    pub seq: i64,
    pub text: String,
}

#[derive(Clone, Default)]
pub(super) struct Mailbox {
    live: Option<mpsc::Sender<String>>,
    // A resume may combine several messages in its first input record.
    initial: Option<usize>,
    pending: VecDeque<Delivery>,
}

pub(super) struct Input {
    initial: String,
    live: Option<mpsc::Receiver<String>>,
    eof: bool,
}

impl Mailbox {
    pub(super) fn open(harness: &str, initial: String, batch: &[Delivery]) -> (Self, Input) {
        let (live, reader) = if harness == "claude" {
            let (tx, rx) = mpsc::channel(CAPACITY);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        (
            Self {
                live,
                initial: Some(batch.len()),
                pending: batch.iter().cloned().collect(),
            },
            Input {
                initial,
                live: reader,
                eof: harness == "codex",
            },
        )
    }

    fn check(&self) -> Result<()> {
        ensure!(
            self.pending.len() < CAPACITY,
            "Worker inbox is full. Try again after it reads a message."
        );
        Ok(())
    }

    fn send(&mut self, item: Delivery) -> Result<&'static str> {
        if self.pending.iter().any(|pending| pending.seq == item.seq) {
            return Ok("pending");
        }
        self.check()?;
        let mut state = "queued";
        if let Some(tx) = &self.live {
            match tx.try_send(item.text.clone()) {
                Ok(()) => state = "pending",
                Err(mpsc::error::TrySendError::Full(_)) => bail!("Worker inbox is full."),
                Err(mpsc::error::TrySendError::Closed(_)) => self.live = None,
            }
        }
        self.pending.push_back(item);
        Ok(state)
    }

    pub(super) fn has_initial(&self) -> bool {
        self.initial.is_some()
    }

    pub(super) fn unconfirmed_resume(&self) -> bool {
        self.initial.is_some_and(|count| count > 0)
    }

    pub(super) fn pending(&self) -> impl Iterator<Item = i64> + '_ {
        self.pending.iter().map(|d| d.seq)
    }

    pub(super) fn finish(self) -> Vec<Delivery> {
        self.pending.into()
    }

    // Seal under the worker directory lock. A later sender must queue a resume.
    pub(super) fn seal_if_answered(&mut self) -> bool {
        if self.initial.is_some() || !self.pending.is_empty() {
            return false;
        }
        self.live = None;
        true
    }
}

impl Worker {
    /// Streaming Claude acknowledges the initial record and then each message
    /// in FIFO order. Codex and agy take only the initial record per process.
    pub(super) fn received(&mut self) {
        let inbox = self.inbox.as_mut().unwrap();
        let count = inbox.initial.take().unwrap_or(1);
        for item in inbox.pending.drain(..count.min(inbox.pending.len())) {
            self.delivered_seq = Some(item.seq);
        }
    }
}

impl Input {
    pub(super) async fn write(
        mut self,
        mut pipe: ChildStdin,
        closed: CancellationToken,
    ) -> std::io::Result<()> {
        let feed = async {
            pipe.write_all(self.initial.as_bytes()).await?;
            if let Some(rx) = self.live.as_mut() {
                while let Some(text) = rx.recv().await {
                    pipe.write_all(harness::claude_input(&text).as_bytes())
                        .await?;
                }
            } else if !self.eof {
                closed.cancelled().await;
            }
            Ok(())
        };
        tokio::select! {
            _ = closed.cancelled() => Ok(()),
            result = feed => result,
        }
    }
}

impl Daemon {
    pub(crate) async fn ask_lead(&self, run: &str, id: &str, text: &str) -> Result<Value> {
        // Serialize the question with process exit and an immediate reply.
        let _guard = self.workers.changes.lock().await;
        ensure!(
            self.workers.running(run, id),
            "Only a running worker can contact the lead."
        );
        let mut row = message(run, id, "lead", "question", text);
        let queued = self.workers.with(run, id, |w| w.harness() != "claude")?;
        if queued {
            row["resume"] = json!([self.workers.with(run, id, |w| w.resume_info())?]);
        }
        let seq = self
            .record(|_| Ok(vec![row]))
            .await?
            .context("Missing question sequence")?;
        if !queued {
            return Ok(json!({"seq":seq}));
        }
        self.workers.with(run, id, |w| w.question = Some(seq))?;
        self.signal(
            run,
            id,
            "worker_state",
            &json!({"state":"waiting","reason":"Waiting for the lead's answer"}),
        )
        .await?;
        Ok(format!("Question #{seq} sent. End your turn now. Fern will resume this session with the lead's answer.").into())
    }

    pub(super) async fn end_waiting(
        &self,
        w: &Worker,
        status: &'static str,
        text: &str,
    ) -> Result<()> {
        let mut row = message(&w.run, &w.id, "lead", "done", text);
        row["msg"]["status"] = status.into();
        self.record(|i| {
            let mut rows = i.worker_end(
                &w.run,
                &w.id,
                source(w.harness()),
                Some("unknown"),
                now_ms(),
            );
            rows.push(row);
            Ok(rows)
        })
        .await?;
        self.workers.with(&w.run, &w.id, |item| {
            item.status = status;
            item.question = None;
            item.output.error = Some(text.to_owned());
        })
    }

    /// The changes lock serializes validation, durable publication and dispatch
    /// against other sends, stops and the transition to a new worker process.
    pub(crate) async fn send_worker(
        self: &Arc<Self>,
        run: &str,
        args: &Value,
        user: bool,
    ) -> Result<Value> {
        let _guard = self.workers.changes.lock().await;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        let target = args["worker"].as_str().context("Name a worker or *.")?;
        let text = message_text(&args["message"])?;
        let re = args
            .get("re")
            .map(|v| {
                v.as_i64()
                    .filter(|&n| n > 0)
                    .context("Set re to the sequence number of a question.")
            })
            .transpose()?;
        if user {
            ensure!(
                target != "*" && re.is_some(),
                "Answer one worker's question."
            );
        }
        if let Some(seq) = re {
            self.store
                .validate_reply(run.into(), target.into(), seq)
                .await?;
        }
        let ids = if target == "*" {
            self.workers
                .list()
                .into_iter()
                .filter(|w| {
                    w["run"] == run
                        && (matches!(w["status"].as_str(), Some("waiting" | "idle"))
                            || (w["status"] == "working" && w["pid"].is_number()))
                })
                .map(|w| w["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        } else {
            vec![target.to_owned()]
        };
        ensure!(!ids.is_empty(), "No available workers in this run.");
        let mut ready = Vec::new();
        let mut reports = Vec::new();
        for id in ids {
            match self.reserve_delivery(run, &id, text).await {
                Ok(launch) => ready.push((id, launch)),
                Err(e) if target == "*" => {
                    reports.push(json!({"worker":id, "error":e.to_string()}))
                }
                Err(e) => return Err(e),
            }
        }
        ensure!(
            !ready.is_empty(),
            "No workers can receive the message. {reports:?}"
        );
        let kind = if re.is_some() { "answer" } else { "note" };
        let mut row = message(run, "lead", target, kind, text);
        row["msg"]["re"] = re.into();
        if user {
            row["msg"]["by"] = "user".into();
        }
        row["resume"] = ready
            .iter()
            .map(|(id, _)| self.workers.with(run, id, |w| w.resume_info()))
            .collect::<Result<Vec<_>>>()?
            .into();
        let seq = self
            .record(|_| Ok(vec![row]))
            .await?
            .context("Missing message sequence")?;
        for (id, launch) in ready {
            match self
                .deliver(
                    run,
                    &id,
                    launch,
                    Delivery {
                        seq,
                        text: text.into(),
                    },
                )
                .await
            {
                Ok(delivery) => reports
                    .push(json!({"worker":id, "status":"working", "delivery":delivery, "seq":seq})),
                Err(e) => {
                    // The lead gets an explicit rejection. Do not retry it on reconnect.
                    self.store
                        .reject_delivery(run.into(), id.clone(), seq)
                        .await?;
                    if target != "*" {
                        return Err(e);
                    }
                    reports.push(json!({"worker":id, "error":e.to_string()}))
                }
            }
        }
        if target == "*" {
            Ok(json!({"worker":"*","seq":seq,"workers":reports}))
        } else {
            Ok(reports.pop().unwrap())
        }
    }

    // Reserve a mailbox slot or open the resume process before freezing
    // the recipient list. Input waits until the message is durable.
    async fn reserve_delivery(&self, run: &str, id: &str, text: &str) -> Result<Option<Launch>> {
        let resume = self.workers.with(run, id, |w| -> Result<_> {
            if let Some(inbox) = &w.inbox {
                ensure!(!w.cancel.is_cancelled(), "{id} is stopping.");
                inbox.check()?;
                return Ok(None);
            }
            ensure!(!w.committing, "{id} is committing.");
            ensure!(
                w.output.session.is_some(),
                "{id} never started a session, so there is nothing to resume."
            );
            Ok(Some(w.clone()))
        })??;
        match resume {
            Some(w) => self.launch(&w, text).await.map(Some),
            None => Ok(None),
        }
    }

    async fn deliver(
        self: &Arc<Self>,
        run: &str,
        id: &str,
        launch: Option<Launch>,
        item: Delivery,
    ) -> Result<&'static str> {
        if let Some(launch) = launch {
            let w = self.workers.with(run, id, |w| w.clone())?;
            self.activate(w, launch, "worker.followed_up", &[item])
                .await?;
            return Ok("resumed");
        }
        self.workers.with(run, id, |w| {
            if w.delivered_seq.is_some_and(|seq| seq >= item.seq) {
                return Ok("delivered");
            }
            w.inbox.as_mut().context("Worker inbox closed.")?.send(item)
        })?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_backpressure_is_bounded_and_a_closed_writer_queues_the_next_turn() {
        let (mut mailbox, input) = Mailbox::open("claude", String::new(), &[]);
        let delivery = |seq| Delivery {
            seq,
            text: "text".into(),
        };
        for n in 1..=32 {
            assert_eq!(mailbox.send(delivery(n)).unwrap(), "pending");
        }
        assert_eq!(mailbox.send(delivery(1)).unwrap(), "pending");
        assert!(mailbox.send(delivery(33)).is_err());
        assert!(!mailbox.seal_if_answered());
        assert_eq!(mailbox.finish().len(), 32);
        drop(input);
        let (mut mailbox, input) = Mailbox::open("claude", String::new(), &[]);
        drop(input);
        assert_eq!(mailbox.send(delivery(1)).unwrap(), "queued");
        assert_eq!(mailbox.finish()[0].seq, 1);
    }

    #[tokio::test]
    async fn desktop_replies_are_private_and_keep_the_question_and_author() -> Result<()> {
        use crate::{daemon, local, store::Store};
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let listener = local::listen(&crate::state_dir())?;
        let ipc = tokio::spawn(local::serve(listener, app.clone()));
        let worker = Worker {
            id: "w1".into(),
            run: "r".into(),
            status: "working",
            inbox: Some(Mailbox::default()),
            ..Default::default()
        };
        app.workers.all.lock().unwrap().insert("w1".into(), worker);
        let re = app
            .record(|_| Ok(vec![message("r", "w1", "lead", "question", "Keep it?")]))
            .await?
            .unwrap();
        let args = json!({"worker":"w1","message":"Yes","re":re});
        let http = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}/mcp", http.local_addr()?);
        let server = tokio::spawn(axum::serve(http, daemon::routes(app.clone())).into_future());
        let denied = crate::client().post(url).header("x-fern-run","r")
            .json(&json!({"id":1,"method":"tools/call","params":{"name":"worker_send","arguments":args}}))
            .send().await?;
        assert_eq!(denied.status(), 403);
        server.abort();

        let mut request = args;
        request["run"] = "r".into();
        for (field, value) in [
            ("run", json!("other")),
            ("worker", json!("*")),
            ("re", Value::Null),
            ("re", json!(re + 1)),
        ] {
            let mut bad = request.clone();
            bad[field] = value;
            assert!(local::request("reply", bad).await.is_err());
        }
        let reply = local::request("reply", request).await?;
        let rows = app.store.worker_pending("r".into()).await?;
        assert_eq!(rows.len(), 1);
        let msg = &rows[0].1;
        assert_eq!(msg["seq"], reply["seq"]);
        assert_eq!(msg["by"], "user");
        assert_eq!(msg["from"], "lead");
        assert_eq!(msg["re"], re);
        assert_eq!(msg["text"], "Yes");
        assert_eq!(
            app.workers.with("r", "w1", |w| w
                .inbox
                .as_ref()
                .unwrap()
                .pending()
                .collect::<Vec<_>>())?,
            [msg["seq"].as_i64().unwrap()]
        );
        ipc.abort();
        app.store.close().await
    }

    #[tokio::test]
    async fn disconnect_clears_leftovers_once_the_last_worker_finishes() -> Result<()> {
        use crate::{local, store::Store};
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let listener = local::listen(&crate::state_dir())?;
        let server = tokio::spawn(local::serve(listener, app.clone()));
        for disconnect_first in [false, true] {
            let (relay, _) = local::lead("r", false).await?;
            let leftover = Worker {
                id: "w1".into(),
                run: "r".into(),
                status: "idle",
                inbox: Some(Mailbox::default()),
                ..Default::default()
            };
            app.workers
                .all
                .lock()
                .unwrap()
                .insert("w1".into(), leftover);
            if disconnect_first {
                let active = Worker {
                    id: "w2".into(),
                    run: "r".into(),
                    status: "working",
                    inbox: Some(Mailbox::default()),
                    ..Default::default()
                };
                app.workers.all.lock().unwrap().insert("w2".into(), active);
            }
            app.cleanup_disconnected_run("r");
            assert!(app.workers.mailbox_count() > 0);
            drop(relay);
            timeout(Duration::from_secs(2), async {
                while app.lead_connected("r") {
                    tokio::task::yield_now().await
                }
            })
            .await?;
            if disconnect_first {
                assert_eq!(app.workers.mailbox_count(), 2);
                app.workers.with("r", "w2", |w| w.status = "idle")?;
                app.cleanup_disconnected_run("r");
            }
            assert_eq!(app.workers.mailbox_count(), 0);
        }
        server.abort();
        app.store.close().await
    }
}
