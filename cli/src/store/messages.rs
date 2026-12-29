//! Agent messages share the ledger cursor and deletion rules. Their text is
//! local to messaging and never part of telemetry, history export or sync.
use super::*;
use anyhow::bail;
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

/// How long a peer has to answer before the Orchestrator hears of the question.
const ANSWER_MS: i64 = 120_000;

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
    let due = (msg["kind"] == "question").then(|| msg["ts_ms"].as_i64().unwrap() + ANSWER_MS);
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

/// Finds the few messages of a run among its telemetry and file rows. SQLite uses it only for a query
/// that says `message IS NOT NULL` itself. It is made at every open and is no schema version of its
/// own, because an older Fern refuses a newer version but keeps this index up to date.
pub(super) const INDEX: &str = "CREATE INDEX IF NOT EXISTS events_messages
    ON events(run_id, kind, seq) WHERE message IS NOT NULL";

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
    // A result settles everything its agent had read, along with its task's prompt.
    if msg["replies_to"].is_array() {
        tx.execute(
            "UPDATE worker_sessions SET resume = json_remove(resume,'$.unanswered','$.briefed')
             WHERE run_id = ?1 AND agent_id = ?2",
            params![run, msg["from"].as_str()],
        )?;
    }
    // Terminal failures and explicit stops report undelivered messages to
    // the lead. They must never cause a silent retry after a restart. An
    // agent that the restart itself ended can still be woken by a message.
    if msg["kind"] == "done" {
        stop_escalation(tx, Some(run), msg["from"].as_str())?;
        if msg["status"] != "idle" && msg["interrupted"] != true {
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

/// Changes the questions that match `filter` and returns them in order, to be sent again.
fn change(
    db: &Connection,
    set: &str,
    filter: &str,
    args: impl rusqlite::Params,
) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(&format!(
        "UPDATE events SET message = {set}
         WHERE message IS NOT NULL AND kind = 'question' AND {filter} RETURNING seq, message"
    ))?;
    let mut rows = stmt.query(args)?;
    let mut changed = Vec::new();
    while let Some(row) = rows.next()? {
        changed.push(decode(row.get(0)?, row.get_ref(1)?.as_str()?)?);
    }
    changed.sort_by_key(|msg| msg["seq"].as_i64());
    Ok(changed.into_iter().map(again).collect())
}

/// A stored row that viewers have seen before.
fn again(msg: Value) -> Value {
    json!({"msg":msg,"again":true})
}

const REFER: &str = "json_set(message,'$.referred',json('true'))";
const SETTLE: &str = "json_remove(message,'$.referred')";
const CLOSE: &str = "json_set(json_remove(message,'$.referred'),'$.closed',json('true'))";
/// The question `?2` of run `?1` and its copy to the Orchestrator.
const BOTH: &str = "run_id = ?1 AND (seq = ?2 OR json_extract(message,'$.escalated_from') = ?2)";

/// A question stops being referred to the user once someone answers it or its asker ends, or with
/// `end_referrals` once the user replied. The answer remembers it, in case it never arrives.
pub(super) fn settle_referrals(tx: &Transaction<'_>, msg: &mut Value) -> Result<Vec<Value>> {
    let asker = if msg["kind"] == "done" {
        msg["from"].as_str()
    } else if !msg["re"].is_null() {
        msg["to"].as_str()
    } else {
        None
    };
    let Some(asker) = asker else {
        return Ok(Vec::new());
    };
    let settled = change(
        tx,
        SETTLE,
        // An escalated question and its copy to the Orchestrator are one question.
        "run_id = ?1 AND agent_id = ?2 AND (?3 IS NULL OR seq = ?3
           OR json_extract(message,'$.escalated_from') = ?3
           OR seq = (SELECT json_extract(message,'$.escalated_from') FROM events WHERE seq = ?3))
         AND json_extract(message,'$.referred')",
        params![msg["run"].as_str(), asker, msg["re"].as_i64()],
    )?;
    if msg["kind"] == "answer" && !settled.is_empty() {
        msg["was_referred"] = true.into();
        tx.execute(
            "UPDATE events SET message = json_set(message,'$.was_referred',json('true')) WHERE seq = ?1",
            [msg["seq"].as_i64()],
        )?;
    }
    Ok(settled)
}

/// The first answer to a question `q`, or null. Its copy to the Orchestrator is the same question,
/// and an answer that never reached the asker does not count.
const ANSWER: &str = "(SELECT min(a.seq) FROM events a WHERE a.run_id = q.run_id
    AND a.message IS NOT NULL AND a.kind = 'answer' AND a.seq > q.seq
    AND json_extract(a.message,'$.rejected') IS NULL
    AND q.seq = (SELECT coalesce(json_extract(f.message,'$.escalated_from'), f.seq) FROM events f
      WHERE f.seq = json_extract(a.message,'$.re')))";

/// One question under both of its numbers.
#[derive(Debug, PartialEq)]
pub(crate) struct Question {
    /// The number the one who answers was given.
    pub re: i64,
    /// The number the asker knows.
    pub asked: i64,
}

