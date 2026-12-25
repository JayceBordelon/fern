//! The searchable record of what happened in a workspace. Daemon telemetry and desktop events share the
//! `events` table and its sequence, so one cursor orders both and a deletion leaves no second copy.
//!
//! A request is one flat object with an `op`, its `workspace_id` and its `profile_id`.
//!
//! - `append` stores one event and replies `{event_id, seq, created}`. Sending it again changes nothing.
//! - `search` and `export` reply `{items, next}`, oldest first. Pass `next` as `after` to read on.
//! - `delete` removes the events that match every given field and replies `{deleted}`. What the open
//!   session works with stays in the table and only leaves the log.
use anyhow::{Context, Result, bail, ensure};
use rusqlite::types::Value as Sql;
use rusqlite::{Connection, OptionalExtension, Transaction, params, params_from_iter};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::store::query_json;

/// How long desktop events stay. Daemon telemetry keeps its shorter limit in the store.
const RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const PAGE: i64 = 100;
const MAX_PAGE: i64 = 500;
const MAX_WORD: usize = 128;
/// The workspace of an event that was deleted from the log, although the open session still needs it.
/// No workspace has this number, and unlike an event without one it is never filed again.
const HIDDEN: i64 = 0;
/// The source of Fern's own telemetry. No caller can claim it.
const TELEMETRY: &str = "garden";

/// What v10 adds. Every event stored before it was telemetry. Preserve its stored source name.
pub(crate) const SCHEMA: &str = "
ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'garden';
ALTER TABLE events ADD COLUMN source_seq INTEGER;
ALTER TABLE events ADD COLUMN event_id TEXT;
ALTER TABLE events ADD COLUMN parent_id TEXT;
ALTER TABLE events ADD COLUMN turn_id TEXT;
ALTER TABLE events ADD COLUMN attempt_id TEXT;
ALTER TABLE events ADD COLUMN model TEXT;
ALTER TABLE events ADD COLUMN status TEXT;
ALTER TABLE events ADD COLUMN scope INTEGER;
UPDATE events SET event_id = dkey, status = CASE ok WHEN 1 THEN 'succeeded' WHEN 0 THEN 'failed' END;
CREATE INDEX events_scope ON events (scope) WHERE scope IS NOT NULL;
CREATE TABLE ledger_scopes (id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, profile_id TEXT NOT NULL, UNIQUE (workspace_id, profile_id));
CREATE TABLE ledger_agents (run_id TEXT NOT NULL, agent_id TEXT NOT NULL, scope INTEGER NOT NULL, PRIMARY KEY (run_id, agent_id)) WITHOUT ROWID;
CREATE TABLE ledger_deleted (dkey TEXT PRIMARY KEY NOT NULL, deleted_ms INTEGER NOT NULL) WITHOUT ROWID;
";

/// What a source can say about an event. Reads and deletions match the same fields exactly.
const FIELDS: [&str; 13] = [
    "source",
    "kind",
    "event_id",
    "parent_id",
    "run_id",
    "session_id",
    "turn_id",
    "attempt_id",
    "agent_id",
    "model",
    "harness",
    "tool",
    "status",
];
/// What every request carries.
const ENVELOPE: [&str; 3] = ["op", "workspace_id", "profile_id"];

const INSERT: &str = "INSERT INTO events (source, kind, event_id, parent_id, run_id, session_id, turn_id, attempt_id, agent_id, model, harness, tool, status, source_seq, tok_in, tok_out, dkey, scope, ts_ms, recv_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20) ON CONFLICT (dkey) DO NOTHING RETURNING seq";
/// Finds a repeated event by the first 17 values of `INSERT`. Only the times can differ.
const REPEATED: &str = "SELECT seq FROM events WHERE source IS ?1 AND kind IS ?2 AND event_id IS ?3 AND parent_id IS ?4 AND run_id IS ?5 AND session_id IS ?6 AND turn_id IS ?7 AND attempt_id IS ?8 AND agent_id IS ?9 AND model IS ?10 AND harness IS ?11 AND tool IS ?12 AND status IS ?13 AND source_seq IS ?14 AND tok_in IS ?15 AND tok_out IS ?16 AND dkey = ?17";
const ITEM: &str = "1 AS version, tok_in, tok_out, estimated_usd, seq, event_id, parent_id, source, CASE source WHEN 'garden' THEN seq ELSE source_seq END AS source_seq, run_id, NULLIF(session_id, '') AS session_id, turn_id, attempt_id, agent_id, model, harness, kind, tool, status, ts_ms, recv_ms";
/// The names a query looks through. Ids have exact filters instead.
const NAMES: &str = "lower(concat_ws(' ', kind, tool, status, source, harness, model, agent_id))";

