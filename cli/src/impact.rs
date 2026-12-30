//! Opt-in daily totals only. No text, fingerprints, provider IDs or note IDs.
//! An offer isn't an outcome. Only explicit ratings count as evidence of usefulness.
use anyhow::{Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;

const MS: i64 = 86_400_000;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS recall_daily (
  profile_id TEXT NOT NULL, workspace_id TEXT NOT NULL, day INTEGER NOT NULL,
  offered INTEGER NOT NULL, included INTEGER NOT NULL, skipped INTEGER NOT NULL,
  helpful INTEGER NOT NULL, unhelpful INTEGER NOT NULL, tokens INTEGER NOT NULL,
  PRIMARY KEY(profile_id,workspace_id,day)
) WITHOUT ROWID;";

pub(crate) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    prune(conn, crate::now_ms())?;
    Ok(())
}

pub(crate) fn prune(conn: &Connection, now: i64) -> Result<()> {
    conn.execute("DELETE FROM recall_daily WHERE day <= ?1", [now / MS - 28])?;
    Ok(())
}

fn enabled(conn: &Connection) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT learning FROM memory_settings WHERE profile_id='local'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(false))
}

pub(crate) fn record(
    conn: &Connection,
    request: &Value,
    workspace: &str,
    now: i64,
) -> Result<Value> {
    if !enabled(conn)? {
        return Ok(json!({"recorded":false}));
    }
    let (shown, sent, skipped, yes, no, cost) = match request["outcome"].as_str() {
        Some("used") => {
            let cost = request["tokens"].as_i64().filter(|t| (1..=300).contains(t));
            (
                1,
                1,
                0,
                0,
                0,
                cost.ok_or_else(|| anyhow::anyhow!("Invalid recall cost"))?,
            )
        }
        Some("skip") => (1, 0, 1, 0, 0, 0),
        Some("helpful") => (0, 0, 0, 1, 0, 0),
        Some("unhelpful") => (0, 0, 0, 0, 1, 0),
        _ => anyhow::bail!("Unknown recall outcome"),
    };
    conn.execute("INSERT INTO recall_daily VALUES ('local',?1,?2,?3,?4,?5,?6,?7,?8)
        ON CONFLICT(profile_id,workspace_id,day) DO UPDATE SET
        offered=offered+?3,included=included+?4,skipped=skipped+?5,helpful=helpful+?6,unhelpful=unhelpful+?7,tokens=tokens+?8",
        params![workspace,now/MS,shown,sent,skipped,yes,no,cost])?;
    Ok(json!({"recorded":true}))
}

pub(crate) fn report(conn: &Connection, workspace: Option<&str>, now: i64) -> Result<Value> {
    if !enabled(conn)? {
        return Ok(json!({"learning":false}));
    }
    let mut stmt=conn.prepare("SELECT total(offered),total(included),total(skipped),total(helpful),total(unhelpful),total(tokens)
      FROM recall_daily WHERE profile_id='local' AND (?1 IS NULL OR workspace_id=?1) AND day BETWEEN ?2 AND ?3")?;
    let mut weeks = Vec::new();
    for delta in [0, 7, 14, 21] {
        let end = now / MS - delta;
        let line = stmt.query_row(params![workspace, end - 6, end], |row| {
            let values = [0, 1, 2, 3, 4, 5]
                .map(|i| row.get::<_, f64>(i))
                .into_iter()
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let n = |idx: usize| values[idx] as i64;
            Ok(
                json!({"start_ms":(end-6)*MS,"offered":n(0),"included":n(1),"skipped":n(2),
                "helpful":n(3),"unhelpful":n(4),"estimated_added_tokens":n(5)}),
            )
        })?;
        weeks.push(line);
    }
    Ok(json!({"learning":true,"weeks":weeks}))
}

/// The read-only CLI never starts a daemon or migrates an installation.
pub fn inspect(path: &Path, workspace: Option<&str>) -> Result<Value> {
    ensure!(path.is_file(), "No local history found.");
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    ensure!(
        db.table_exists(None, "recall_daily")?,
        "No local recall measurements available."
    );
    report(&db, workspace, crate::now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cold_start_budget_views_and_expiration() -> Result<()> {
        let db = Connection::open_in_memory()?;
        init(&db)?;
        crate::memory::init(&db)?;
        let now = MS * 40;
        let note = json!({"outcome":"used","tokens":21,"text":"DO_NOT_STORE"});
        assert_eq!(record(&db, &note, "a", now)?["recorded"], false);
        assert_eq!(report(&db, None, now)?, json!({"learning":false}));
        db.execute("INSERT INTO memory_settings VALUES ('local',1,1,1)", [])?;
        record(&db, &note, "a", now)?;
        record(&db, &json!({"outcome":"skip"}), "b", now)?;
        record(&db, &note, "b", now - 7 * MS)?;
        record(&db, &json!({"outcome":"unhelpful"}), "a", now)?;
        assert!(record(&db, &json!({"outcome":"used","tokens":301}), "a", now).is_err());
        let all = report(&db, None, now)?;
        assert_eq!(all["weeks"][0]["offered"], 2);
        assert_eq!(all["weeks"][0]["estimated_added_tokens"], 21);
        assert_eq!(all["weeks"][0]["unhelpful"], 1);
        assert_eq!(all["weeks"][1]["included"], 1);
        assert!(!all.to_string().contains("DO_NOT_STORE"));
        assert_eq!(report(&db, Some("a"), now)?["weeks"][0]["skipped"], 0);
        prune(&db, now + 28 * MS)?;
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM recall_daily", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        Ok(())
    }
}