/// The question `re` if `from` may still answer it to `to`.
fn open_question(db: &Connection, run: &str, from: &str, to: &str, re: i64) -> Result<Question> {
    let found = db
        .prepare_cached(
            "SELECT q.seq, (SELECT max(f.seq) FROM events f WHERE f.run_id = q.run_id
                 AND f.message IS NOT NULL AND f.kind = 'question' AND f.seq >= q.seq
                 AND (f.seq = q.seq OR json_extract(f.message,'$.escalated_from') = q.seq)
                 AND json_extract(f.message,'$.to') = ?3)
             FROM events e JOIN events q
               ON q.seq = coalesce(json_extract(e.message,'$.escalated_from'), e.seq)
             WHERE e.seq = ?1 AND e.run_id = ?2 AND e.kind = 'question' AND e.agent_id = ?4",
        )?
        .query_row(params![re, run, from, to], |r| {
            Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?))
        })
        .optional()?;
    let Some((asked, Some(number))) = found else {
        bail!("Reply to a question from this worker in this run.");
    };
    let first = db
        .prepare_cached(&format!(
            "SELECT seq, message FROM events WHERE seq = (SELECT {ANSWER} FROM events q WHERE q.seq = ?1)"
        ))?
        .query_row([asked], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Value>(1)?))
        })
        .optional()?;
    if let Some((seq, answer)) = first {
        bail!(
            "Question #{re} was already answered by {} in #{seq}.",
            sender(&answer)
        );
    }
    let closed: bool = db
        .prepare_cached(
            "SELECT json_extract(message,'$.closed') IS NOT NULL
               OR json_extract(message,'$.rejected') IS NOT NULL
               OR EXISTS (SELECT 1 FROM events d WHERE d.run_id = ?1 AND d.seq > ?2
                 AND d.kind = 'done' AND d.agent_id = ?3 AND d.message IS NOT NULL)
             FROM events WHERE seq = ?2",
        )?
        .query_row(params![run, asked, to], |r| r.get(0))?;
    ensure!(
        !closed,
        "Question #{re} is closed because {to} finished or stopped. Send a message without re."
    );
    Ok(Question { re: number, asked })
}

/// Who a message is from, in words. Older ledgers hold answers the user sent.
pub(crate) fn sender(msg: &Value) -> &str {
    match msg["from"].as_str().unwrap_or_default() {
        "lead" if msg["by"] == "user" => "the user",
        "lead" => "the Orchestrator",
        id => id,
    }
}

/// Holds a result to messages that its sender received and has not replied to before. Any other,
/// such as one that was erased in the meantime, is left out. It must not cost the agent its result.
pub(super) fn check_replies(tx: &Transaction<'_>, msg: &mut Value) -> Result<()> {
    let Some(named) = msg.get_mut("replies_to").and_then(Value::as_array_mut) else {
        return Ok(());
    };
    let named = std::mem::take(named);
    let (run, from) = (msg["run"].as_str(), msg["from"].as_str());
    let mut kept = Vec::new();
    for seq in named {
        let row = tx
            .prepare_cached(
                "SELECT coalesce(run_id = ?2 AND (json_extract(message,'$.to') = ?3
                     OR (json_extract(message,'$.to') = '*' AND ?3 IN
                       (SELECT value FROM json_each(message,'$.recipients')))), 0),
                   NOT EXISTS (SELECT 1 FROM worker_inbox i WHERE i.seq = m.seq AND i.agent_id = ?3)
                     AND ?3 NOT IN (SELECT value FROM json_each(m.message,'$.rejected')),
                   EXISTS (SELECT 1 FROM events r, json_each(r.message,'$.replies_to') j
                     WHERE r.run_id = ?2 AND r.message IS NOT NULL AND r.kind IN ('done','note')
                       AND r.agent_id = ?3 AND r.seq > m.seq AND j.value = m.seq)
                 FROM events m WHERE seq = ?1",
            )?
            .query_row(params![seq.as_i64(), run, from], |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            })
            .optional()?;
        let Some((addressed, read, answered)) = row else {
            continue;
        };
        if addressed && read && !answered {
            kept.push(seq);
        }
    }
    msg["replies_to"] = kept.into();
    Ok(())
}

/// A question nobody can answer any more must not reach the Orchestrator later.
fn stop_escalation(tx: &Transaction<'_>, run: Option<&str>, agent: Option<&str>) -> Result<()> {
    tx.execute(
        "UPDATE peer_messages SET due_ms = NULL WHERE due_ms IS NOT NULL AND seq IN
           (SELECT seq FROM events WHERE run_id = ?1 AND agent_id = ?2 AND kind = 'question'
              AND message IS NOT NULL)",
        params![run, agent],
    )?;
    Ok(())
}

