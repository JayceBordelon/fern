//! Agent messages share the ledger cursor and deletion rules. Their text is
//! local to messaging and never part of telemetry, history export or sync.
use super::*;
use serde_json::json;

// A peer message owns its deadline. Deleting the ledger entry also drops
// it from the rate counters and escalation queue.
pub(super) const PEERS: &str = "
CREATE TABLE peer_messages (
    seq INTEGER PRIMARY KEY REFERENCES events(seq) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    due_ms INTEGER
);
CREATE INDEX peers_run ON peer_messages(run_id);
CREATE INDEX peers_due ON peer_messages(due_ms) WHERE due_ms IS NOT NULL;
";

pub(super) fn copy_for_lead(tx: &Transaction<'_>, msg: &Value, seq: i64) -> Result<Option<Value>> {
    if let Some(original) = msg["escalated_from"]
        .as_i64()
        .or_else(|| msg["re"].as_i64())
    {
        tx.execute(
            "UPDATE peer_messages SET due_ms = NULL WHERE seq = ?1",
            [original],
        )?;
    }
    // Only a parent's question is tracked, so it can escalate like any other.
    let family = msg["parent"] == true;
    if msg["from"] == "lead" || msg["to"] == "lead" || (family && msg["kind"] != "question") {
        return Ok(None);
    }
    let due = (msg["kind"] == "question").then(|| msg["ts_ms"].as_i64().unwrap() + 120_000);
    tx.execute(
        "INSERT INTO peer_messages (seq,run_id,due_ms) VALUES (?1,?2,?3)",
        params![seq, msg["run"].as_str(), due],
    )?;
    if family {
        return Ok(None);
    }
    let mut note = msg.clone();
    note["to"] = "lead".into();
    note["kind"] = "note".into();
    note["re"] = Value::Null;
    note["copy_of"] = seq.into();
    note["recipient"] = msg["to"].clone();
    let reply = msg["re"]
        .as_i64()
        .map(|q| format!(" in reply to #{q}"))
        .unwrap_or_default();
    note["text"] = format!(
        "[{} to {}, #{}{reply}] {}",
        msg["kind"].as_str().unwrap(),
        msg["to"].as_str().unwrap(),
        seq,
        msg["text"].as_str().unwrap()
    )
    .into();
    note["seq"] = insert(tx, &note)?.into();
    Ok(Some(json!({"msg":note})))
}

pub(super) const SCHEMA: &str = "
ALTER TABLE events ADD COLUMN message TEXT;
ALTER TABLE events ADD COLUMN delivered_ms INTEGER;
CREATE INDEX events_inbox ON events(run_id, delivered_ms, seq)
    WHERE message IS NOT NULL AND json_extract(message, '$.to') = 'lead';
";

// One delivery per recipient. Deletion of the parent message (including
// workspace erasure and retention) also erases its local resume information.
pub(super) const WORKER_INBOX: &str = "
CREATE TABLE worker_inbox (
    seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
    run_id TEXT NOT NULL, agent_id TEXT NOT NULL, resume TEXT NOT NULL,
    PRIMARY KEY(seq, agent_id)
);
CREATE INDEX worker_pending ON worker_inbox(run_id, agent_id, seq);
";

// An empty inbox does not end a session. Tie its private checkpoint to the
// latest start event so retention and workspace erasure also remove it.
pub(super) const WORKER_SESSIONS: &str = "
CREATE TABLE worker_sessions (
    seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
    run_id TEXT NOT NULL, agent_id TEXT NOT NULL, resume TEXT NOT NULL,
    PRIMARY KEY(run_id, agent_id)
);
CREATE INDEX worker_start ON worker_sessions(seq);
";

pub(super) fn save_session(
    tx: &Transaction<'_>,
    seq: i64,
    event: &Value,
    info: &Value,
) -> Result<()> {
    tx.execute(
        "INSERT INTO worker_sessions (seq,run_id,agent_id,resume) VALUES (?1,?2,?3,?4)
         ON CONFLICT(run_id,agent_id) DO UPDATE SET seq=excluded.seq,resume=excluded.resume",
        params![
            seq,
            event["run_id"].as_str(),
            event["agent_id"].as_str(),
            info
        ],
    )?;
    Ok(())
}

