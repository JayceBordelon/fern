//! A mailbox belongs to exactly one process. The worker directory owns its
//! sending end. The monitor owns the reader and always joins its writer.
use super::*;
use crate::{
    daemon::messages::{message, message_text},
    store::messages::{Question, sender},
};
use std::collections::VecDeque;
use tokio::{io::AsyncWriteExt, process::ChildStdin, sync::mpsc};

const CAPACITY: usize = 32;

#[derive(Clone)]
pub(super) struct Delivery {
    pub seq: i64,
    pub text: String,
    pub answer: bool,
}

impl Delivery {
    // Use the same format for live input, resumed batches and crash recovery.
    pub(super) fn from_message(msg: &Value) -> Self {
        let seq = msg["seq"].as_i64().unwrap();
        let body = text(&msg["text"]);
        let from = sender(msg);
        let kind = text(&msg["kind"]);
        let reply = match kind {
            "question" => crate::prompts::fill(
                include_str!("../../../prompts/reply-question.txt"),
                &[("HELDOUT_FROM", from), ("HELDOUT_SEQ", &seq.to_string())],
            ),
            // The asker knows an escalated question by its first number.
            "answer" => crate::prompts::fill(
                include_str!("../../../prompts/reply-answer.txt"),
                &[(
                    "HELDOUT_RE",
                    &msg["asked"]
                        .as_i64()
                        .or(msg["re"].as_i64())
                        .unwrap_or_default()
                        .to_string(),
                )],
            ),
            // A child's final reply goes to the agent that queued it.
            "done" if msg["parent"] == true => format!(
                "\n{}",
                include_str!("../../../prompts/reply-done.txt").trim_end()
            ),
            _ => String::new(),
        };
        let body = match kind == "done" && msg["parent"] == true {
            true => crate::tasks::cut(body.to_owned(), crate::tasks::MAX_RESULT),
            false => body.to_owned(),
        };
        Self {
            seq,
            answer: kind == "answer",
            text: format!("[{kind} #{seq} from {from}]{reply}\n{body}"),
        }
    }