/// Runs one request on the store thread. Errors never repeat what the caller sent.
pub(crate) fn apply(conn: &mut Connection, request: Value) -> Result<Value> {
    match request["op"].as_str() {
        Some("append") => append(conn, &request),
        Some("search" | "export") => page(conn, &request),
        Some("delete") => delete(conn, &request),
        _ => bail!("ledger: unknown operation"),
    }
}

fn append(conn: &mut Connection, request: &Value) -> Result<Value> {
    let tx = conn.transaction()?;
    let reply = append_in(&tx, request)?;
    tx.commit()?;
    Ok(reply)
}

pub(crate) fn append_in(tx: &Transaction<'_>, request: &Value) -> Result<Value> {
    only(request, &["source_seq", "ts_ms", "tok_in", "tok_out"])?;
    let (workspace, profile) = scope(request)?;
    let id = word(request, "event_id")?;
    word(request, "kind")?;
    ensure!(
        !matches!(word(request, "source")?, TELEMETRY | "message"),
        "ledger: only Fern records telemetry and agent messages"
    );
    let mut row = Vec::with_capacity(FIELDS.len() + 5);
    for field in FIELDS {
        row.push(match &request[field] {
            Value::Null => Sql::Null,
            _ => Sql::Text(word(request, field)?.to_owned()),
        });
    }
    for field in ["source_seq", "tok_in", "tok_out"] {
        row.push(integer(request, field)?.map_or(Sql::Null, Sql::Integer));
    }
    // Ids are unique inside a workspace, so the key that rejects repeats covers the scope too.
    let dkey = format!(
        "{:x}",
        Sha256::digest(format!("{profile}/{workspace}/{id}"))
    );
    let now = crate::now_ms();
    let ts = integer(request, "ts_ms")?.map_or(now, |ts| ts.min(now));

    let deleted = tx
        .prepare_cached("SELECT 1 FROM ledger_deleted WHERE dkey = ?1")?
        .exists([dkey.as_str()])?;
    if deleted {
        return Ok(json!({"event_id": id, "seq": null, "created": false}));
    }
    tx.prepare_cached(
        "INSERT OR IGNORE INTO ledger_scopes (workspace_id, profile_id) VALUES (?1, ?2)",
    )?
    .execute([workspace, profile])?;
    let scope = tx
        .prepare_cached("SELECT id FROM ledger_scopes WHERE workspace_id = ?1 AND profile_id = ?2")?
        .query_row([workspace, profile], |row| row.get::<_, i64>(0))?;
    row.extend([
        Sql::Text(dkey),
        Sql::Integer(scope),
        Sql::Integer(ts),
        Sql::Integer(now),
    ]);
    let created = tx
        .prepare_cached(INSERT)?
        .query_row(params_from_iter(&row), |row| row.get::<_, i64>(0))
        .optional()?;
    let Some(seq) = created else {
        let seq = tx
            .prepare_cached(REPEATED)?
            .query_row(params_from_iter(&row[..17]), |row| row.get::<_, i64>(0))
            .optional()?
            .context("ledger: event_id already names a different event")?;
        return Ok(json!({"event_id": id, "seq": seq, "created": false}));
    };
    if let Some(run) = request["run_id"].as_str() {
        // Telemetry calls the driver main.
        let agent = request["agent_id"]
            .as_str()
            .filter(|agent| *agent != "driver")
            .unwrap_or("main");
        bind(tx, run, agent, scope)?;
    }
    Ok(json!({"event_id": id, "seq": seq, "created": true}))
}