pub(super) fn track(
    tx: &Transaction<'_>,
    msg: &Value,
    seq: i64,
    recipients: Option<Value>,
) -> Result<()> {
    let run = msg["run"].as_str().unwrap();
    if let Some(Value::Array(workers)) = recipients {
        for worker in workers {
            tx.execute(
                "INSERT INTO worker_inbox (seq, run_id, agent_id, resume) VALUES (?1, ?2, ?3, ?4)",
                params![seq, run, worker["id"].as_str(), worker],
            )?;
        }
    }
    // Terminal failures and explicit stops report undelivered messages to
    // the lead. They must never cause a silent retry after a restart.
    if msg["kind"] == "done" {
        if msg["status"] != "idle" {
            tx.execute(
                "DELETE FROM worker_sessions WHERE run_id = ?1 AND agent_id = ?2",
                params![run, msg["from"].as_str()],
            )?;
        }
        tx.execute(
            "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2",
            params![run, msg["from"].as_str()],
        )?;
    }
    Ok(())
}

/// Referred questions that match `filter`, after setting or clearing the flag on each.
fn flag(
    db: &Connection,
    filter: &str,
    args: impl rusqlite::Params,
    referred: bool,
) -> Result<Vec<Value>> {
    let change = if referred {
        "json_set(message,'$.referred',json('true'))"
    } else {
        "json_remove(message,'$.referred')"
    };
    let mut stmt = db.prepare(&format!(
        "UPDATE events SET message = {change}
         WHERE message IS NOT NULL AND kind = 'question' AND {filter} RETURNING seq, message"
    ))?;
    let mut rows = stmt.query(args)?;
    let mut changed = Vec::new();
    while let Some(row) = rows.next()? {
        let msg = decode(row.get(0)?, row.get_ref(1)?.as_str()?)?;
        changed.push(json!({"msg":msg,"again":true}));
    }
    Ok(changed)
}

/// A question stops being referred to the user once someone answers its asker or the asker ends.
pub(super) fn settle_referrals(tx: &Transaction<'_>, msg: &Value) -> Result<Vec<Value>> {
    let asker = if msg["kind"] == "done" {
        msg["from"].as_str()
    } else if msg["from"] == "lead" || !msg["re"].is_null() {
        // A broadcast answers nobody, and no asker is named "*".
        msg["to"].as_str()
    } else {
        None
    };
    let Some(asker) = asker else {
        return Ok(Vec::new());
    };
    flag(
        tx,
        // An escalated question and its copy to the Orchestrator are one question.
        "run_id = ?1 AND agent_id = ?2 AND (?3 IS NULL OR seq = ?3
           OR json_extract(message,'$.escalated_from') = ?3
           OR seq = (SELECT json_extract(message,'$.escalated_from') FROM events WHERE seq = ?3))
         AND json_extract(message,'$.referred')",
        params![msg["run"].as_str(), asker, msg["re"].as_i64()],
        false,
    )
}

fn check_reply(tx: &Connection, run: &str, from: &str, to: &str, re: i64) -> Result<()> {
    ensure!(
        tx.prepare_cached(
            "SELECT 1 FROM events WHERE seq = ?1 AND run_id = ?2 AND kind = 'question'
                 AND json_extract(message,'$.to') = ?4 AND (agent_id = ?3 OR ?3 = '*')"
        )?
        .exists(params![re, run, to, from])?,
        "Reply to a question from this worker in this run."
    );
    Ok(())
}

pub(super) fn insert(tx: &Transaction<'_>, msg: &Value) -> Result<i64> {
    let run = msg["run"].as_str().context("Missing run")?;
    let from = msg["from"].as_str().context("Missing sender")?;
    let to = msg["to"].as_str().context("Missing recipient")?;
    if let Some(re) = msg["re"].as_i64() {
        check_reply(tx, run, from, to, re)?;
    }
    // A run without a registered driver still has a worker workspace.
    // Prefer the driver's scope for broadcasts when it exists.
    let agent = match (from, to) {
        ("lead", "*") => "main",
        ("lead", worker) | (worker, _) => worker,
    };
    let id = uuid::Uuid::new_v4().to_string();
    Ok(tx.prepare_cached(
        "INSERT INTO events (source, run_id, agent_id, kind, ts_ms, recv_ms, status, message, event_id, dkey, scope)
         VALUES ('message', ?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?7,
             (SELECT scope FROM ledger_agents WHERE run_id = ?1 AND (?2 = 'main' OR agent_id IN (?2, 'main'))
              ORDER BY agent_id = ?2 DESC, agent_id LIMIT 1)) RETURNING seq"
    )?.query_row(params![run, agent, msg["kind"].as_str(), msg["ts_ms"].as_i64(), msg["status"].as_str(), msg.to_string(), id], |r| r.get(0))?)
}

