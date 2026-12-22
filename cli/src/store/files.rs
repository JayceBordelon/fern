//! File activity uses the same monotonic cursor and workspace erasure as
//! messages. Never store file contents or absolute filenames.
use super::*;

pub(super) const SCHEMA: &str = "
ALTER TABLE events ADD COLUMN file_path TEXT;
CREATE INDEX events_files ON events(run_id,agent_id,seq) WHERE file_path IS NOT NULL;
";

pub(super) fn insert(tx: &Transaction<'_>, file: &Value) -> Result<i64> {
    let key = uuid::Uuid::new_v4().to_string();
    let path = file["path"].as_str().context("Missing relative path")?;
    ensure!(
        !path.is_empty()
            && Path::new(path)
                .components()
                .all(|p| matches!(p, std::path::Component::Normal(_))),
        "Invalid relative path"
    );
    Ok(tx.query_row(
        "INSERT INTO events(source,run_id,agent_id,kind,ts_ms,recv_ms,file_path,dkey,event_id,scope)
         VALUES('file',?1,?2,?3,?4,?4,?5,?6,?6,
             (SELECT scope FROM ledger_agents WHERE run_id=?1 AND agent_id IN (?2,'main','driver')
              ORDER BY agent_id=?2 DESC LIMIT 1)) RETURNING seq",
        params![file["run_id"].as_str(),file["agent_id"].as_str(),file["kind"].as_str(),file["ts_ms"].as_i64(),path,key],
        |row|row.get(0))?)
}

impl Store {
    pub(crate) async fn files(&self, request: Value) -> Result<Value> {
        self.call(move |db| {
            let run=request["run"].as_str().context("Missing run")?;
            let agent=request["agent"].as_str();
            let after=request["after"].as_i64().unwrap_or(0);
            Ok(query_json(&db.conn,
                "SELECT seq,run_id,agent_id,kind,ts_ms,file_path AS path FROM events
                 WHERE run_id=?1 AND (?2 IS NULL OR agent_id=?2) AND seq>?3 AND file_path IS NOT NULL
                 ORDER BY seq LIMIT 256",params![run,agent,after])?.into())
        }).await
    }
}
