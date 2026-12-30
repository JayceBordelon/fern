//! Disposable performance and restart probes. No daemon, live home or provider accounts.
use anyhow::Result;
use heldout::store::Store;
use serde_json::json;
use std::time::Instant;

#[tokio::test]
#[ignore = "run explicitly to measure a 100k-event fixture"]
async fn history_growth_and_replay() -> Result<()> {
    let home = tempfile::tempdir()?;
    let db = home.path().join("heldout.db");
    let store = Store::open(&db).await?;
    let started = Instant::now();
    let now = heldout::now_ms();
    let count = 100_000i64;
    for offset in (0..count).step_by(250) {
        let msgs = (offset..offset + 250)
            .map(|idx| {
                json!({"event":{"run_id":"fixture","agent_id":format!("w{}",idx%8),
                "dkey":format!("fixture-{idx}"),"session_id":"fixture","harness":"codex",
                "kind":"tool","tool":"read","ts_ms":now+idx,"recv_ms":now+idx,"ok":true}})
            })
            .collect();
        assert_eq!(store.write(msgs).await?.len(), 250);
    }
    let written = started.elapsed();
    store.close().await?;
    let disk = db.metadata()?.len();
    let t = Instant::now();
    let db = Store::open(&db).await?;
    let (_, _, last) = db.replay_start(Some("fixture".into())).await?;
    assert_eq!(last, count);
    let mut after = 0;
    let mut samples = Vec::new();
    let resume = t.elapsed();
    while after < last {
        let t = Instant::now();
        let rows = db.replay_page(after, last, Some("fixture".into())).await?;
        samples.push(t.elapsed());
        assert!(!rows.is_empty());
        for row in rows {
            after += 1;
            assert_eq!(row["seq"], after);
        }
    }
    samples.sort();
    eprintln!(
        "rows={count} disk={disk} bytes/row={} write={written:?} reopen={resume:?} replay_page_p95={:?}",
        disk / count as u64,
        samples[samples.len() * 95 / 100]
    );
    db.close().await
}
