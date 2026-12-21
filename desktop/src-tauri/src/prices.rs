//! Per-request estimates for historical usage in the local Fern ledger.
//! Read one page at a time on a blocking thread. Never send counts to the webview.
use rusqlite::{Connection, OpenFlags, params};
use serde_json::Value;
use std::{collections::VecDeque, time::Duration};

struct Quote {
    seq: i64,
    agent: String,
    usd: Option<f64>,
}

fn page(db: &Connection, run: &str, start: i64) -> rusqlite::Result<VecDeque<Quote>> {
    let mut query = db.prepare(
        "SELECT seq,agent_id,harness,model,tok_in,tok_out FROM events
         LEFT JOIN agents USING(run_id,agent_id)
         WHERE run_id=?1 AND seq>=?2 AND kind='usage' AND agent_id!='main'
         ORDER BY seq LIMIT 512",
    )?;
    query
        .query_map(params![run, start], |row| {
            let usd = (|| {
                let model = fern::failures::catalog_model_id(
                    row.get_ref(2).ok()?.as_str().unwrap_or_default(),
                    row.get_ref(3).ok()?.as_str().ok()?,
                );
                fern::router::estimated_usd(&model, row.get(4).ok()?, row.get(5).ok()?)
            })();
            Ok(Quote {
                seq: row.get(0)?,
                agent: row.get(1)?,
                usd,
            })
        })?
        .collect()
}

#[derive(Default)]
pub struct Prices(VecDeque<Quote>);

impl Prices {
    pub async fn annotate(&mut self, run: &str, row: &mut Value) {
        let Some(event) = row.get_mut("event") else {
            return;
        };
        if event["kind"] != "usage"
            || event["agent_id"] == "main"
            || event["estimated_usd"].is_number()
        {
            return;
        }
        let Some(seq) = event["seq"].as_i64() else {
            return;
        };
        while self.0.front().is_some_and(|q| q.seq < seq) {
            self.0.pop_front();
        }
        if self.0.is_empty() {
            let run = run.to_owned();
            let loaded = tokio::task::spawn_blocking(move || {
                let db = Connection::open_with_flags(
                    fern::state_dir().join("fern.db"),
                    OpenFlags::SQLITE_OPEN_READ_ONLY,
                )?;
                db.busy_timeout(Duration::from_millis(100))?;
                // The opt-in local demo reads only the v8 ledger. Once
                // prices are recorded in the stream, never reprice history.
                if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? != 8 {
                    return Ok(VecDeque::new());
                }
                page(&db, &run, seq)
            })
            .await;
            if let Ok(Ok(page)) = loaded {
                self.0 = page;
            }
        }
        if let Some(q) = self.0.front()
            && q.seq == seq
            && q.agent == event["agent_id"]
            && let Some(usd) = q.usd
        {
            event["estimated_usd"] = usd.into();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_exact_worker_and_event_receive_the_estimate() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE events(seq,run_id,agent_id,harness,kind,tok_in,tok_out);
            CREATE TABLE agents(run_id,agent_id,model);
            INSERT INTO agents VALUES('r','w','gpt-6.3-astra');
            INSERT INTO events VALUES(1,'r','w','codex','usage',10,10),
                (2,'other','w','codex','usage',20,0),(3,'r','main','codex','usage',100,2),
                (4,'r','w','codex','usage',40000,900),(5,'r','w','codex','usage',null,1),
                (6,'r','w','codex','usage',-1,1),(7,'r','unknown','codex','usage',1,1);",
        )
        .unwrap();
        let mut prices = Prices(page(&db, "r", 2).unwrap());
        assert_eq!(prices.0.len(), 4);
        assert!(prices.0.iter().skip(1).all(|q| q.usd.is_none()));
        let mut row = json!({"event":{"agent_id":"x","seq":4,"kind":"usage"}});
        tauri::async_runtime::block_on(async {
            prices.annotate("r", &mut row).await;
            assert!(row["event"]["estimated_usd"].is_null());
            row["event"]["agent_id"] = "w".into();
            prices.annotate("r", &mut row).await;
            assert_eq!(
                row["event"]["estimated_usd"],
                fern::router::estimated_usd("gpt-6.3-astra", 40000, 900).unwrap()
            );
            row["event"]["estimated_usd"] = 0.1.into();
            prices.annotate("r", &mut row).await;
            assert_eq!(row["event"]["estimated_usd"], 0.1);
        });
    }
}