/// Telemetry carries a run and an agent but no workspace, so it follows the events that have one. The driver
/// speaks for its whole run. A worker speaks only for itself, because it can work in another folder.
/// The latest workspace wins, so a chat can resume in a recreated folder. Filed events stay where they are.
fn bind(tx: &Transaction<'_>, run: &str, agent: &str, scope: i64) -> Result<()> {
    let bound = tx
        .prepare_cached(
            "SELECT 1 FROM ledger_agents WHERE run_id = ?1 AND agent_id = ?2 AND scope = ?3",
        )?
        .exists(params![run, agent, scope])?;
    if !bound {
        tx.execute(
            "INSERT OR REPLACE INTO ledger_agents (run_id, agent_id, scope) VALUES (?1, ?2, ?3)",
            params![run, agent, scope],
        )?;
        tx.execute(
            "UPDATE events SET scope = ?3 WHERE run_id = ?1 AND scope IS NULL AND (?2 = 'main' OR agent_id = ?2)",
            params![run, agent, scope],
        )?;
    }
    Ok(())
}

/// Forgets where an agent worked once no event there names its run, then any workspace without events.
/// The next event brings both back.
fn forget(tx: &Transaction<'_>) -> Result<()> {
    // Left alone, SQLite would walk every event of the workspace for each agent.
    tx.execute(
        "DELETE FROM ledger_agents WHERE NOT EXISTS (SELECT 1 FROM events INDEXED BY events_run WHERE events.run_id = ledger_agents.run_id AND events.scope = ledger_agents.scope)",
        [],
    )?;
    tx.execute(
        "DELETE FROM ledger_scopes WHERE NOT EXISTS (SELECT 1 FROM events WHERE events.scope = ledger_scopes.id)",
        [],
    )?;
    Ok(())
}

fn page(conn: &Connection, request: &Value) -> Result<Value> {
    only(request, &["query", "after", "limit"])?;
    let (mut matching, mut values) = selection(request)?;
    if let Some(query) = request.get("query") {
        let query = query
            .as_str()
            .filter(|query| query.len() <= MAX_WORD)
            .context("ledger: query must be a short text")?;
        for part in query.split_whitespace() {
            matching.push_str(&format!(" AND instr({NAMES}, ?) > 0"));
            values.push(Sql::Text(part.to_lowercase()));
        }
    }
    let after = integer(request, "after")?.unwrap_or(0);
    let limit = integer(request, "limit")?
        .unwrap_or(PAGE)
        .clamp(1, MAX_PAGE);
    // One row past the limit tells whether another page follows.
    values.extend([Sql::Integer(after), Sql::Integer(limit + 1)]);
    let mut items = query_json(
        conn,
        &format!("SELECT {ITEM} FROM events WHERE {matching} AND seq > ? ORDER BY seq LIMIT ?"),
        params_from_iter(values),
    )?;
    let more = items.len() > limit as usize;
    items.truncate(limit as usize);
    let next = items
        .last()
        .filter(|_| more)
        .map(|item| item["seq"].clone());
    Ok(json!({"items": items, "next": next}))
}

fn delete(conn: &mut Connection, request: &Value) -> Result<Value> {
    only(request, &[])?;
    let (matching, values) = selection(request)?;
    let now = crate::now_ms();
    let tx = conn.transaction()?;
    // Remember the hashed keys, so a late retry cannot bring a deleted event back.
    tx.execute(
        &format!("INSERT OR IGNORE INTO ledger_deleted (dkey, deleted_ms) SELECT dkey, {now} FROM events WHERE {matching}"),
        params_from_iter(&values),
    )?;
    let mut deleted = tx.execute(
        &format!(
            "UPDATE events SET scope = {HIDDEN} WHERE {matching} AND {}",
            crate::store::NEEDED
        ),
        params_from_iter(&values),
    )?;
    deleted += tx.execute(
        &format!("DELETE FROM events WHERE {matching}"),
        params_from_iter(&values),
    )?;
    forget(&tx)?;
    // Erasing a workspace or one of its runs also erases the task text of earlier sessions there, and
    // what its project recorded about tasks.
    if FIELDS
        .iter()
        .all(|field| *field == "run_id" || request.get(field).is_none())
    {
        let (workspace, _) = scope(request)?;
        let run = request["run_id"].as_str();
        crate::store::tasks::erase(&tx, workspace, run)?;
        crate::store::attempts::erase(&tx, workspace, run)?;
    }
    tx.commit()?;
    Ok(json!({"deleted": deleted}))
}