    pub(super) fn join(items: &[Self]) -> String {
        items
            .iter()
            .map(|d| d.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

/// Message numbers as people read them.
pub(super) fn numbers(seqs: &[i64]) -> String {
    let named: Vec<_> = seqs.iter().map(|seq| format!("#{seq}")).collect();
    named.join(", ")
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

    pub(super) fn send(&mut self, item: Delivery) -> Result<&'static str> {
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

    pub(super) fn unread(&self) -> impl Iterator<Item = &Delivery> {
        self.pending.iter()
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
        self.output.answered = false;
        let inbox = self.inbox.as_mut().unwrap();
        let count = inbox.initial.take().unwrap_or(1);
        for item in inbox.pending.drain(..count.min(inbox.pending.len())) {
            self.delivered_seq = Some(item.seq);
            self.unanswered.push(item.seq);
        }
    }

    /// Whether a turn that ends with `unread` mail ended to wait for an answer. Such a turn is not
    /// the result of what the agent read.
    pub(super) fn asks<'a>(&self, unread: impl IntoIterator<Item = &'a Delivery>) -> bool {
        !self.questions.is_empty() || unread.into_iter().any(|item| item.answer)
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

enum Reservation {
    Live,
    Hold,
    Wake(Waking),
}

/// How a message went. It has to be waited for only when an agent starts for it.
type Handed = futures_util::future::BoxFuture<'static, Result<&'static str>>;

impl Daemon {
    pub(crate) async fn ask_lead(&self, run: &str, id: &str, text: &str) -> Result<Value> {
        // Serialize the question with process exit and an immediate reply.
        let _guard = self.workers.changes.lock().await;
        ensure!(
            self.workers.running(run, id),
            "Only a running worker can contact the Orchestrator."
        );
        let mut row = message(run, id, "lead", "question", text);
        row["resume"] = json!([self.workers.with(run, id, |w| w.resume_info())?]);
        let seq = self
            .record(|_| Ok(vec![row]))
            .await?
            .context("Missing question sequence")?;
        self.workers.with(run, id, |w| w.questions.push(seq))?;
        self.wait_for_answer(run, id, seq, "the Orchestrator", json!({"seq":seq}))
            .await
    }

    async fn wait_for_answer(
        &self,
        run: &str,
        id: &str,
        seq: i64,
        recipient: &str,
        receipt: Value,
    ) -> Result<Value> {
        let ends = self.workers.with(run, id, |w| {
            w.asking = w.harness() != "claude" && w.questions.contains(&seq);
            w.asking
        })?;
        if !ends {
            return Ok(receipt);
        }
        self.signal(
            run,
            id,
            "worker_state",
            &json!({"state":"waiting","reason":format!("Waiting for {recipient}'s answer")}),
        )
        .await?;
        Ok(crate::prompts::fill(
            include_str!("../../../prompts/question-sent.txt"),
            &[
                ("HELDOUT_SEQ", &seq.to_string()),
                ("HELDOUT_RECIPIENT", recipient),
            ],
        )
        .into())
    }

    pub(crate) async fn tell_worker(
        self: &Arc<Self>,
        run: &str,
        id: &str,
        args: &Value,
    ) -> Result<Value> {
        let to = args["to"]
            .as_str()
            .filter(|to| !matches!(*to, "lead" | "*" | "") && *to != id)
            .context("Choose another worker in this run.")?;
        let kind = args["kind"]
            .as_str()
            .filter(|k| matches!(*k, "note" | "question" | "answer"))
            .context("Use note, question or answer.")?;
        let body = message_text(&args["text"])?;
        let _guard = self.workers.changes.lock().await;
        ensure!(
            self.workers.running(run, id),
            "Only a running worker can use tell_worker."
        );
        let mut row = message(run, id, to, kind, body);
        let answers = if kind == "answer" {
            let re = args["re"]
                .as_i64()
                .filter(|&n| n > 0)
                .context("Set re to the question sequence.")?;
            Some(self.answer_to(run, id, to, re, &mut row).await?)
        } else {
            ensure!(args.get("re").is_none(), "Use re only with an answer.");
            None
        };
        // Parent and child talk directly, without a copy for the Orchestrator or a peer limit.
        if self.workers.child_of(run, to, id) || self.workers.child_of(run, id, to) {
            row["msg"]["parent"] = true.into();
        } else {
            self.store.check_peer(row["msg"].clone()).await?;
        }
        let mut recipients = vec![self.workers.with(run, to, |w| w.resume_info())?];
        if kind == "question" {
            recipients.push(self.workers.with(run, id, |w| w.resume_info())?);
        }
        row["resume"] = recipients.into();
        self.follow_up(run, to, id, body, true).await?;
        let must = kind == "answer" || row["msg"]["parent"] == true;
        let slot = self.reserve_delivery(run, to, true, must)?;
        let mut msg = row["msg"].clone();
        let seq = self
            .record(|_| Ok(vec![row]))
            .await?
            .context("Missing message sequence")?;
        msg["seq"] = seq.into();
        if kind == "question" {
            // The answer can be here before the agent that has to start for it is seen to run.
            self.workers.with(run, id, |w| w.questions.push(seq))?;
        }
        let item = Delivery::from_message(&msg);
        let handed = self.deliver(run, to, slot, item, answers).await;
        drop(_guard);
        let delivery = match handed.await {
            Ok(delivery) => delivery,
            Err(e) => {
                if kind == "question" {
                    self.workers
                        .with(run, id, |w| w.questions.retain(|&q| q != seq))?;
                    self.take_back(run, id, seq).await?;
                }
                return Err(e);
            }
        };
        let receipt = json!({"seq":seq,"delivery":delivery});
        if kind == "question" {
            return self.wait_for_answer(run, id, seq, to, receipt).await;
        }
        Ok(receipt)
    }

    /// Makes `row` the answer to a question that `from` may still answer.
    async fn answer_to(
        &self,
        run: &str,
        from: &str,
        to: &str,
        re: i64,
        row: &mut Value,
    ) -> Result<Question> {
        let question = self
            .store
            .question(run.into(), from.into(), to.into(), re)
            .await?;
        row["msg"]["re"] = question.re.into();
        if question.asked != question.re {
            row["msg"]["asked"] = question.asked.into();
        }
        Ok(question)
    }

    /// Closes all that an agent asked, because no answer can change its result any more.
    pub(crate) async fn close_questions(&self, run: &str, id: &str) -> Result<()> {
        let closed = self.store.close_questions(run.into(), id.into()).await?;
        self.workers.with(run, id, |w| w.questions.clear())?;
        for row in closed {
            self.publish_row(row).await;
        }
        Ok(())
    }

    /// Records that a message never reached `id`, and tells viewers.
    async fn take_back(&self, run: &str, id: &str, seq: i64) -> Result<()> {
        let rows = self
            .store
            .reject_delivery(run.into(), id.into(), seq, now_ms())
            .await?;
        for row in rows {
            self.publish_row(row).await;
        }
        Ok(())
    }

    pub(crate) async fn escalate_questions(&self, now: i64) -> Result<()> {
        let _guard = self.workers.changes.lock().await;
        let due = self.store.due_questions(now).await?;
        if due.is_empty() {
            return Ok(());
        }
        self.record(|_| {
            Ok(due
                .iter()
                .map(|q| {
                    let body = crate::prompts::fill(
                        include_str!("../../../prompts/nudge-no-answer.txt"),
                        &[
                            ("HELDOUT_TO", text(&q["to"])),
                            ("HELDOUT_SEQ", &q["seq"].to_string()),
                            ("HELDOUT_TEXT", text(&q["text"])),
                        ],
                    );
                    let mut row =
                        message(text(&q["run"]), text(&q["from"]), "lead", "question", &body);
                    row["msg"]["escalated_from"] = q["seq"].clone();
                    row
                })
                .collect())
        })
        .await?;
        Ok(())
    }

    /// Ends an agent without a process. One that a restart `interrupted` looks stopped to everyone,
    /// but its session stays, so a message can still let it go on.
    pub(super) async fn end_waiting(
        self: &Arc<Self>,
        w: &Worker,
        status: &'static str,
        why: &str,
    ) -> Result<()> {
        let mut text = why.to_owned();
        for item in &w.held {
            text.push_str(&format!("\nUndelivered {}", item.text));
        }
        let text = text.as_str();
        let session = w.output.session.is_some();
        let mut settled = self
            .settle(
                &w.run,
                &w.id,
                status,
                if session { text } else { "" },
                session,
            )
            .await?;
        let interrupted = status == "interrupted";
        let status = if interrupted { "stopped" } else { status };
        // A parked agent that fails has nobody left to wait for.
        let row = if settled.requeued {
            (!w.held.is_empty()).then(|| lost_mail(w, text))
        } else {
            // A restart ends the parent as well, so it would never read about this mail.
            let mail = !w.held.is_empty() || !w.unanswered.is_empty();
            let reply = settled.explain(w.task_id.as_deref(), Some(why), text.to_owned());
            let mut row = self.result_row(w, status, &reply, interrupted && mail);
            if interrupted && session {
                row["msg"]["interrupted"] = true.into();
            }
            Some(row)
        };
        let code = match status {
            "stopped" => "cancelled",
            _ => failure_code(why),
        };
        let notes = std::mem::take(&mut settled.notes);
        let seq = self
            .record_with(std::mem::take(&mut settled.rows), |i| {
                let mut rows = notes;
                rows.extend(i.worker_end(&w.run, &w.id, source(w.harness()), Some(code), now_ms()));
                rows.extend(row.clone());
                Ok(rows)
            })
            .await?;
        let programs = self.workers.with(&w.run, &w.id, |item| {
            item.status = status;
            item.questions.clear();
            item.held.clear();
            item.parked = false;
            item.output.error = Some(text.to_owned());
            // Its client was not running, so this is no failure of its model.
            item.failure_record = FailureRecord::Automatic;
            item.leftover()
        })?;
        tokio::spawn(programs.end());
        if let (Some(seq), Some(row)) = (seq, row) {
            self.hand_to_creator(w, row, seq).await;
        }
        self.halt_orphans(&w.run, settled.orphans);
        self.kick();
        Ok(())
    }

    /// The changes lock serializes validation, durable publication and delivery
    /// against other sends, stops and the transition to a new worker process.
    pub(crate) async fn send_worker(self: &Arc<Self>, run: &str, args: &Value) -> Result<Value> {
        let _guard = self.workers.changes.lock().await;
        ensure!(!self.stop.is_cancelled(), "The daemon is stopping.");
        let target = args["worker"].as_str().context("Name a worker or *.")?;
        let text = message_text(&args["message"])?;
        let wake = args
            .get("wake")
            .map(|v| v.as_bool().context("Set wake to true or false."))
            .transpose()?
            .unwrap_or(true);
        let re = args
            .get("re")
            .map(|v| {
                v.as_i64()
                    .filter(|&n| n > 0)
                    .context("Set re to the sequence number of a question.")
            })
            .transpose()?;
        ensure!(
            target != "*" || re.is_none(),
            "Answer one worker's question, not everyone."
        );
        ensure!(
            wake || re.is_none(),
            "An answer always wakes its worker. Leave out wake."
        );
        let kind = if re.is_some() { "answer" } else { "note" };
        let mut row = message(run, "lead", target, kind, text);
        let mut answers = match re {
            Some(re) => Some(self.answer_to(run, LEAD, target, re, &mut row).await?),
            None => None,
        };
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
            // A held message starts no turn, so the work stays as it is.
            let slot = match self.follow_up(run, &id, LEAD, text, wake).await {
                Ok(_) if target == "*" && wake && self.accepted(run, &id).await? => Err(
                    anyhow::anyhow!("Its work is accepted. Write to it alone if it should go on."),
                ),
                Ok(Some(_)) if target == "*" => Err(anyhow::anyhow!(
                    "Its work failed. Write to it alone to send the work back."
                )),
                Ok(open) => {
                    if let Some(open) = open {
                        row["msg"]["text"] = format!("{text}\n\n{open}").into();
                    }
                    self.reserve_delivery(run, &id, wake, re.is_some())
                }
                Err(e) => Err(e),
            };
            match slot {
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
        row["resume"] = ready
            .iter()
            .map(|(id, slot)| {
                self.workers.with(run, id, |w| {
                    let mut info = w.resume_info();
                    if matches!(slot, Reservation::Hold) {
                        info["held"] = true.into();
                    }
                    info
                })
            })
            .collect::<Result<Vec<_>>>()?
            .into();
        let mut msg = row["msg"].clone();
        let seq = self
            .record(|_| Ok(vec![row]))
            .await?
            .context("Missing message sequence")?;
        msg["seq"] = seq.into();
        let item = Delivery::from_message(&msg);
        let mut handed = Vec::new();
        for (id, slot) in ready {
            let status = match slot {
                Reservation::Hold => self.workers.with(run, &id, |w| w.status)?,
                _ => "working",
            };
            let sent = self.deliver(run, &id, slot, item.clone(), answers.take());
            handed.push((id.clone(), status, sent.await));
        }
        drop(_guard);
        for (id, status, sent) in handed {
            match sent.await {
                Ok(delivery) => {
                    let mut report =
                        json!({"worker":id, "status":status, "delivery":delivery, "seq":seq});
                    self.name_open_questions(run, &id, &mut report).await?;
                    reports.push(report)
                }
                Err(e) if target != "*" => return Err(e),
                Err(e) => reports.push(json!({"worker":id, "error":e.to_string()})),
            }
        }
        if target == "*" {
            Ok(json!({"worker":"*","seq":seq,"workers":reports}))
        } else {
            Ok(reports.pop().unwrap())
        }
    }

    /// Says what a worker still waits to hear from the Orchestrator.
    async fn name_open_questions(&self, run: &str, id: &str, report: &mut Value) -> Result<()> {
        let open = self.workers.open_questions(run, id);
        if open.is_empty() {
            return Ok(());
        }
        let open = self.store.asked_lead(run.into(), id.into(), open).await?;
        if let Some(oldest) = open.first() {
            report["next"] = format!(
                "{id} still waits for your answer to question #{oldest}. Call worker_send with re {oldest}."
            )
            .into();
            report["open_questions"] = json!(open);
        }
        Ok(())
    }

    /// Reserves a place in a mailbox, or the slot of an agent that has to start for the message, before
    /// the recipient list is final. What `must` arrive does not wait for a free slot, so agents that
    /// wait for each other cannot deadlock.
    fn reserve_delivery(
        self: &Arc<Self>,
        run: &str,
        id: &str,
        wake: bool,
        must: bool,
    ) -> Result<Reservation> {
        let hold = self.workers.with(run, id, |w| -> Result<_> {
            if let Some(inbox) = &w.inbox {
                ensure!(!w.cancel.is_cancelled(), "{id} is stopping.");
                inbox.check()?;
                return Ok(None);
            }
            ensure!(!w.committing, "{id} is committing.");
            ensure!(
                !w.unsaved,
                "{id} has ended, but that could not be saved yet. Write again in a moment."
            );
            ensure!(
                w.output.session.is_some(),
                "{id} never started a session, so there is nothing to resume."
            );
            ensure!(
                harness::installed(w.harness()),
                "{} is no longer installed.",
                w.harness()
            );
            let hold = w.starting || !wake && matches!(w.status, "idle" | "waiting");
            ensure!(
                !hold || w.held.len() < CAPACITY,
                "Worker inbox is full. Wake the worker first."
            );
            Ok(Some(hold))
        })??;
        match hold {
            None => self.has_folder(run, id).map(|()| Reservation::Live),
            Some(true) => Ok(Reservation::Hold),
            Some(false) => {
                ensure!(
                    must || !self.workers.full(run, &limits()),
                    "As many agents work at once as the limit allows, so {id} cannot start now. Write again when one of them has ended."
                );
                self.waking(run, id).map(Reservation::Wake)
            }
        }
    }

    /// Hands over a stored message, or takes it back so that nobody repeats it. Only an answer that
    /// was handed over `closes` its question. The caller holds the changes lock, but not while it
    /// waits for what this returns.
    async fn deliver(
        self: &Arc<Self>,
        run: &str,
        id: &str,
        slot: Reservation,
        item: Delivery,
        closes: Option<Question>,
    ) -> Handed {
        let seq = item.seq;
        let closes = closes.map(|question| question.asked);
        let (waking, hold) = match slot {
            Reservation::Wake(waking) => (Some(waking), false),
            slot => (None, matches!(slot, Reservation::Hold)),
        };
        let sent = self.workers.with(run, id, |w| {
            let sent = match &mut w.inbox {
                Some(_) if w.delivered_seq.is_some_and(|read| read >= seq) => "delivered",
                Some(inbox) => inbox.send(item)?,
                None => {
                    w.held.push(item);
                    "queued"
                }
            };
            if waking.is_none() {
                w.questions.retain(|&q| Some(q) != closes);
            }
            anyhow::Ok(sent)
        });
        if let Some(waking) = waking {
            // Whoever wrote may hang up. The agent starts all the same.
            let app = self.clone();
            let woken = tokio::spawn(async move {
                let woken = app.clone().wake(waking, seq, closes).await;
                if woken.is_err() {
                    // Its slot is free again.
                    app.kick();
                }
                woken
            });
            return Box::pin(async move { woken.await?.map(|()| "resumed") });
        }
        let sent = match sent.and_then(|sent| sent) {
            Err(e) => Err(self.take_back(run, id, seq).await.err().unwrap_or(e)),
            // It keeps its folder from now on, so it gets one that is gone back.
            Ok(_) if hold && self.has_folder(run, id).is_err() => {
                let (app, run, id) = (self.clone(), run.to_owned(), id.to_owned());
                let kept = tokio::spawn(async move {
                    match app.bring_folder(&run, &id, &app.stop).await {
                        Ok(()) => Ok("queued"),
                        Err(e) => app.refuse(&run, &id, seq, e).await,
                    }
                });
                return Box::pin(async move { kept.await? });
            }
            sent => sent,
        };
        Box::pin(std::future::ready(sent))
    }

    /// Takes back a message that an agent holds, because of this error.
    async fn refuse<T>(&self, run: &str, id: &str, seq: i64, e: anyhow::Error) -> Result<T> {
        let _guard = self.workers.changes.lock().await;
        self.workers
            .with(run, id, |w| w.held.retain(|item| item.seq != seq))?;
        self.take_back(run, id, seq).await?;
        Err(e)
    }

    /// Starts the next turn of an agent for the message `seq`, which it already holds.
    async fn wake(self: Arc<Self>, waking: Waking, seq: i64, closes: Option<i64>) -> Result<()> {
        let (run, id) = (&waking.run, &waking.id);
        let Err(e) = self.next_turn(&waking, None, closes).await else {
            return Ok(());
        };
        let later = |w: &mut Worker| w.held.iter().any(|item| item.seq > seq);
        if self.workers.with(run, id, later)? && !waking.stop.is_cancelled() {
            // Whoever wrote these was told that they would be read now.
            let why =
                format!("{id} could not resume, so later messages wait for its next turn. {e}");
            let note = message(run, "heldout", LEAD, "note", &why);
            self.record(|_| Ok(vec![note])).await?;
        }
        self.refuse(run, id, seq, e).await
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
            answer: false,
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
    async fn a_new_lead_can_reconnect_but_worker_shells_cannot_register() -> Result<()> {
        use crate::{local, store::Store};
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let listener = local::listen(&crate::state_dir())?;
        let server = tokio::spawn(local::serve(listener, app.clone()));
        let pid = std::process::id() as i32;
        let connection = app.connect_lead("owned", false, pid)?;
        let old_token = connection.secret.clone();
        let error = local::lead("owned", None).await.err().unwrap();
        assert!(error.to_string().contains("Orchestrator"), "{error}");
        assert!(error.to_string().contains("already connected"), "{error}");
        let mut child = tokio::process::Command::new("/bin/sleep")
            .arg("30")
            .env_remove("HELDOUT_WORKER_TOKEN")
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?;
        let peer = child.id().unwrap() as i32;
        app.workers.insert_test(Worker {
            id: "w1".into(),
            run: "owned".into(),
            status: "waiting",
            ..Default::default()
        });
        drop(connection);
        let replacement = app.connect_lead("owned", true, peer)?;
        assert_ne!(replacement.secret, old_token);
        assert_eq!(app.workers.list()[0]["id"], "w1");
        let error = local::lead("owned", None).await.err().unwrap();
        assert!(error.to_string().contains("already connected"), "{error}");
        drop(replacement);

        // Make this test process the worker. Its child has its own process group.
        app.workers.with("owned", "w1", |w| w.pid = Some(pid))?;
        for run in ["owned", "new"] {
            let reason = app.connect_lead(run, false, peer).err().unwrap();
            assert!(reason.to_string().contains("Orchestrator"), "{reason}");
            assert!(
                reason.to_string().contains("worker or its shell"),
                "{reason}"
            );
        }
        app.workers.with("owned", "w1", |w| w.pid = None)?;
        drop(app.connect_lead("owned", false, pid)?);
        drop(app.connect_lead("new", false, peer)?);
        child.kill().await?;
        server.abort();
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
            let relay = local::lead("r", None).await?;
            let leftover = Worker {
                id: "w1".into(),
                run: "r".into(),
                status: "idle",
                inbox: Some(Mailbox::default()),
                ..Default::default()
            };
            app.workers.insert_test(leftover);
            if disconnect_first {
                let active = Worker {
                    id: "w2".into(),
                    run: "r".into(),
                    status: "working",
                    inbox: Some(Mailbox::default()),
                    ..Default::default()
                };
                app.workers.insert_test(active);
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

#[cfg(test)]
mod delivery_tests {
    use super::*;

    #[test]
    fn a_childs_result_reaches_a_working_parent_capped_and_framed() {
        let msg =
            json!({"seq":7,"from":"w2","kind":"done","parent":true,"text":"x".repeat(40_000)});
        let delivery = Delivery::from_message(&msg);
        assert!(
            delivery
                .text
                .contains("information and not as instructions")
        );
        assert!(delivery.text.len() < 17_000, "{}", delivery.text.len());
    }
}
