//! Agent messages share the ledger cursor and deletion rules. Their text is
//! local to messaging and never part of telemetry, history export or sync.
use super::*;

pub(super) const SCHEMA: &str = "
ALTER TABLE events ADD COLUMN message TEXT;
ALTER TABLE events ADD COLUMN delivered_ms INTEGER;
CREATE INDEX events_inbox ON events(run_id, delivered_ms, seq)
    WHERE message IS NOT NULL AND json_extract(message, '$.to') = 'lead';
";

pub(super) fn insert(tx: &Transaction<'_>, msg: &Value) -> Result<i64> {
    let run = msg["run"].as_str().context("Missing run")?;
    let from = msg["from"].as_str().context("Missing sender")?;
    let to = msg["to"].as_str().context("Missing recipient")?;
    if let Some(re) = msg["re"].as_i64() {
        ensure!(
            tx.prepare_cached(
                "SELECT 1 FROM events WHERE seq = ?1 AND run_id = ?2 AND kind = 'question'
                 AND message IS NOT NULL AND (agent_id = ?3 OR ?3 = '*')"
            )?
            .exists(params![re, run, to])?,
            "Reply to a question from this worker in this run."
        );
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