/// Drops desktop events and deletion marks that are past their month, and what only they still used.
pub(crate) fn prune(tx: &Transaction<'_>, now: i64) -> Result<()> {
    let cutoff = now - RETENTION_MS;
    tx.execute(
        "DELETE FROM events WHERE ts_ms < ?1 AND source <> 'garden'",
        [cutoff],
    )?;
    tx.execute("DELETE FROM ledger_deleted WHERE deleted_ms < ?1", [cutoff])?;
    forget(tx)
}

/// Refuses any other field, because ignoring one could widen a search or a deletion.
fn only(request: &Value, extra: &[&str]) -> Result<()> {
    let fields = request
        .as_object()
        .context("ledger: a request must be an object")?;
    ensure!(
        fields.keys().map(String::as_str).all(|field| {
            ENVELOPE.contains(&field) || FIELDS.contains(&field) || extra.contains(&field)
        }),
        "ledger: the request has a field this operation does not use"
    );
    Ok(())
}

pub(crate) fn scope(request: &Value) -> Result<(&str, &str)> {
    let workspace = request["workspace_id"]
        .as_str()
        .filter(|id| {
            id.strip_prefix("ws-").is_some_and(|hash| {
                hash.len() == 64
                    && hash
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
        })
        .context("ledger: workspace_id must be ws- and 64 hex digits")?;
    let profile = request["profile_id"]
        .as_str()
        .filter(|id| *id == "local")
        .context("ledger: profile_id must be local")?;
    Ok((workspace, profile))
}

/// The scope and every field the request names, as one condition. A field that is there but empty is an
/// error, so a missing id never turns into a match on everything.
fn selection(request: &Value) -> Result<(String, Vec<Sql>)> {
    let (workspace, profile) = scope(request)?;
    let mut matching =
        "scope = (SELECT id FROM ledger_scopes WHERE workspace_id = ? AND profile_id = ?)"
            .to_owned();
    let mut values = vec![
        Sql::Text(workspace.to_owned()),
        Sql::Text(profile.to_owned()),
    ];
    for field in FIELDS {
        if request.get(field).is_some() {
            values.push(Sql::Text(word(request, field)?.to_owned()));
            matching.push_str(&format!(" AND {field} = ?"));
        }
    }
    Ok((matching, values))
}

/// One short word without spaces or slashes, so no prompt, path or argument fits.
fn word<'a>(request: &'a Value, field: &str) -> Result<&'a str> {
    request[field]
        .as_str()
        .filter(|text| {
            (1..=MAX_WORD).contains(&text.len())
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.:[]-".contains(&byte))
        })
        .with_context(|| format!("ledger: {field} must be one short word"))
}

