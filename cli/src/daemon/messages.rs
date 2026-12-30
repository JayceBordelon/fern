//! The stream is an ordered record. Terminal leads consume batches through
//! worker_wait, with the bus serving only as a wakeup for durable inbox reads.
use super::*;
use tokio::time::{Instant, sleep_until};

pub(super) fn addressed(msg: &Value, to: Option<&str>) -> bool {
    to.is_none_or(|id| {
        msg["to"] == id
            || (msg["to"] == "*"
                && msg["recipients"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|recipient| recipient == id)))
    })
}

pub(crate) fn message(run: &str, from: &str, to: &str, kind: &str, text: &str) -> Value {
    json!({"msg":{"v":1,"run":run,"from":from,"to":to,"kind":kind,
                 "text":text,"re":null,"ts_ms":now_ms()}})
}

impl Daemon {
    /// Sends to whoever queued the agent's task, or the Orchestrator once that agent has ended.
    pub(super) async fn tell_parent(
        self: &Arc<Self>,
        run: &str,
        who: &str,
        args: &Value,
    ) -> Result<Value> {
        signals::only(args, &["kind", "text"])?;
        let kind = args["kind"]
            .as_str()
            .filter(|k| matches!(*k, "note" | "question"))
            .context("Set kind to note or question.")?;
        let text = message_text(&args["text"])?;
        if let Some(parent) = self.workers.open_creator(run, who) {
            let args = json!({"to":parent,"kind":kind,"text":text});
            return self.tell_worker(run, who, &args).await;
        }
        if kind == "question" {
            return self.ask_lead(run, who, text).await;
        }
        let seq = self
            .record(|_| {
                ensure!(
                    self.workers.running(run, who),
                    "Only a running worker can contact the Orchestrator."
                );
                Ok(vec![message(run, who, LEAD, kind, text)])
            })
            .await?;
        Ok(json!({"seq":seq}))
    }

    pub(super) async fn worker_wait(&self, run: &str, args: &Value) -> Result<Value> {
        if !args.is_null() {
            signals::only(args, &["timeout_s"])?;
        }
        let seconds = args
            .get("timeout_s")
            .map(|v| v.as_u64().context("Use a nonnegative timeout in seconds."))
            .transpose()?
            .unwrap_or(20)
            .min(20);
        let deadline = Instant::now()
            .checked_add(Duration::from_secs(seconds))
            .context("Timeout too large.")?;
        // Subscribe before looking in SQLite, including on the first poll.
        let mut live = self.publish.subscribe();
        loop {
            let (batch, due) = self.store.pending_messages(run.into(), now_ms()).await?;
            if !batch.is_empty() || Instant::now() >= deadline {
                return Ok(Value::Array(batch));
            }
            let next = due
                .map(|ms| Instant::now() + Duration::from_millis(ms))
                .unwrap_or(deadline);
            loop {
                tokio::select! {
                    _ = self.stop.cancelled() => return Ok(json!([])),
                    _ = sleep_until(next.min(deadline)) => break,
                    row = live.recv() => match row {
                        Ok(row) if row["msg"]["run"] != run || row["msg"]["to"] != "lead" => continue,
                        // A lagged receiver also recovers from the ledger.
                        _ => break,
                    },
                }
            }
        }
    }
}

