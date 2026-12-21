//! A mailbox belongs to exactly one process. The worker directory owns its
//! sending end. The monitor owns the reader and always joins its writer.
use super::*;
use crate::daemon::messages::{message, message_text};
use tokio::{io::AsyncWriteExt, process::ChildStdin, sync::mpsc};

const CAPACITY: usize = 32;

#[derive(Clone, Default)]
pub(super) struct Mailbox {
    live: Option<mpsc::Sender<String>>,
    next: Vec<String>,
}

pub(super) struct Input {
    initial: Option<String>,
    live: Option<mpsc::Receiver<String>>,
}

impl Mailbox {
    pub(super) fn open(harness: &str, initial: Option<String>) -> (Self, Input) {
        let (live, reader) = if harness == "claude" {
            let (tx, rx) = mpsc::channel(CAPACITY);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        (
            Self { live, next: vec![] },
            Input {
                initial,
                live: reader,
            },
        )
    }

    fn check(&self) -> Result<()> {
        ensure!(
            self.live
                .as_ref()
                .is_none_or(|tx| tx.is_closed() || tx.capacity() > 0),
            "Worker inbox is full. Try again after it reads a message."
        );
        Ok(())
    }

    fn send(&mut self, text: &str) -> Result<&'static str> {
        if let Some(tx) = &self.live {
            match tx.try_send(text.into()) {
                Ok(()) => return Ok("sent"),
                Err(mpsc::error::TrySendError::Full(_)) => bail!("Worker inbox is full."),
                // The result arrived while the message was being committed.
                Err(mpsc::error::TrySendError::Closed(_)) => {}
            }
        }
        self.next.push(text.into());
        Ok("queued")
    }

    pub(super) fn finish(self, mut unwritten: Vec<String>) -> Vec<String> {
        unwritten.extend(self.next);
        unwritten
    }
}

impl Input {
    /// Close on result even if a client stops reading midway through a write.
    /// Return messages that lost the race to the next turn, in arrival order.
    pub(super) async fn write(
        mut self,
        mut pipe: ChildStdin,
        closed: CancellationToken,
    ) -> Vec<String> {
        let mut writing = None;
        let feed = async {
            if let Some(initial) = self.initial {
                pipe.write_all(initial.as_bytes()).await?;
            }
            if let Some(rx) = self.live.as_mut() {
                while let Some(text) = rx.recv().await {
                    let line = harness::claude_input(&text);
                    writing = Some(text);
                    pipe.write_all(line.as_bytes()).await?;
                    writing = None;
                }
            }
            closed.cancelled().await;
            Ok::<_, std::io::Error>(())
        };
        tokio::select! {
            _ = closed.cancelled() => {},
            _ = feed => {},
        }
        drop(pipe);
        let mut unwritten: Vec<_> = writing.into_iter().collect();
        if let Some(mut rx) = self.live {
            rx.close();
            while let Ok(text) = rx.try_recv() {
                unwritten.push(text);
            }
        }
        unwritten
    }
}

impl Daemon {
    /// The changes lock serializes validation, durable publication and dispatch
    /// against other sends, stops and the transition to a new worker process.
    pub(super) async fn send_worker(self: &Arc<Self>, run: &str, args: &Value) -> Result<Value> {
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
        let ids = if target == "*" {
            self.workers
                .list()
                .into_iter()
                .filter(|w| w["run"] == run)
                .map(|w| w["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        } else {
            vec![target.to_owned()]
        };
        ensure!(!ids.is_empty(), "No workers in this run.");
        let mut ready = Vec::new();
        let mut reports = Vec::new();
        for id in ids {
            match self.can_send(run, &id).await {
                Ok(()) => ready.push(id),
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
        let seq = self.record(|_| Ok(vec![row])).await?;
        for id in ready {
            match self.deliver(run, &id, text, re.is_some()).await {
                Ok(delivery) => reports
                    .push(json!({"worker":id, "status":"working", "delivery":delivery, "seq":seq})),
                Err(e) if target == "*" => {
                    reports.push(json!({"worker":id, "error":e.to_string()}))
                }
                Err(e) => return Err(e),
            }
        }
        if target == "*" {
            Ok(json!({"worker":"*","seq":seq,"workers":reports}))
        } else {
            Ok(reports.pop().unwrap())
        }
    }

    async fn can_send(&self, run: &str, id: &str) -> Result<()> {
        let cwd = self.workers.with(run, id, |w| -> Result<_> {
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
            Ok(Some(w.cwd.clone()))
        })??;
        if let Some(path) = cwd {
            disk::guard(&path).await?;
        }
        Ok(())
    }

    async fn deliver(
        self: &Arc<Self>,
        run: &str,
        id: &str,
        text: &str,
        answer: bool,
    ) -> Result<&'static str> {
        if let Some(result) = self
            .workers
            .with(run, id, |w| w.inbox.as_mut().map(|inbox| inbox.send(text)))?
        {
            return result;
        }
        let w = self.workers.with(run, id, |w| w.clone())?;
        if w.status == "idle" && !answer && !w.captured {
            self.capture_auto(&w, "follow_up", "worker", "incomplete", text)
                .await;
        }
        self.spawn_worker(w, text, "worker.followed_up").await?;
        Ok("resumed")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_backpressure_is_bounded_and_a_closed_writer_queues_the_next_turn() {
        let (mut mailbox, input) = Mailbox::open("claude", None);
        for _ in 0..32 {
            assert_eq!(mailbox.send("text").unwrap(), "sent");
        }
        assert!(mailbox.check().is_err());
        assert!(mailbox.send("overflow").is_err());
        drop(input);
        assert_eq!(mailbox.send("next").unwrap(), "queued");
        assert_eq!(mailbox.finish(vec![]), ["next"]);
    }
}