fn integer(request: &Value, field: &str) -> Result<Option<i64>> {
    match &request[field] {
        Value::Null => Ok(None),
        value => value
            .as_i64()
            .filter(|number| *number >= 0)
            .map(Some)
            .with_context(|| format!("ledger: {field} must be a whole number")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use std::path::Path;

    const DAY: i64 = 24 * 60 * 60 * 1000;

    async fn memory() -> Store {
        Store::open(Path::new(":memory:")).await.unwrap()
    }

    fn with(mut base: Value, fields: Value) -> Value {
        for (field, value) in fields.as_object().unwrap() {
            base[field] = value.clone();
        }
        base
    }

    /// A request from the workspace whose id repeats `digit`.
    fn request(digit: &str, op: &str, fields: Value) -> Value {
        let workspace = format!("ws-{}", digit.repeat(64));
        with(
            json!({"op": op, "workspace_id": workspace, "profile_id": "local"}),
            fields,
        )
    }

    fn event(digit: &str, id: &str, fields: Value) -> Value {
        let base = json!({"event_id": id, "source": "desktop", "kind": "tool.finished"});
        request(digit, "append", with(base, fields))
    }

    fn telemetry(run: &str, dkey: &str, fields: Value) -> Value {
        let base = json!({
            "run_id": run, "agent_id": "w1", "session_id": "", "harness": "codex", "kind": "tool",
            "ts_ms": 1000, "recv_ms": 1000, "dkey": dkey, "tool": "Bash", "ok": 1
        });
        json!({"event": with(base, fields)})
    }

    fn ids(reply: &Value) -> Vec<&str> {
        let items = reply["items"].as_array().unwrap();
        items
            .iter()
            .map(|item| item["event_id"].as_str().unwrap())
            .collect()
    }

    #[tokio::test]
    async fn repeating_an_event_changes_nothing() -> Result<()> {
        let store = memory().await;
        let first = event(
            "a",
            "e1",
            json!({
                "parent_id": "e0", "run_id": "r1", "session_id": "s1", "turn_id": "t1", "attempt_id": "t1.2",
                "agent_id": "w1", "model": "claude-opus-5-5[1m]", "harness": "claude", "tool": "Bash",
                "status": "succeeded", "source_seq": 7, "ts_ms": 5
            }),
        );
        let stored = store.ledger(first.clone()).await?;
        assert_eq!(stored["created"], true);
        assert_eq!(
            store.ledger(first.clone()).await?,
            json!({"event_id": "e1", "seq": stored["seq"], "created": false})
        );
        // The same id with other contents is a mistake, not a repeat.
        for change in [
            json!({"status": "failed"}),
            json!({"source_seq": 8}),
            json!({"turn_id": null}),
        ] {
            assert!(store.ledger(with(first.clone(), change)).await.is_err());
        }
        let ahead = crate::now_ms() + DAY;
        let later = store
            .ledger(event("a", "e2", json!({"ts_ms": ahead})))
            .await?;
        assert!(later["seq"].as_i64() > stored["seq"].as_i64());

        let found = store.ledger(request("a", "search", json!({}))).await?;
        assert_eq!(ids(&found), ["e1", "e2"]);
        assert_eq!(found["next"], Value::Null);
        let received = found["items"][0]["recv_ms"].clone();
        assert_eq!(
            found["items"][0],
            json!({
                "version":1, "tok_in":null, "tok_out":null, "seq": stored["seq"], "event_id": "e1", "parent_id": "e0", "source": "desktop", "source_seq": 7,
                "run_id": "r1", "session_id": "s1", "turn_id": "t1", "attempt_id": "t1.2", "agent_id": "w1",
                "model": "claude-opus-5-5[1m]", "harness": "claude", "kind": "tool.finished", "tool": "Bash",
                "status": "succeeded", "ts_ms": 5, "recv_ms": received
            })
        );
        // A clock that runs ahead cannot keep an event past its month.
        assert_eq!(found["items"][1]["ts_ms"], found["items"][1]["recv_ms"]);
        store.close().await
    }

    #[tokio::test]
    async fn a_workspace_cannot_see_or_delete_another() -> Result<()> {
        let store = memory().await;
        for digit in ["a", "b"] {
            let reply = store.ledger(event(digit, "same", json!({}))).await?;
            assert_eq!(reply["created"], true);
        }
        let removed = store.ledger(request("a", "delete", json!({}))).await?;
        assert_eq!(removed, json!({"deleted": 1}));
        let left = store.ledger(request("b", "search", json!({}))).await?;
        assert_eq!(ids(&left), ["same"]);

        for scope in [
            json!({"workspace_id": null}),
            json!({"workspace_id": "/tmp/project"}),
            json!({"workspace_id": "ws-b"}),
            json!({"workspace_id": format!("ws-{}", "B".repeat(64))}),
            json!({"profile_id": null}),
            json!({"profile_id": "other"}),
        ] {
            for refused in [
                event("b", "e1", scope.clone()),
                request("b", "search", scope.clone()),
                request("b", "export", scope.clone()),
                request("b", "delete", scope.clone()),
            ] {
                assert!(store.ledger(refused).await.is_err());
            }
        }
        assert!(store.ledger(request("b", "drop", json!({}))).await.is_err());
        assert!(store.ledger(json!("search")).await.is_err());
        store.close().await
    }

    #[tokio::test]
    async fn telemetry_follows_its_agent_into_a_workspace() -> Result<()> {
        let store = memory().await;
        let driver = json!({"run_id": "r1", "agent_id": "driver"});
        store
            .write(vec![
                json!({"agent": {"run_id": "r1", "agent_id": "w1", "model": "gpt-6.3-astra"}}),
                telemetry("r1", "early", json!({})),
                telemetry("r2", "unnamed", json!({})),
            ])
            .await?;
        let search = |digit: &'static str| store.ledger(request(digit, "search", json!({})));
        assert!(ids(&search("a").await?).is_empty());

        store.ledger(event("a", "opened", driver.clone())).await?;
        let end = telemetry("r1", "ended", json!({"kind": "agent_end", "ok": 0}));
        store.write(vec![end]).await?;
        let found = search("a").await?;
        assert_eq!(ids(&found), ["early", "opened", "ended"]);
        let early = &found["items"][0];
        assert_eq!(early["source"], "garden");
        assert_eq!(early["source_seq"], early["seq"]);
        assert_eq!(early["model"], "gpt-6.3-astra");
        assert_eq!(early["session_id"], Value::Null);
        assert_eq!(early["status"], "succeeded");
        assert_eq!(found["items"][2]["status"], "failed");

        // A worker in another folder takes only its own telemetry there.
        let worker = json!({"run_id": "r1", "agent_id": "w1"});
        store.ledger(event("b", "started", worker)).await?;
        store
            .write(vec![
                telemetry("r1", "of-worker", json!({})),
                telemetry("r1", "of-driver", json!({"agent_id": "main"})),
                telemetry("r1", "of-subagent", json!({"agent_id": "a1"})),
            ])
            .await?;
        assert_eq!(ids(&search("b").await?), ["started", "of-worker"]);
        let whole = ["early", "opened", "ended", "of-driver", "of-subagent"];
        assert_eq!(ids(&search("a").await?), whole);

        // A recreated folder gets a new id. It sees what its resumed chat does next and nothing older.
        store.ledger(event("c", "resumed", driver.clone())).await?;
        let late = store.ledger(event("a", "opened", driver)).await?;
        assert_eq!(late["created"], false);
        let next = telemetry("r1", "next", json!({"agent_id": "main"}));
        store.write(vec![next]).await?;
        assert_eq!(ids(&search("c").await?), ["resumed", "next"]);
        assert_eq!(ids(&search("a").await?), whole);

        // Stream subscribers replay telemetry, and no caller can pose as its source.
        assert_eq!(store.replay_page(0, 99, None).await?.len(), 7);
        let run = store.replay_page(0, 99, Some("r1".to_owned())).await?;
        assert_eq!(run.len(), 6);
        let forged = event("a", "forged", json!({"source": "garden"}));
        assert!(store.ledger(forged).await.is_err());
        store.close().await
    }

    #[tokio::test]
    async fn only_short_words_reach_the_database() -> Result<()> {
        let store = memory().await;
        for field in FIELDS {
            for value in [
                json!("CANARY words"),
                json!("/tmp/CANARY"),
                json!("CANARY\n"),
                json!("CANARY".repeat(30)),
                json!({"text": "CANARY"}),
                json!(7),
                json!(""),
            ] {
                let refused = store.ledger(event("a", "e1", json!({field: value}))).await;
                assert!(!format!("{:#}", refused.unwrap_err()).contains("CANARY"));
            }
        }
        for field in ["text", "prompt", "path", "title", "arguments", "CANARY"] {
            let refused = store
                .ledger(event("a", "e1", json!({field: "CANARY"})))
                .await;
            assert!(!format!("{:#}", refused.unwrap_err()).contains("CANARY"));
        }
        let found = store.ledger(request("a", "search", json!({}))).await?;
        assert!(ids(&found).is_empty());
        store.close().await
    }

    #[tokio::test]
    async fn pages_visit_every_match_once() -> Result<()> {
        let store = memory().await;
        for (id, tool) in [
            ("e0", "Bash"),
            ("e1", "Bash"),
            ("e2", "fileChange"),
            ("e3", "Bash"),
            ("e4", "Bash"),
        ] {
            store.ledger(event("a", id, json!({"tool": tool}))).await?;
        }
        let mut after = json!(0);
        let mut seen = Vec::new();
        while !after.is_null() {
            let page = json!({"after": after, "limit": 2, "query": ""});
            let found = store.ledger(request("a", "export", page)).await?;
            seen.extend(ids(&found).into_iter().map(str::to_owned));
            after = found["next"].clone();
        }
        assert_eq!(seen, ["e0", "e1", "e2", "e3", "e4"]);

        let search = |fields: Value| store.ledger(request("a", "search", fields));
        assert_eq!(ids(&search(json!({"tool": "fileChange"})).await?), ["e2"]);
        let words = json!({"query": "FILECHANGE  tool.fin"});
        assert_eq!(ids(&search(words).await?), ["e2"]);
        // Punctuation in a query is never a wildcard.
        for query in ["tool_finished", "%", "Bash fileChange"] {
            assert!(ids(&search(json!({"query": query})).await?).is_empty());
        }
        assert_eq!(ids(&search(json!({"limit": 0})).await?), ["e0"]);
        assert_eq!(ids(&search(json!({"limit": 9_999})).await?).len(), 5);
        for bad in [
            json!({"after": -1}),
            json!({"after": "1"}),
            json!({"limit": 1.5}),
            json!({"query": 1}),
            json!({"query": "x".repeat(MAX_WORD + 1)}),
            json!({"tools": "Bash"}),
        ] {
            assert!(search(bad).await.is_err());
        }
        store.close().await
    }

    #[tokio::test]
    async fn deletion_is_final_and_leaves_no_trace_on_disk() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("fern.db")).await?;
        let on_disk = |text: &str| {
            ["fern.db", "fern.db-wal"].iter().any(|name| {
                let bytes = std::fs::read(dir.path().join(name)).unwrap();
                bytes
                    .windows(text.len())
                    .any(|part| part == text.as_bytes())
            })
        };
        let run = json!({"run_id": "CANARY-run", "turn_id": "CANARY-turn"});
        let private = event("a", "e1", run);
        let row = telemetry("CANARY-run", "g1", json!({}));
        store.ledger(private.clone()).await?;
        store.write(vec![row.clone()]).await?;
        store
            .ledger(event("a", "e2", json!({"turn_id": "t2"})))
            .await?;
        assert!(on_disk("CANARY"));

        // A filter that is empty or unknown must never widen a deletion.
        for filter in [
            json!({"turn_id": null}),
            json!({"turn_id": ""}),
            json!({"turn": "t2"}),
            json!({"query": "t2"}),
            json!({"limit": 1}),
        ] {
            assert!(store.ledger(request("a", "delete", filter)).await.is_err());
        }
        for filter in [
            json!({"turn_id": "CANARY-turn"}),
            json!({"run_id": "CANARY-run"}),
        ] {
            let removed = store.ledger(request("a", "delete", filter)).await?;
            assert_eq!(removed, json!({"deleted": 1}));
        }
        assert!(!on_disk("CANARY"));

        // Late retries from the desktop and from telemetry stay deleted.
        assert_eq!(
            store.ledger(private).await?,
            json!({"event_id": "e1", "seq": null, "created": false})
        );
        assert!(store.write(vec![row]).await?.is_empty());
        let found = store.ledger(request("a", "search", json!({}))).await?;
        assert_eq!(ids(&found), ["e2"]);

        // Erasing the rest forgets the workspace too.
        let workspace = "a".repeat(64);
        assert!(on_disk(&workspace));
        store.ledger(request("a", "delete", json!({}))).await?;
        assert!(!on_disk(&workspace));
        store.close().await
    }

    #[tokio::test]
    async fn desktop_events_expire_after_a_month_and_telemetry_after_a_day() -> Result<()> {
        let store = memory().await;
        let now = crate::now_ms();
        let gone = event("a", "gone", json!({}));
        store.ledger(gone.clone()).await?;
        store.ledger(request("a", "delete", json!({}))).await?;
        for (id, days) in [("recent", 2), ("old", 31)] {
            let fields = json!({"run_id": "r1", "ts_ms": now - days * DAY});
            store.ledger(event("a", id, fields)).await?;
        }
        store
            .write(vec![
                json!({"run": {"run_id": "r1", "harness": "codex", "started_ms": now - 2 * DAY}}),
                telemetry("r1", "g1", json!({"ts_ms": now - 2 * DAY})),
            ])
            .await?;

        // The run expires with its telemetry, although the ledger still knows about it.
        assert_eq!(store.prune(now, Vec::new()).await?, ["r1"]);
        let found = store.ledger(request("a", "search", json!({}))).await?;
        assert_eq!(ids(&found), ["recent"]);
        assert_eq!(store.ledger(gone.clone()).await?["created"], false);

        store.prune(now + 31 * DAY, Vec::new()).await?;
        let found = store.ledger(request("a", "search", json!({}))).await?;
        assert!(ids(&found).is_empty());
        assert_eq!(store.ledger(gone).await?["created"], true);
        store.close().await
    }

    #[tokio::test]
    async fn a_burst_past_the_queue_waits_and_is_stored_once() -> Result<()> {
        let store = memory().await;
        let mut burst = tokio::task::JoinSet::new();
        for n in 0..200 {
            let store = store.clone();
            // Every event is sent twice, as a caller does after a lost reply.
            burst.spawn(async move {
                let sample = telemetry("r1", &format!("g{n}"), json!({}));
                store.write(vec![sample]).await?;
                let id = format!("e{}", n / 2);
                store.ledger(event("a", &id, json!({"run_id": "r1"}))).await
            });
        }
        let mut created = 0;
        while let Some(reply) = burst.join_next().await {
            created += usize::from(reply??["created"] == true);
        }
        assert_eq!(created, 100);
        let found = store
            .ledger(request("a", "export", json!({"limit": 500})))
            .await?;
        let items = found["items"].as_array().unwrap();
        assert_eq!(items.len(), 300);
        assert!(
            items
                .windows(2)
                .all(|pair| pair[0]["seq"].as_i64() < pair[1]["seq"].as_i64())
        );
        store.close().await
    }

    #[tokio::test]
    async fn acknowledged_events_survive_a_crash() -> Result<()> {
        let (running, crashed) = (tempfile::tempdir()?, tempfile::tempdir()?);
        let store = Store::open(&running.path().join("fern.db")).await?;
        let last = event("a", "e2", json!({"run_id": "r1"}));
        store.ledger(event("a", "e1", json!({}))).await?;
        let stored = store.ledger(last.clone()).await?;
        // What a killed daemon leaves behind: no close, and the newest writes only in the log.
        for name in ["fern.db", "fern.db-wal"] {
            std::fs::copy(running.path().join(name), crashed.path().join(name))?;
        }

        let recovered = Store::open(&crashed.path().join("fern.db")).await?;
        let found = recovered.ledger(request("a", "search", json!({}))).await?;
        assert_eq!(ids(&found), ["e1", "e2"]);
        let retried = recovered.ledger(last).await?;
        assert_eq!(retried["created"], false);
        assert_eq!(retried["seq"], stored["seq"]);
        let live = telemetry("r1", "g1", json!({}));
        recovered.write(vec![live]).await?;
        let resumed = json!({"after": retried["seq"]});
        let found = recovered.ledger(request("a", "export", resumed)).await?;
        assert_eq!(ids(&found), ["g1"]);
        recovered.close().await?;
        store.close().await
    }
}