pub(crate) fn message_text(value: &Value) -> Result<&str> {
    let text = value
        .as_str()
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .context("Supply a nonempty message.")?;
    ensure!(text.len() <= 16 * 1024, "Message exceeds 16 KiB.");
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;

    async fn fixture() -> App {
        Daemon::new(
            Store::open(":memory:".as_ref()).await.unwrap(),
            HashMap::new(),
            None,
        )
    }

    async fn next(body: &mut axum::body::BodyDataStream) -> Value {
        loop {
            let bytes = tokio::time::timeout(Duration::from_secs(2), body.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if bytes.as_ref() != b"\n" {
                return serde_json::from_slice(&bytes).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn unanswered_peer_question_wakes_the_lead_once_after_two_minutes() {
        let app = fixture().await;
        let mut q = message("r", "w1", "w2", "question", "Which test?");
        q["msg"]["ts_ms"] = 100.into();
        let seq = app.record(|_| Ok(vec![q])).await.unwrap().unwrap();
        app.escalate_questions(120_099).await.unwrap();
        assert_eq!(app.store.due_questions(120_100).await.unwrap().len(), 1);
        app.escalate_questions(120_100).await.unwrap();
        app.escalate_questions(180_100).await.unwrap();
        let (batch, _) = app
            .store
            .pending_messages("r".into(), now_ms())
            .await
            .unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0]["copy_of"], seq);
        assert_eq!(batch[1]["kind"], "question");
        assert_eq!(batch[1]["escalated_from"], seq);
        assert_eq!(batch[1]["from"], "w1");
        assert!(batch[1]["text"].as_str().unwrap().contains("Which test?"));
        app.store
            .question(
                "r".into(),
                "lead".into(),
                "w1".into(),
                batch[1]["seq"].as_i64().unwrap(),
            )
            .await
            .unwrap();
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn peer_limits_exclude_lead_copies_and_use_a_rolling_minute() {
        let app = fixture().await;
        let make = |run: &str, id: &str, time: i64| {
            let mut row = message(run, id, "w2", "note", "progress");
            row["msg"]["ts_ms"] = time.into();
            row
        };
        let check =
            |run: &str, id: &str, time| app.store.check_peer(make(run, id, time)["msg"].clone());
        app.store.write(vec![make("r", "w1", 0); 10]).await.unwrap();
        assert!(
            check("r", "w1", 59_999)
                .await
                .unwrap_err()
                .to_string()
                .contains("10")
        );
        check("r", "w1", 60_000).await.unwrap();
        check("r", "w3", 0).await.unwrap();
        app.store
            .write(
                (1..20)
                    .flat_map(|n| vec![make("r", "w1", n * 60_000); 10])
                    .collect(),
            )
            .await
            .unwrap();
        assert!(
            check("r", "w3", 2_000_000)
                .await
                .unwrap_err()
                .to_string()
                .contains("200")
        );
        check("other", "w1", 0).await.unwrap();
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn filter_and_after_apply_to_replay_and_live_and_drop_releases_each_subscription() {
        let app = fixture().await;
        let mut q = message("r1", "w1", "lead", "question", "which?");
        q["msg"]["ts_ms"] = 42.into();
        let note = message("r1", "w2", "lead", "note", "working");
        let other = message("r2", "w1", "lead", "question", "elsewhere");
        let mut all = message("r1", "lead", "*", "note", "everyone");
        all["resume"] = json!([{"id":"w1","session":"private"}]);
        let only = message("r1", "lead", "w2", "note", "private");
        let event = json!({"event":{"run_id":"r1","agent_id":"w2","kind":"tool"}});
        app.record(|_| {
            Ok(vec![
                note.clone(),
                event.clone(),
                other.clone(),
                q.clone(),
                all.clone(),
                only.clone(),
            ])
        })
        .await
        .unwrap();
        let before = app.publish.receiver_count();
        let open = |recipient: &str| {
            let mut p = Params::from([("run".into(), "r1".into()), ("after".into(), "1".into())]);
            if !recipient.is_empty() {
                p.insert("to".into(), recipient.into());
            }
            stream(State(app.clone()), Query(p))
        };
        let mut lead = open("lead").await.unwrap().into_body().into_data_stream();
        let mut worker = open("w1").await.unwrap().into_body().into_data_stream();
        let mut raw = open("").await.unwrap().into_body().into_data_stream();
        assert_eq!(app.publish.receiver_count(), before + 3);
        app.record(|_| Ok(vec![event, other, only, all, note]))
            .await
            .unwrap();
        q["msg"]["seq"] = 4.into();
        assert_eq!(next(&mut lead).await, q);
        assert_eq!(next(&mut lead).await["msg"]["seq"], 11);
        for seq in [5, 10] {
            let row = next(&mut worker).await;
            assert_eq!(row["msg"]["seq"], seq);
            assert_eq!(row["msg"]["recipients"], json!(["w1"]));
            assert!(!row.to_string().contains("private"));
            assert!(!addressed(&row["msg"], Some("w2")));
        }
        assert_eq!(next(&mut raw).await["event"]["seq"], 2);
        assert_eq!(next(&mut raw).await, q);
        for n in [5, 6, 7, 9, 10, 11] {
            let row = next(&mut raw).await;
            let key = if n == 7 { "event" } else { "msg" };
            assert_eq!(row[key]["seq"], n);
        }
        drop((lead, worker, raw));
        assert_eq!(app.publish.receiver_count(), before);
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn restart_keeps_delivery_and_replay_independent_and_deletion_removes_message_text()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let store = Store::open(&path).await?;
        let workspace = format!("ws-{}", "1".repeat(64));
        let query = json!({"op":"search","profile_id":"local","workspace_id":workspace,
                          "run_id":"r1","source":"message"});
        let opened = store
            .ledger(json!({
                "op":"append","profile_id":"local","workspace_id":workspace,
                "run_id":"r1","source":"desktop","kind":"session.opened","event_id":"start"
            }))
            .await?;
        let after = opened["seq"].as_i64().unwrap();
        let saved = store
            .write(vec![
                message("r1", "w1", "lead", "note", "private text"),
                message("r1", "w1", "lead", "question", "input needed"),
            ])
            .await?;
        store.close().await?;
        let store = Store::open(&path).await?;
        let (batch, _) = store.pending_messages("r1".into(), now_ms()).await?;
        assert_eq!(batch, [saved[0]["msg"].clone(), saved[1]["msg"].clone()]);
        store
            .ack_messages("r1".into(), batch[1]["seq"].as_i64().unwrap(), now_ms())
            .await?;
        let history = store.ledger(query.clone()).await?;
        assert_eq!(history["items"].as_array().unwrap().len(), 2);
        assert!(!history.to_string().contains("private text"));
        store.close().await?;

        let store = Store::open(&path).await?;
        assert!(
            store
                .pending_messages("r1".into(), now_ms())
                .await?
                .0
                .is_empty()
        );
        let (_, _, last) = store.replay_start(Some("r1".into())).await?;
        let rows = store
            .replay_page(after + 1, last, Some("r1".into()))
            .await?;
        assert_eq!(rows, [batch[1].clone()]);
        let mut delete = query;
        delete["op"] = "delete".into();
        assert_eq!(store.ledger(delete).await?["deleted"], 2);
        assert!(store.replay_page(after, last, None).await?.is_empty());
        store.close().await
    }

    #[tokio::test]
    async fn unanswered_notes_wait_and_urgent_messages_cannot_skip_held_notes() -> Result<()> {
        let app = fixture().await;
        let add = |kind: &'static str| {
            let mut row = message("r", "w2", "lead", kind, kind);
            row["msg"]["ts_ms"] = 1_000.into();
            app.record(move |_| Ok(vec![row]))
        };
        let take = |at| app.store.pending_messages("r".into(), at);
        add("note").await?;
        assert_eq!(take(1_000).await?, (vec![], Some(30_000)));
        add("question").await?;
        let (batch, _) = take(2_000).await?;
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0]["kind"], "note");
        assert_eq!(batch[1]["kind"], "question");
        app.store.ack_messages("r".into(), 2, 2_000).await?;
        add("note").await?;
        add("done").await?;
        add("note").await?;
        let (batch, _) = take(3_000).await?;
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0]["seq"], 3);
        assert_eq!(batch[1]["kind"], "done");
        app.store.ack_messages("r".into(), 4, 3_000).await?;
        assert_eq!(take(32_999).await?, (vec![], Some(1)));
        assert_eq!(take(33_000).await?.0[0]["seq"], 5);
        app.store.ack_messages("r".into(), 5, 33_000).await?;
        assert_eq!(take(33_001).await?, (vec![], None));
        app.store.close().await
    }

    #[tokio::test]
    async fn wait_is_scoped_cancellable_and_wakes_on_first_question() -> Result<()> {
        let app = fixture().await;
        let poll = json!({"timeout_s":0});
        assert_eq!(
            call(&app, Some("r"), None, "worker_wait", &poll).await?,
            json!([])
        );
        for bad in [json!({"timeout_s":-1}), json!({"run":"bad"}), json!([])] {
            assert!(app.worker_wait("r", &bad).await.is_err());
        }
        assert!(
            call(&app, Some("r"), Some("w1"), "worker_wait", &poll)
                .await
                .is_err()
        );
        let args = json!({"kind":"question","text":"help"});
        for agent in [None, Some("w1")] {
            assert!(
                call(&app, Some("r"), agent, "tell_lead", &args)
                    .await
                    .is_err()
            );
        }
        let before = app.publish.receiver_count();
        let wait = || {
            let app = app.clone();
            tokio::spawn(async move { app.worker_wait("r", &json!({})).await })
        };
        let first = wait();
        tokio::task::yield_now().await;
        assert_eq!(app.publish.receiver_count(), before + 1);
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        assert_eq!(app.publish.receiver_count(), before);
        let second = wait();
        app.record(|_| {
            Ok(vec![
                message("other", "w2", "lead", "done", "other"),
                message("r", "w1", "lead", "note", "hold"),
            ])
        })
        .await?;
        assert_eq!(app.worker_wait("r", &poll).await?, json!([]));
        app.record(|_| Ok(vec![message("r", "w2", "lead", "question", "help")]))
            .await?;
        let batch = tokio::time::timeout(Duration::from_secs(1), second).await???;
        assert_eq!(batch.as_array().unwrap().len(), 2);
        assert_eq!(batch[1]["text"], "help");
        assert_eq!(app.worker_wait("r", &poll).await?, batch);
        app.store
            .ack_messages("r".into(), batch[1]["seq"].as_i64().unwrap(), now_ms())
            .await?;
        assert_eq!(app.worker_wait("r", &poll).await?, json!([]));
        assert_eq!(app.publish.receiver_count(), before);
        app.store.close().await
    }

    #[tokio::test(start_paused = true)]
    async fn long_waits_are_capped_at_twenty_seconds() -> Result<()> {
        let app = fixture().await;
        let before = Instant::now();
        assert_eq!(
            app.worker_wait("r", &json!({"timeout_s":u64::MAX})).await?,
            json!([])
        );
        assert_eq!(before.elapsed(), Duration::from_secs(20));
        app.store.close().await
    }

    #[test]
    fn messages_are_bounded_in_utf8_bytes() {
        assert!(message_text(&json!("a".repeat(16 * 1024))).is_ok());
        assert!(message_text(&json!("é".repeat(8193))).is_err());
        assert!(message_text(&json!("bad\0message")).is_err());
    }

    #[tokio::test]
    async fn workspace_deletion_includes_broadcasts_without_a_driver_record() -> Result<()> {
        let app = fixture().await;
        let workspace = format!("ws-{}", "2".repeat(64));
        app.store.ledger(json!({"op":"append","profile_id":"local","workspace_id":workspace,
            "run_id":"run","agent_id":"w1","event_id":"start","source":"worker","kind":"worker.started"})).await?;
        let seq = app
            .record(|_| {
                let mut row = message("run", "lead", "*", "note", "broadcast");
                row["resume"] = json!([{"id":"w1","session":"private"}]);
                Ok(vec![row])
            })
            .await?
            .unwrap();
        let pending = app.store.worker_pending("run".into()).await?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1["text"], "broadcast");
        // A thousand agents with unread mail to all of them made this list hundreds of megabytes.
        assert_eq!(pending[0].1.get("recipients"), None);
        let deleted = app
            .store
            .ledger(json!({"op":"delete","profile_id":"local","workspace_id":workspace}))
            .await?;
        assert_eq!(deleted["deleted"], 2);
        assert!(app.store.worker_pending("run".into()).await?.is_empty());
        assert!(app.store.replay_page(0, seq, None).await?.is_empty());
        app.store.close().await
    }
}