pub(super) fn decode(seq: i64, body: &str) -> Result<Value> {
    let mut message: Value = serde_json::from_str(body)?;
    message["seq"] = seq.into();
    Ok(message)
}

impl Store {
    /// Marks the open question `open` of `agent` as referred to the user, together with its
    /// escalation. `seq` may name either. Returns the rows to send again.
    pub(crate) async fn refer_question(
        &self,
        run: String,
        agent: String,
        seq: i64,
        open: i64,
    ) -> Result<Vec<Value>> {
        self.call(move |db| {
            let original: Option<i64> = db
                .conn
                .query_row(
                    "SELECT coalesce(json_extract(message,'$.escalated_from'), seq) FROM events
                     WHERE seq = ?1 AND run_id = ?2 AND agent_id = ?3 AND kind = 'question'
                       AND message IS NOT NULL",
                    params![seq, run, agent],
                    |r| r.get(0),
                )
                .ok();
            ensure!(
                original == Some(open),
                "Question #{seq} is not an open question from {agent}."
            );
            flag(
                &db.conn,
                "run_id = ?1 AND (seq = ?2 OR json_extract(message,'$.escalated_from') = ?2)",
                params![run, open],
                true,
            )
        })
        .await
    }

    pub(crate) async fn validate_reply(&self, run: String, to: String, seq: i64) -> Result<()> {
        self.call(move |db| check_reply(&db.conn, &run, "lead", &to, seq))
            .await
    }