pub(super) fn insert(tx: &Transaction<'_>, msg: &Value) -> Result<i64> {
    let run = msg["run"].as_str().context("Missing run")?;
    let from = msg["from"].as_str().context("Missing sender")?;
    let to = msg["to"].as_str().context("Missing recipient")?;
    if let Some(re) = msg["re"].as_i64() {
        open_question(tx, run, from, to, re)?;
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
    /// Referrals, closures and delivery failures change in place, without advancing the
    /// stream cursor. Replay rejected answers first so a reopened question gets its latest mark.
    pub(crate) async fn question_updates(&self, run: String, through: i64) -> Result<Vec<Value>> {
        self.call(move |db| {
            let mut stmt = db.conn.prepare(
                "SELECT seq,message FROM events WHERE run_id=?1 AND seq<=?2 AND message IS NOT NULL
                   AND (kind='question' OR (kind='answer' AND json_extract(message,'$.rejected') IS NOT NULL))
                 ORDER BY kind,seq"
            )?;
            let mut rows = stmt.query(params![run,through])?;
            let mut updates = Vec::new();
            while let Some(row) = rows.next()? {
                let msg = decode(row.get(0)?,row.get_ref(1)?.as_str()?)?;
                updates.push(json!({"msg":msg}));
            }
            Ok(updates)
        }).await
    }

    /// Marks an open question of `agent` as referred to the user, together with its escalation.
    /// `seq` may name either. Returns the rows to send again.
    pub(crate) async fn refer_question(
        &self,
        run: String,
        agent: String,
        seq: i64,
    ) -> Result<Vec<Value>> {
        self.call(move |db| {
            let asked: Option<(i64, String)> = db
                .conn
                .query_row(
                    "SELECT coalesce(json_extract(message,'$.escalated_from'), seq),
                       json_extract(message,'$.to') FROM events
                     WHERE seq = ?1 AND run_id = ?2 AND agent_id = ?3 AND kind = 'question'
                       AND message IS NOT NULL",
                    params![seq, run, agent],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let (original, to) = asked
                .with_context(|| format!("Question #{seq} is not a question from {agent}."))?;
            open_question(&db.conn, &run, &to, &agent, seq)?;
            change(&db.conn, REFER, BOTH, params![run, original])
        })
        .await
    }

    /// The questions of a run that wait on the user, each with its asker. With `quoted`, only the
    /// one with that number.
    pub(crate) async fn referred(
        &self,
        run: String,
        quoted: Option<i64>,
    ) -> Result<Vec<(String, Question)>> {
        self.call(move |db| {
            let mut stmt = db.conn.prepare_cached(
                "SELECT agent_id, max(seq), coalesce(json_extract(message,'$.escalated_from'), seq) AS asked
                 FROM events WHERE run_id = ?1 AND message IS NOT NULL AND kind = 'question'
                 GROUP BY asked HAVING max(json_extract(message,'$.referred'))
                   AND (?2 IS NULL OR max(seq = ?2)) ORDER BY asked",
            )?;
            let found = stmt.query_map(params![run, quoted], |r| {
                let (re, asked) = (r.get(1)?, r.get(2)?);
                Ok((r.get(0)?, Question { re, asked }))
            })?;
            Ok(found.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Ends the mark of these questions, which stay open. Returns the rows to send again.
    pub(crate) async fn end_referrals(&self, run: String, asked: Vec<i64>) -> Result<Vec<Value>> {
        self.call(move |db| {
            change(
                &db.conn,
                SETTLE,
                "run_id = ?1 AND json_extract(message,'$.referred')
                 AND coalesce(json_extract(message,'$.escalated_from'), seq)
                   IN (SELECT value FROM json_each(?2))",
                params![run, json!(asked)],
            )
        })
        .await
    }

    /// The question an answer from `from` to `to` is for. The answer is checked again when it is
    /// stored.
    pub(crate) async fn question(
        &self,
        run: String,
        from: String,
        to: String,
        seq: i64,
    ) -> Result<Question> {
        self.call(move |db| open_question(&db.conn, &run, &from, &to, seq))
            .await
    }

    /// The numbers under which the Orchestrator can answer the `open` questions of `agent`.
    pub(crate) async fn asked_lead(
        &self,
        run: String,
        agent: String,
        open: Vec<i64>,
    ) -> Result<Vec<i64>> {
        self.call(move |db| {
            let mut stmt = db.conn.prepare_cached(
                "SELECT seq FROM events WHERE run_id = ?1 AND agent_id = ?2 AND kind = 'question'
                 AND message IS NOT NULL AND json_extract(message,'$.to') = 'lead'
                 AND coalesce(json_extract(message,'$.escalated_from'), seq)
                   IN (SELECT value FROM json_each(?3)) ORDER BY seq",
            )?;
            Ok(stmt
                .query_map(params![run, agent, json!(open)], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Closes what an agent asked once it has finished its task. Returns the rows to send again,
    /// each only once.
    pub(crate) async fn close_questions(&self, run: String, agent: String) -> Result<Vec<Value>> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            let closed = change(
                &tx,
                CLOSE,
                "run_id = ?1 AND agent_id = ?2 AND json_extract(message,'$.closed') IS NULL",
                params![run, agent],
            )?;
            tx.execute(
                "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq IN
                   (SELECT seq FROM events WHERE run_id = ?1 AND agent_id = ?2 AND kind = 'question'
                      AND message IS NOT NULL)",
                params![run, agent],
            )?;
            stop_escalation(&tx, Some(&run), Some(&agent))?;
            tx.commit()?;
            Ok(closed)
        })
        .await
    }

    /// What the Orchestrator wrote to an agent, one text after the other.
    pub(crate) async fn told(&self, run: String, agent: String) -> Result<String> {
        self.call(move |db| {
            let mut texts = db.conn.prepare(
                "SELECT json_extract(message,'$.text') FROM events
                 WHERE run_id = ?1 AND message IS NOT NULL
                 AND json_extract(message,'$.from') = 'lead'
                 AND json_extract(message,'$.to') IN (?2, '*') ORDER BY seq",
            )?;
            let texts = texts.query_map([run, agent], |r| r.get::<_, String>(0))?;
            Ok(texts.collect::<rusqlite::Result<Vec<_>>>()?.join("\n"))
        })
        .await
    }

    // Call under the same worker changes lock as reservation and dispatch,
    // before starting a process for an idle recipient.
    pub(crate) async fn check_peer(&self, msg: Value) -> Result<()> {
        self.call(move |db| {
            let run = msg["run"].as_str().unwrap();
            let from = msg["from"].as_str().unwrap();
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

    /// What each agent has not read yet, and its own questions that are still open.
    pub(crate) async fn worker_pending(&self, run: String) -> Result<Vec<(Value, Value)>> {
        self.call(move |db| {
            // A message to everyone comes once for each agent, so without the list of all of them.
            let mut stmt = db.conn.prepare(&format!(
                "SELECT i.resume, i.seq, json_remove(q.message,'$.recipients') FROM worker_inbox i JOIN events q USING(seq)
                 WHERE i.run_id = ?1
                 AND NOT (q.kind = 'question' AND q.agent_id = i.agent_id AND {ANSWER} IS NOT NULL)
                 ORDER BY i.seq"
            ))?;
            let mut rows = stmt.query([run])?;
            let mut items = Vec::new();
            while let Some(row) = rows.next()? {
                items.push((row.get(0)?, decode(row.get(1)?, row.get_ref(2)?.as_str()?)?));
            }
            Ok(items)
        })
        .await
    }

    /// Takes back a message that never reached `id`. A question it would have answered is open
    /// again, and gets a new deadline if it was a peer's to answer. Returns the rows to send again:
    /// the message, then the question if the user has to see it again.
    pub(crate) async fn reject_delivery(
        &self,
        run: String,
        id: String,
        seq: i64,
        now: i64,
    ) -> Result<Vec<Value>> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            tx.execute(
                "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq = ?3",
                params![run, id, seq],
            )?;
            let body: String = tx.query_row(
                "UPDATE events SET message = json_set(message,'$.rejected',
                   json(json_insert(coalesce(json_extract(message,'$.rejected'),'[]'),'$[#]',?2)))
                 WHERE seq = ?1 RETURNING message",
                params![seq, id],
                |r| r.get(0),
            )?;
            let msg = decode(seq, &body)?;
            tx.execute(
                "UPDATE peer_messages SET due_ms = NULL WHERE seq = ?1",
                [seq],
            )?;
            tx.execute(
                "UPDATE peer_messages SET due_ms = ?2
                 WHERE seq = (SELECT json_extract(message,'$.re') FROM events WHERE seq = ?1)
                 AND NOT EXISTS (SELECT 1 FROM events c WHERE c.run_id = peer_messages.run_id
                   AND c.message IS NOT NULL AND c.kind = 'question'
                   AND json_extract(c.message,'$.escalated_from') = peer_messages.seq)",
                params![seq, now + ANSWER_MS],
            )?;
            let mut changed = Vec::new();
            if msg["was_referred"] == true {
                // Only an open question takes an answer, so this was its only one.
                let asked = msg["asked"].as_i64().or(msg["re"].as_i64());
                changed = change(&tx, REFER, BOTH, params![run, asked])?;
            }
            tx.commit()?;
            changed.insert(0, again(msg));
            Ok(changed)
        })
        .await
    }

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

    /// Process init can race an early send. Save its session for any such messages. Only an echo
    /// or a confirmed resume advances the FIFO. `read` is the last message the agent took and all
    /// it has not replied to.
    pub(crate) async fn worker_receipt(
        &self,
        run: String,
        id: String,
        session: Option<String>,
        read: Option<(i64, Vec<i64>)>,
        now: i64,
    ) -> Result<()> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            if let Some(session) = &session {
                tx.execute(
                    "UPDATE worker_sessions SET resume = json_set(resume,'$.session',?3)
                     WHERE run_id = ?1 AND agent_id = ?2",
                    params![run, id, session],
                )?;
            }
            if let Some((seq, unanswered)) = read {
                tx.execute(
                    "UPDATE worker_sessions SET resume = json_set(resume,
                       '$.delivered_seq', ?3, '$.unanswered', json(?4))
                     WHERE run_id = ?1 AND agent_id = ?2",
                    params![run, id, seq, json!(unanswered)],
                )?;
                tx.execute(
                    "UPDATE events SET delivered_ms = ?4 WHERE seq IN (
                     SELECT seq FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq <= ?3)
                     AND (json_extract(message,'$.to') = ?2 OR
                       (json_extract(message,'$.to') = '*' AND NOT EXISTS
                         (SELECT 1 FROM worker_inbox i WHERE i.seq = events.seq AND i.agent_id <> ?2)))",
                    params![run, id, seq, now],
                )?;
                // Reading a message does not close a question. Only its answer does.
                tx.execute(
                    &format!(
                        "DELETE FROM worker_inbox WHERE run_id = ?1 AND agent_id = ?2 AND seq <= ?3
                         AND NOT EXISTS (SELECT 1 FROM events q WHERE q.seq = worker_inbox.seq
                           AND q.kind = 'question' AND q.agent_id = ?2 AND {ANSWER} IS NULL)"
                    ),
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
            let mut after = 0;
            let mut retry = None;
            if let Some(&(through, at)) = db.unsaved_reads.get(&run)
                && db.mark_read(&run,through,at).is_err() {
                after = through;
                retry = Some(5000);
            }
            let tx = db.conn.transaction()?;
            let (first, urgent): (Option<i64>, Option<i64>) = tx.query_row(
                "SELECT min(ts_ms), max(CASE WHEN kind <> 'note' THEN seq END) FROM events
                 WHERE run_id = ?1 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'
                   AND delivered_ms IS NULL AND seq > ?2",
                params![run,after], |r| Ok((r.get(0)?, r.get(1)?))
            )?;
            let Some(first) = first else { return Ok((vec![], retry)) };
            let last: Option<i64> = tx.query_row(
                "SELECT max(delivered_ms) FROM events WHERE run_id = ?1 AND kind = 'note'
                 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'",
                [&run], |r| r.get(0)
            )?;
            const PERIOD: i64 = 30_000;
            // After a quiet period the first new note starts a fresh window.
            let due = last.filter(|t| t + PERIOD > first).unwrap_or(first) + PERIOD;
            if urgent.is_none() && now < due {
                return Ok((vec![], Some(((due - now) as u64).min(retry.unwrap_or(u64::MAX)))));
            }
            // An urgent message flushes all earlier notes in order. A later
            // note can still wait for its own bundle.
            let through = if now < due { urgent } else { None };
            let mut stmt = tx.prepare(
                "SELECT seq, message FROM events WHERE run_id = ?1 AND delivered_ms IS NULL
                 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'
                 AND seq > ?3 AND (?2 IS NULL OR seq <= ?2) ORDER BY seq"
            )?;
            let mut rows = stmt.query(params![run, through, after])?;
            let mut messages = Vec::new();
            while let Some(row) = rows.next()? {
                messages.push(decode(row.get(0)?, row.get_ref(1)?.as_str()?)?);
            }
            Ok((messages, None))
        }).await
    }

    pub(crate) async fn ack_messages(&self, run: String, through: i64, now: i64) -> Result<()> {
        self.call(move |db| db.mark_read(&run, through, now)).await
    }
}

impl Db {
    fn mark_read(&mut self, run: &str, through: i64, now: i64) -> Result<()> {
        let (through, now) = self
            .unsaved_reads
            .get(run)
            .copied()
            .unwrap_or_default()
            .max((through, now));
        let result = self.conn.execute(
                "UPDATE events SET delivered_ms = ?3 WHERE run_id = ?1 AND seq <= ?2
                 AND delivered_ms IS NULL AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'",
                params![run, through, now],
            );
        if result.is_err() {
            self.unsaved_reads.insert(run.into(), (through, now));
        } else {
            self.unsaved_reads.remove(run);
        }
        result?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::messages::message;
    use std::time::{Duration, Instant};

    #[tokio::test]
    async fn a_failed_read_mark_only_retries_the_write() -> Result<()> {
        let store = Store::open(":memory:".as_ref()).await?;
        store.write(vec![sent("w1", "lead", "done")]).await?;
        store.call(|db| Ok(db.conn.execute_batch(
            "CREATE TRIGGER fail BEFORE UPDATE OF delivered_ms ON events BEGIN SELECT raise(FAIL,'full'); END;"
        )?)).await?;
        let pending = || store.pending_messages("r".into(), 2000);
        let first = pending().await?.0;
        let through = first[0]["seq"].as_i64().unwrap();
        assert!(store.ack_messages("r".into(), through, 2000).await.is_err());
        store.write(vec![sent("w2", "lead", "done")]).await?;
        assert_eq!(pending().await?.0.len(), 1);
        store
            .call(|db| Ok(db.conn.execute_batch("DROP TRIGGER fail")?))
            .await?;
        assert_eq!(pending().await?.0[0]["from"], "w2");
        let saved = store
            .call(|db| {
                Ok(db.conn.query_row(
                    "SELECT count(*) FROM events WHERE delivered_ms IS NOT NULL",
                    [],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .await?;
        assert_eq!(saved, 1);
        Ok(())
    }

    #[tokio::test]
    async fn active_runs_keep_old_questions_and_unread_messages() -> Result<()> {
        let store = Store::open(":memory:".as_ref()).await?;
        store
            .write(vec![
                sent("w1", "lead", "question"),
                sent("lead", "w2", "note"),
                sent("w3", "lead", "done"),
            ])
            .await?;
        store.ack_messages("r".into(), 1, 1001).await?;
        let now = 31 * RETENTION_MS;
        store.prune(now, vec!["r".into()]).await?;
        let rows = store.replay_page(0, 3, None).await?;
        assert_eq!(rows.len(), 3);
        store.prune(now, vec![]).await?;
        assert!(store.replay_page(0, 3, None).await?.is_empty());
        Ok(())
    }

    fn sent(from: &str, to: &str, kind: &str) -> Value {
        let mut row = message("r", from, to, kind, kind);
        row["msg"]["ts_ms"] = 1_000.into();
        if to.starts_with('w') {
            row["resume"] = json!([{"id":to}]);
        }
        row
    }

    fn asked(from: &str, to: &str) -> Value {
        let mut row = sent(from, to, "question");
        let mut inboxes = vec![json!({"id":from})];
        if to != "lead" {
            inboxes.push(json!({"id":to}));
        }
        row["resume"] = inboxes.into();
        row
    }

    fn answer(from: &str, to: &str, re: i64) -> Value {
        let mut row = sent(from, to, "answer");
        row["msg"]["re"] = re.into();
        row
    }

    fn done(from: &str, replies_to: &[i64]) -> Value {
        let mut row = sent(from, "lead", "done");
        row["msg"]["status"] = "idle".into();
        row["msg"]["replies_to"] = json!(replies_to);
        row
    }

    async fn write(store: &Store, row: Value) -> Result<i64> {
        let rows = store.write(vec![row]).await?;
        Ok(rows[0]["msg"]["seq"].as_i64().unwrap())
    }

    async fn refused(store: &Store, row: Value) -> String {
        store.write(vec![row]).await.unwrap_err().to_string()
    }

    async fn read(store: &Store, id: &str, seq: i64) {
        store
            .worker_receipt("r".into(), id.into(), None, Some((seq, vec![seq])), 1)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_rejected_answer_leaves_its_question_open_and_due() -> Result<()> {
        let store = Store::open(MEMORY_PATH.as_ref()).await?;
        let question = write(&store, asked("w1", "w2")).await?;
        let lost = write(&store, answer("w2", "w1", question)).await?;
        assert!(store.due_questions(i64::MAX).await?.is_empty());
        let again = refused(&store, answer("w2", "w1", question)).await;
        assert!(
            again.contains(&format!("answered by w2 in #{lost}")),
            "{again}"
        );
        // Nor is it the user's to answer.
        let refer = || store.refer_question("r".into(), "w1".into(), question);
        let answered = refer().await.unwrap_err().to_string();
        assert!(answered.contains("already answered"), "{answered}");
        store
            .reject_delivery("r".into(), "w1".into(), lost, 5_000)
            .await?;
        assert!(store.due_questions(124_999).await?.is_empty());
        assert_eq!(store.due_questions(125_000).await?.len(), 1);
        let pending = store.worker_pending("r".into()).await?;
        let open = pending.iter().filter(|(_, msg)| msg["seq"] == question);
        assert_eq!(open.count(), 2, "with its asker and the one it went to");
        assert_eq!(refer().await?.len(), 1);
        let kept = write(&store, answer("w2", "w1", question)).await?;
        let again = refused(&store, answer("w2", "w1", question)).await;
        assert!(again.contains(&format!("in #{kept}")), "{again}");
        // Only the message that arrived can have a reply.
        read(&store, "w1", kept).await;
        let result = store.write(vec![done("w1", &[lost, kept])]).await?;
        assert_eq!(result[0]["msg"]["replies_to"], json!([kept]));
        store.close().await
    }

    #[tokio::test]
    async fn a_result_names_only_what_its_agent_read_and_has_not_answered() -> Result<()> {
        let store = Store::open(MEMORY_PATH.as_ref()).await?;
        let mine = write(&store, sent("lead", "w1", "note")).await?;
        let other = write(&store, sent("lead", "w2", "note")).await?;
        let mut elsewhere = sent("lead", "w1", "note");
        elsewhere["msg"]["run"] = "other".into();
        let elsewhere = write(&store, elsewhere).await?;
        let mut everyone = sent("lead", "*", "note");
        everyone["resume"] = json!([{"id":"w1"},{"id":"w2"}]);
        let everyone = write(&store, everyone).await?;
        let named = async |id: &str, seqs: &[i64]| -> Result<Value> {
            let mut result = done(id, seqs);
            result["msg"]["kind"] = "note".into();
            let row = store.write(vec![result]).await?.remove(0);
            Ok(row["msg"]["replies_to"].clone())
        };
        // Not delivered yet, for another worker, in another run and long erased.
        let wrong = [mine, other, elsewhere, 9_999];
        assert_eq!(named("w1", &wrong).await?, json!([]));
        read(&store, "w1", everyone).await;
        let all = [mine, other, everyone];
        assert_eq!(named("w1", &all).await?, json!([mine, everyone]));
        assert_eq!(named("w1", &all).await?, json!([]), "each has one reply");
        // The broadcast is still unread by the other agent, and then its to answer.
        assert_eq!(named("w2", &[everyone]).await?, json!([]));
        read(&store, "w2", everyone).await;
        assert_eq!(named("w2", &all).await?, json!([other, everyone]));
        store.close().await
    }

    /// What 1.0.2 left behind: a question with two answers, one whose answer was still on its way,
    /// one answered through its copy, and one nobody answered. No row names what it replies to.
    #[tokio::test]
    async fn an_old_ledger_keeps_its_questions_and_their_first_answers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        Store::open(&path).await?.close().await?;
        let old = Connection::open(&path)?;
        let version = user_version(&old)?;
        let add =
            |seq: i64, msg: Value, inboxes: &[&str]| -> Result<()> {
                let agent = match msg["from"].as_str() {
                    Some("lead") => &msg["to"],
                    _ => &msg["from"],
                };
                old.execute(
                "INSERT INTO events (seq,source,run_id,agent_id,kind,ts_ms,recv_ms,message,dkey)
                 VALUES (?1,'message','r',?2,?3,1,1,?4,?5)",
                params![seq, agent.as_str(), msg["kind"].as_str(), msg, format!("k{seq}")],
            )?;
                for id in inboxes {
                    old.execute(
                    "INSERT INTO worker_inbox (seq,run_id,agent_id,resume) VALUES (?1,'r',?2,?3)",
                    params![seq, id, json!({"id":id,"session":"s","delivered_seq":3})],
                )?;
                }
                Ok(())
            };
        let msg = |row: Value| row["msg"].clone();
        let mut copy = msg(sent("w1", "lead", "question"));
        copy["escalated_from"] = 6.into();
        let mut by_user = msg(answer("lead", "w1", 1));
        by_user["by"] = "user".into();
        add(1, msg(asked("w1", "lead")), &[])?;
        add(2, by_user, &[])?;
        add(3, msg(answer("lead", "w1", 1)), &[])?;
        add(4, msg(asked("w1", "lead")), &["w1"])?;
        add(5, msg(answer("lead", "w1", 4)), &["w1"])?;
        add(6, msg(asked("w1", "w2")), &["w1"])?;
        add(7, copy, &[])?;
        add(8, msg(answer("lead", "w1", 7)), &["w1"])?;
        add(9, msg(asked("w1", "lead")), &["w1"])?;
        add(10, msg(asked("w3", "lead")), &["w3"])?;
        add(11, msg(sent("w3", "lead", "done")), &[])?;
        drop(old);

        let store = Store::open(&path).await?;
        assert_eq!(user_version(&Connection::open(&path)?)?, version);
        for (from, re, first) in [
            ("lead", 1, "the user in #2"),
            ("lead", 4, "the Orchestrator in #5"),
            ("lead", 7, "the Orchestrator in #8"),
            ("w2", 6, "the Orchestrator in #8"),
        ] {
            let error = refused(&store, answer(from, "w1", re)).await;
            assert!(error.contains(first), "{error}");
        }
        let ended = refused(&store, answer("lead", "w3", 10)).await;
        assert!(ended.contains("closed"), "{ended}");
        // Both answers still arrive, and only the unanswered question is still open.
        let pending = store.worker_pending("r".into()).await?;
        let mut waiting: Vec<_> = pending
            .iter()
            .filter(|(info, _)| info["id"] == "w1")
            .map(|(_, msg)| msg["seq"].as_i64().unwrap())
            .collect();
        assert_eq!(waiting, [5, 8, 9]);
        read(&store, "w1", 8).await;
        write(&store, answer("lead", "w1", 9)).await?;
        waiting.clear();
        for (info, msg) in store.worker_pending("r".into()).await? {
            if info["id"] == "w1" {
                waiting.push(msg["seq"].as_i64().unwrap());
            }
        }
        assert_eq!(waiting, [12]);
        store.close().await
    }

    /// Fills run `r` with `rows` rows shaped like a long session: almost all file changes, 100
    /// answered questions, half of them through a copy to the Orchestrator, after 22 that are still
    /// open in inboxes. A fifth of the rows belong to another run. It has no message index, like any
    /// ledger 1.0.2 left behind. Returns the open questions.
    fn long_session(path: &Path, rows: i64) -> Result<Vec<i64>> {
        let mut ledger = Connection::open(path)?;
        let tx = ledger.transaction()?;
        let mut open = Vec::new();
        {
            let mut file = tx.prepare(
                "INSERT INTO events (source,run_id,agent_id,kind,ts_ms,recv_ms,file_path,dkey)
                 VALUES ('file',?1,'w1','change',1,1,'t/x',?2)",
            )?;
            let mut said = tx.prepare(
                "INSERT INTO events (source,run_id,agent_id,kind,ts_ms,recv_ms,message,dkey)
                 VALUES ('message','r',?1,?2,1,1,?3,?4) RETURNING seq",
            )?;
            let mut inbox = tx.prepare(
                "INSERT INTO worker_inbox (seq,run_id,agent_id,resume) VALUES (?1,'r',?2,?3)",
            )?;
            let mut add = |row: Value| -> Result<i64> {
                let msg = &row["msg"];
                let agent = match msg["from"].as_str() {
                    Some("lead") => &msg["to"],
                    _ => &msg["from"],
                };
                let key = uuid::Uuid::new_v4().to_string();
                Ok(said.query_row(
                    params![agent.as_str(), msg["kind"].as_str(), msg, key],
                    |r| r.get(0),
                )?)
            };
            let mut files = |run: &str, count: i64| -> Result<()> {
                for _ in 0..count {
                    file.execute(params![run, uuid::Uuid::new_v4().to_string()])?;
                }
                Ok(())
            };
            let between = rows * 4 / 5 / 122;
            for n in 0..122 {
                let (asker, peer) = (format!("w{}", n % 7 + 1), format!("w{}", n % 7 + 2));
                let question = add(asked(&asker, &peer))?;
                files("r", between / 2)?;
                if n < 22 {
                    for id in [&asker, &peer] {
                        inbox.execute(params![question, id, json!({"id":id,"session":"s"})])?;
                    }
                    open.push(question);
                } else if n % 2 == 0 {
                    add(answer(&peer, &asker, question))?;
                } else {
                    let mut copy = sent(&asker, "lead", "question");
                    copy["msg"]["escalated_from"] = question.into();
                    let copy = add(copy)?;
                    add(answer("lead", &asker, copy))?;
                }
                files("r", between - between / 2)?;
            }
            files("other", rows / 5)?;
        }
        tx.execute_batch("DROP INDEX events_messages")?;
        tx.commit()?;
        Ok(open)
    }

    /// The processor time of this process. Other programs on a busy machine do not add to it.
    fn busy() -> Duration {
        let mut time = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: the clock only writes to `time`.
        let read = unsafe { libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, &mut time) };
        assert_eq!(read, 0);
        Duration::new(time.tv_sec as u64, time.tv_nsec as u32)
    }

    /// Every message query a busy daemon runs on its one store thread, with the time each took.
    async fn message_queries(store: &Store, open: &[i64]) -> Result<Vec<(&'static str, Duration)>> {
        let mut took = Vec::new();
        let run = || "r".to_owned();
        let first = open[0];
        // The first open question is from w1 to w2.
        let start = busy();
        store
            .question(run(), "w2".into(), "w1".into(), first)
            .await?;
        took.push(("question", busy() - start));
        let start = busy();
        assert_eq!(store.worker_pending(run()).await?.len(), 44);
        took.push(("worker_pending", busy() - start));
        let start = busy();
        read(store, "w2", first).await;
        took.push(("worker_receipt", busy() - start));
        let start = busy();
        let ids = store.asked_lead(run(), "w1".into(), vec![first]).await?;
        assert!(ids.is_empty());
        took.push(("asked_lead", busy() - start));
        let start = busy();
        let referred = store.refer_question(run(), "w1".into(), first).await?;
        assert_eq!(referred.len(), 1);
        took.push(("refer_question", busy() - start));
        let start = busy();
        assert_eq!(store.referred(run(), None).await?.len(), 1);
        took.push(("referred", busy() - start));
        let start = busy();
        assert_eq!(store.end_referrals(run(), vec![first]).await?.len(), 1);
        took.push(("end_referrals", busy() - start));
        let start = busy();
        let sent = write(store, answer("w2", "w1", first)).await?;
        took.push(("answer", busy() - start));
        let start = busy();
        store.reject_delivery(run(), "w1".into(), sent, 1).await?;
        took.push(("reject_delivery", busy() - start));
        let start = busy();
        store.pending_messages(run(), i64::MAX).await?;
        took.push(("pending_messages", busy() - start));
        let start = busy();
        store.write(vec![done("w2", &[first, open[7]])]).await?;
        took.push(("done", busy() - start));
        let start = busy();
        store.close_questions(run(), "w1".into()).await?;
        took.push(("close_questions", busy() - start));
        Ok(took)
    }

    /// A long session must not slow the one thread that every send, stop and receipt waits for.
    #[tokio::test]
    async fn a_long_session_keeps_message_queries_short() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        Store::open(&path).await?.close().await?;
        let open = long_session(&path, 20_000)?;
        let store = Store::open(&path).await?;
        let took = message_queries(&store, &open).await?;
        let total: Duration = took.iter().map(|(_, time)| *time).sum();
        assert!(total < Duration::from_millis(500), "{took:?}");
        // 1.0.2 refuses a ledger with a higher version.
        assert_eq!(user_version(&Connection::open(&path)?)?, 18);
        store.close().await
    }

    /// The same on a ledger of the size the owner had, printed for a before and after.
    #[tokio::test]
    #[ignore = "measures a 130,000 row ledger"]
    async fn message_query_times_on_a_large_ledger() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        Store::open(&path).await?.close().await?;
        let open = long_session(&path, 130_000)?;
        let start = Instant::now();
        let store = Store::open(&path).await?;
        println!(
            "{:>18} {:>10.2} ms",
            "open",
            start.elapsed().as_secs_f64() * 1e3
        );
        for (name, time) in message_queries(&store, &open).await? {
            println!("{name:>18} {:>10.2} ms", time.as_secs_f64() * 1e3);
        }
        store.close().await
    }
}
