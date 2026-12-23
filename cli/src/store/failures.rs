//! The failures that `routing_guide`, `fern failures` and the quota check use. A row names no run, so
//! it outlives the run it came from. Nothing here is ever sent.
use super::*;

/// Older versions ignore this table, so it is added at every open without a new schema version.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS failure_records (
    id TEXT PRIMARY KEY, user_id TEXT, at_ms INTEGER NOT NULL, quota_until_ms INTEGER,
    record TEXT NOT NULL);
";
/// The records of every account together.
pub(crate) const KEPT: usize = 1000;

pub(super) fn prepare(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(SCHEMA)?)
}

/// Drops what is older than `cutoff`, unless its quota is still closed.
pub(super) fn prune(conn: &Connection, cutoff: i64, now: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM failure_records WHERE at_ms < ?1 AND coalesce(quota_until_ms, 0) <= ?2",
        [cutoff, now],
    )?;
    Ok(())
}

fn read(row: &Row<'_>) -> Result<(String, Value)> {
    let record: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
    crate::router::parse_failure(&record)?;
    Ok((row.get(0)?, record))
}

impl Store {
    /// Stores or replaces the failure `id`, recorded while `user` was signed in.
    pub(crate) async fn save_failure(
        &self,
        user: Option<String>,
        id: String,
        failure: Value,
        cutoff: i64,
        now: i64,
    ) -> Result<()> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            tx.execute(
                "INSERT OR REPLACE INTO failure_records (id, user_id, at_ms, quota_until_ms, record)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    id,
                    user,
                    failure["at"].as_i64(),
                    failure["quotaUntil"].as_i64(),
                    failure.to_string()
                ],
            )?;
            prune(&tx, cutoff, now)?;
            tx.execute(
                "DELETE FROM failure_records WHERE id NOT IN (SELECT id FROM failure_records
                 ORDER BY max(at_ms, coalesce(quota_until_ms, 0)) DESC LIMIT ?1)",
                [KEPT as i64],
            )?;
            Ok(tx.commit()?)
        })
        .await
    }

    /// The failures of one account, or of nobody, by ID. A broken one is skipped.
    pub(crate) async fn failures(
        &self,
        user: Option<String>,
        cutoff: i64,
        now: i64,
    ) -> Result<Vec<(String, Value)>> {
        self.call(move |db| {
            prune(&db.conn, cutoff, now)?;
            let mut stmt = db
                .conn
                .prepare("SELECT id, record FROM failure_records WHERE user_id IS ?1")?;
            let mut rows = stmt.query([user])?;
            let mut failures = Vec::new();
            while let Some(row) = rows.next()? {
                match read(row) {
                    Ok(failure) => failures.push(failure),
                    Err(error) => eprintln!("fern: skipped a broken failure record: {error}"),
                }
            }
            Ok(failures)
        })
        .await
    }
}