    // Call under the same worker changes lock as reservation and dispatch,
    // before starting a process for an idle recipient.
    pub(crate) async fn check_peer(&self, msg: Value) -> Result<()> {
        self.call(move |db| {
            let run = msg["run"].as_str().unwrap();
            let from = msg["from"].as_str().unwrap();
            if let Some(re) = msg["re"].as_i64() {
                check_reply(&db.conn, run, from, msg["to"].as_str().unwrap(), re)?;
            }
            let (total, recent): (i64, i64) = db.conn.query_row(
                "SELECT count(*),count(*) FILTER (WHERE e.agent_id=?2 AND e.ts_ms>?3)
                 FROM peer_messages p JOIN events e USING(seq) WHERE p.run_id=?1
                 AND json_extract(e.message,'$.parent') IS NOT 1",
                params![run, from, msg["ts_ms"].as_i64().unwrap() - 60_000],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ensure!(
                total < 200,
                "This run has reached the limit of 200 worker-to-worker messages."
            );
            ensure!(
                recent < 10,
                "You can send at most 10 worker-to-worker messages per minute. Try again later."
            );
            Ok(())
        })
        .await
    }

    pub(crate) async fn due_questions(&self, now: i64) -> Result<Vec<Value>> {
        self.call(move |db| {
            let mut stmt = db.conn.prepare(
                "SELECT p.seq,e.message FROM peer_messages p JOIN events e USING(seq)
                 WHERE p.due_ms<=?1 ORDER BY p.due_ms,p.seq",
            )?;
            let mut rows = stmt.query([now])?;
            let mut questions = Vec::new();
            while let Some(row) = rows.next()? {
                questions.push(decode(row.get(0)?, row.get_ref(1)?.as_str()?)?);
            }
            Ok(questions)
        })
        .await
    }

    pub(crate) async fn pending_runs(&self) -> Result<Vec<String>> {
        self.call(|db| {
            let mut stmt = db.conn.prepare(
                "SELECT run_id FROM worker_inbox UNION SELECT run_id FROM worker_sessions",
            )?;
            Ok(stmt
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub(crate) async fn worker_sessions(&self, run: String) -> Result<Vec<Value>> {
        self.call(move |db| {
            let mut stmt = db
                .conn
                .prepare("SELECT resume FROM worker_sessions WHERE run_id = ?1")?;
            Ok(stmt
                .query_map([run], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub(crate) async fn worker_pending(&self, run: String) -> Result<Vec<(Value, Value)>> {
        self.call(move |db| {
            let mut stmt = db.conn.prepare(
                "SELECT i.resume, i.seq, e.message FROM worker_inbox i JOIN events e USING(seq)
                 WHERE i.run_id = ?1 ORDER BY i.seq",
            )?;
            let mut rows = stmt.query([run])?;
            let mut items = Vec::new();
            while let Some(row) = rows.next()? {
                items.push((row.get(0)?, decode(row.get(1)?, row.get_ref(2)?.as_str()?)?));
            }
            Ok(items)
        })
        .await
    }

    pub(crate) async fn reject_delivery(&self, run: String, id: String, seq: i64) -> Result<()> {
        self.call(move |db| {
            db.conn.execute(
                "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq = ?3",
                params![run, id, seq],
            )?;
            Ok(())
        })
        .await
    }

    /// Process init can race an early send. Save its session for any such
    /// messages. Only an echo or a confirmed resume advances the FIFO.
    /// Drops what would resume an agent that is never coming back.
    pub(crate) async fn forget_session(&self, run: String, id: String) -> Result<()> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            for table in ["worker_sessions", "worker_inbox"] {
                tx.execute(
                    &format!("DELETE FROM {table} WHERE run_id = ?1 AND agent_id = ?2"),
                    params![run, id],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }

    pub(crate) async fn worker_receipt(
        &self,
        run: String,
        id: String,
        session: Option<String>,
        through: Option<i64>,
        now: i64,
    ) -> Result<()> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            tx.execute(
                "UPDATE worker_sessions SET resume = json_set(resume,
                   '$.session', coalesce(?3,json_extract(resume,'$.session')),
                   '$.delivered_seq', coalesce(?4,json_extract(resume,'$.delivered_seq')))
                 WHERE run_id = ?1 AND agent_id = ?2",
                params![run, id, session, through],
            )?;
            if let Some(seq) = through {
                tx.execute(
                    "UPDATE events SET delivered_ms = ?4 WHERE seq IN (
                     SELECT seq FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq <= ?3)
                     AND (json_extract(message,'$.to') = ?2 OR
                       (json_extract(message,'$.to') = '*' AND NOT EXISTS
                         (SELECT 1 FROM worker_inbox i WHERE i.seq = events.seq AND i.agent_id <> ?2)))",
                    params![run, id, seq, now],
                )?;
                tx.execute(
                    "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq <= ?3",
                    params![run, id, seq],
                )?;
            }
            if let Some(session) = session {
                tx.execute(
                    "UPDATE worker_inbox SET resume = json_set(resume, '$.session', ?3)
                     WHERE run_id = ?1 AND agent_id = ?2",
                    params![run, id, session],
                )?;
            }
            tx.commit()?;
            Ok(())
        }).await
    }

    /// A cancelled HTTP request can leave a job on the store thread. Reads
    /// never advance delivery. Only the relay can acknowledge a flushed batch.
    pub(crate) async fn pending_messages(
        &self,
        run: String,
        now: i64,
    ) -> Result<(Vec<Value>, Option<u64>)> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            let (first, urgent): (Option<i64>, Option<i64>) = tx.query_row(
                "SELECT min(ts_ms), max(CASE WHEN kind <> 'note' THEN seq END) FROM events
                 WHERE run_id = ?1 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'
                   AND delivered_ms IS NULL",
                [&run], |r| Ok((r.get(0)?, r.get(1)?))
            )?;
            let Some(first) = first else { return Ok((vec![], None)) };
            let last: Option<i64> = tx.query_row(
                "SELECT max(delivered_ms) FROM events WHERE run_id = ?1 AND kind = 'note'
                 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'",
                [&run], |r| r.get(0)
            )?;
            const PERIOD: i64 = 30_000;
            // After a quiet period the first new note starts a fresh window.
            let due = last.filter(|t| t + PERIOD > first).unwrap_or(first) + PERIOD;
            if urgent.is_none() && now < due {
                return Ok((vec![], Some((due - now) as u64)));
            }
            // An urgent message flushes all earlier notes in order. A later
            // note can still wait for its own bundle.
            let through = if now < due { urgent } else { None };
            let mut stmt = tx.prepare(
                "SELECT seq, message FROM events WHERE run_id = ?1 AND delivered_ms IS NULL
                 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'
                 AND (?2 IS NULL OR seq <= ?2) ORDER BY seq"
            )?;
            let mut rows = stmt.query(params![run, through])?;
            let mut messages = Vec::new();
            while let Some(row) = rows.next()? {
                messages.push(decode(row.get(0)?, row.get_ref(1)?.as_str()?)?);
            }
            Ok((messages, None))
        }).await
    }

    pub(crate) async fn ack_messages(&self, run: String, through: i64, now: i64) -> Result<()> {
        self.call(move |db| {
            db.conn.execute(
                "UPDATE events SET delivered_ms = ?3 WHERE run_id = ?1 AND seq <= ?2
                 AND delivered_ms IS NULL AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'",
                params![run, through, now],
            )?;
            Ok(())
        }).await
    }
}
