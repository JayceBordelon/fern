//! The failures that `routing_guide`, `fern failures` and the quota check use. A row names no run, so
//! it outlives the run it came from. Nothing here is ever sent.
use super::*;
use serde_json::json;

/// Older versions ignore this table, so it is added at every open without a new schema version. They
/// kept failures by account in `user_id`. Now all of them count, whoever was signed in. Their
/// `outbox` held reports that waited to be shared.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS failure_records (
    id TEXT PRIMARY KEY, user_id TEXT, at_ms INTEGER NOT NULL, quota_until_ms INTEGER,
    record TEXT NOT NULL);
DELETE FROM outbox;
";
const KEPT: usize = 1000;

pub(super) fn prepare(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(SCHEMA)?)
}

/// Drops what is too old to steer the router, unless its quota is still closed.
pub(super) fn prune(conn: &Connection, now: i64) -> Result<()> {
    let cutoff = crate::router::failure_cutoff(now);
    conn.execute(
        "DELETE FROM failure_records WHERE at_ms < ?1 AND coalesce(quota_until_ms, 0) <= ?2",
        [cutoff, now],
    )?;
    Ok(())
}

fn read(row: &Row<'_>) -> Result<Value> {
    let record: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
    crate::router::parse_failure(&record)?;
    Ok(record)
}

impl Store {
    /// Stores or replaces the failure `id`.
    pub(crate) async fn save_failure(&self, id: String, failure: Value, now: i64) -> Result<()> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            tx.execute(
                "INSERT OR REPLACE INTO failure_records (id, at_ms, quota_until_ms, record)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    id,
                    failure["at"].as_i64(),
                    failure["quotaUntil"].as_i64(),
                    failure.to_string()
                ],
            )?;
            prune(&tx, now)?;
            tx.execute(
                "DELETE FROM failure_records WHERE id NOT IN (SELECT id FROM failure_records
                 ORDER BY max(at_ms, coalesce(quota_until_ms, 0)) DESC LIMIT ?1)",
                [KEPT as i64],
            )?;
            Ok(tx.commit()?)
        })
        .await
    }

    /// The failures that still count, by ID. A broken one is skipped.
    pub(crate) async fn failures(&self, now: i64) -> Result<Vec<Value>> {
        self.call(move |db| {
            prune(&db.conn, now)?;
            let mut stmt = db
                .conn
                .prepare("SELECT record FROM failure_records ORDER BY id")?;
            let mut rows = stmt.query([])?;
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

    /// How many failures each model had, by whose fault they were.
    pub(crate) async fn failure_counts(&self, now: i64) -> Result<Value> {
        const DAY_MS: f64 = 86_400_000.0;
        let mut counts = json!({"workers":{},"drivers":{}});
        for failure in self.failures(now).await? {
            let side = match failure["blame"].as_str() {
                Some("worker") => "workers",
                Some("orchestrator") => "drivers",
                _ => continue,
            };
            if let Some(model) = failure["model"].as_str() {
                let count = &mut counts[side][model];
                *count = (count.as_u64().unwrap_or(0) + 1).into();
            }
        }
        let kept = now.saturating_sub(crate::router::failure_cutoff(now));
        counts["days"] = (kept as f64 / DAY_MS).into();
        Ok(counts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn failures_of_every_profile_count_until_they_expire() -> Result<()> {
        const NOW: i64 = 1_800_000_000_000;
        const DAY: i64 = 86_400_000;
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        let failure = |at: i64, blame: &str| json!({"model":"gpt-6-luna","task":"quick","at":at,"blame":blame});
        let mut closed = failure(NOW - 20 * DAY, "worker");
        closed["quotaUntil"] = (NOW + DAY).into();
        let store = Store::open(&path).await?;
        store
            .save_failure("a".into(), failure(NOW - 5, "worker"), NOW)
            .await?;
        store.save_failure("c".into(), closed.clone(), NOW).await?;
        store.close().await?;

        // What earlier versions left: the failure of an account, broken rows and a waiting report.
        let conn = Connection::open(&path)?;
        let insert = "INSERT INTO failure_records VALUES (?1, 'u1', ?2, NULL, ?3)";
        let old = failure(NOW - 13 * DAY, "orchestrator");
        conn.execute(insert, params!["b", NOW - 13 * DAY, old.to_string()])?;
        for (n, broken) in ["not json", "{}"].iter().enumerate() {
            conn.execute(insert, params![format!("broken{n}"), NOW, broken])?;
        }
        conn.execute(
            "INSERT INTO outbox (user_id, task_id, payload, created_ms) VALUES ('u1', 'f', '{}', ?1)",
            [NOW],
        )?;
        drop(conn);

        let store = Store::open(&path).await?;
        assert_eq!(
            store.failures(NOW).await?,
            [failure(NOW - 5, "worker"), old, closed]
        );
        let counts = store.failure_counts(NOW).await?;
        assert_eq!(counts["workers"], json!({"gpt-6-luna":2}));
        assert_eq!(counts["drivers"], json!({"gpt-6-luna":1}));
        // Past the window of one and the quota reset of the other.
        let later = NOW + 2 * DAY;
        assert_eq!(store.failures(later).await?, [failure(NOW - 5, "worker")]);
        store.close().await?;
        let left = "SELECT count(*) FROM outbox";
        let left: i64 = Connection::open(&path)?.query_row(left, [], |row| row.get(0))?;
        assert_eq!(left, 0);
        Ok(())
    }
}
