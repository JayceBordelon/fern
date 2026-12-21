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
    // File a direct exchange with its worker. A broadcast belongs to the lead.
    let agent = match (from, to) {
        ("lead", "*") => "main",
        ("lead", worker) | (worker, _) => worker,
    };
    let id = uuid::Uuid::new_v4().to_string();
    Ok(tx.prepare_cached(
        "INSERT INTO events (source, run_id, agent_id, kind, ts_ms, recv_ms, status, message, event_id, dkey, scope)
         VALUES ('message', ?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?7,
             (SELECT scope FROM ledger_agents WHERE run_id = ?1 AND agent_id IN (?2, 'main')
              ORDER BY agent_id = 'main' LIMIT 1)) RETURNING seq"
    )?.query_row(params![run, agent, msg["kind"].as_str(), msg["ts_ms"].as_i64(), msg["status"].as_str(), msg.to_string(), id], |r| r.get(0))?)
}

pub(super) fn decode(seq: i64, body: &str) -> Result<Value> {
    let mut message: Value = serde_json::from_str(body)?;
    message["seq"] = seq.into();
    Ok(message)
}

impl Store {
    /// Claim one batch atomically across competing waits. A single high-water
    /// mark would skip notes held back when a newer question needs attention.
    pub(crate) async fn take_messages(
        &self,
        run: String,
        now: i64,
    ) -> Result<(Vec<Value>, Option<u64>)> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            let (first, urgent): (Option<i64>, bool) = tx.query_row(
                "SELECT min(ts_ms), coalesce(max(kind <> 'note'), 0) FROM events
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
            if !urgent && now < due {
                return Ok((vec![], Some((due - now) as u64)));
            }
            let notes = last.is_none_or(|t| now >= t + PERIOD);
            let mut messages = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "UPDATE events SET delivered_ms = ?2 WHERE run_id = ?1 AND delivered_ms IS NULL
                     AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'
                     AND (?3 OR kind <> 'note') RETURNING seq, message"
                )?;
                let mut rows = stmt.query(params![run, now, notes])?;
                while let Some(row) = rows.next()? {
                    messages.push(decode(row.get(0)?, row.get_ref(1)?.as_str()?)?);
                }
            }
            tx.commit()?;
            messages.sort_by_key(|m| m["seq"].as_i64());
            Ok((messages, None))
        }).await
    }
}
