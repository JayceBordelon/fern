//! Agent messages share the ledger cursor and deletion rules. Their text is
//! local to messaging and never part of telemetry, history export or sync.
use super::*;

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
        tx.execute(
            "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2",
            params![run, msg["from"].as_str()],
        )?;
    }
    Ok(())
}

fn check_reply(tx: &Connection, run: &str, to: &str, re: i64) -> Result<()> {
    ensure!(
        tx.prepare_cached(
            "SELECT 1 FROM events WHERE seq = ?1 AND run_id = ?2 AND kind = 'question'
                 AND message IS NOT NULL AND (agent_id = ?3 OR ?3 = '*')"
        )?
        .exists(params![re, run, to])?,
        "Reply to a question from this worker in this run."
    );
    Ok(())
}

pub(super) fn insert(tx: &Transaction<'_>, msg: &Value) -> Result<i64> {
    let run = msg["run"].as_str().context("Missing run")?;
    let from = msg["from"].as_str().context("Missing sender")?;
    let to = msg["to"].as_str().context("Missing recipient")?;
    if let Some(re) = msg["re"].as_i64() {
        check_reply(tx, run, to, re)?;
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
    pub(crate) async fn validate_reply(&self, run: String, to: String, seq: i64) -> Result<()> {
        self.call(move |db| check_reply(&db.conn, &run, &to, seq))
            .await
    }

    pub(crate) async fn worker_cursor(&self) -> Result<u64> {
        self.call(|db| {
            Ok(db.conn.query_row(
                "SELECT coalesce(max(cast(substr(agent_id, 2) AS INTEGER)), 0)
             FROM (SELECT agent_id FROM agents UNION ALL SELECT agent_id FROM worker_inbox)
             WHERE agent_id GLOB 'w[0-9]*'",
                [],
                |r| r.get(0),
            )?)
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
            if let Some(seq) = through {
                tx.execute(
                    "UPDATE events SET delivered_ms = ?4 WHERE seq IN (
                     SELECT seq FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq <= ?3)
                     AND json_extract(message,'$.from') = 'lead'
                     AND NOT EXISTS (SELECT 1 FROM worker_inbox i WHERE i.seq = events.seq AND i.agent_id <> ?2)",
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
