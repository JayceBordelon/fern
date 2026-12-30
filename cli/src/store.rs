use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::memory::Project;
use anyhow::{Context, Result, anyhow, ensure};
use rusqlite::types::{Type, Value as Sql, ValueRef};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Params, Row, Transaction, params, params_from_iter,
};
use serde_json::{Map, Value};
use tokio::sync::{mpsc, oneshot};

pub(crate) mod attempts;
mod failures;
mod files;
pub(crate) mod messages;
pub(crate) mod projects;
pub(crate) mod session;
pub(crate) mod tasks;

pub const RETENTION_MS: i64 = 24 * 60 * 60 * 1000;
/// How long finished tasks, closed sessions and databases that were set aside stay.
const HISTORY_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION: i64 = 1;
const QUEUE_DEPTH: usize = 64;
const CHECK: Duration = Duration::from_millis(1500);
const MEMORY_PATH: &str = ":memory:";

const PRAGMAS: &str = "
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA secure_delete = ON;
PRAGMA foreign_keys = ON;
";

/// The tables of runs, agents and events. `create` adds the others from the modules that use them.
/// An event is telemetry, a row of the ledger, a message or a file change.
const SCHEMA: &str = "
CREATE TABLE runs (run_id TEXT PRIMARY KEY, harness TEXT, started_ms INTEGER);
CREATE TABLE agents (run_id TEXT, agent_id TEXT, role TEXT, title TEXT, family TEXT, model TEXT,
    effort TEXT, effort_source TEXT, access TEXT, first_ms INTEGER, parent_id TEXT, task_id TEXT,
    PRIMARY KEY (run_id, agent_id));
CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT,
    session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE,
    tool TEXT, ok INTEGER, tok_in INTEGER, tok_out INTEGER, fill_pm INTEGER, harness_version TEXT,
    error_code TEXT, estimated_usd REAL, source TEXT NOT NULL DEFAULT 'telemetry',
    source_seq INTEGER, event_id TEXT, parent_id TEXT, turn_id TEXT, attempt_id TEXT, model TEXT,
    status TEXT, scope INTEGER, message TEXT, delivered_ms INTEGER, file_path TEXT);
CREATE INDEX events_run ON events (run_id, seq);
CREATE INDEX events_ts ON events (ts_ms);
";

const UPSERT_RUN: &str = "INSERT INTO runs (run_id, harness, started_ms) VALUES (?1, ?2, ?3) ON CONFLICT (run_id) DO UPDATE SET harness = excluded.harness";
const UPSERT_AGENT: &str = "INSERT INTO agents (run_id, agent_id, role, title, family, model, effort, access, first_ms, effort_source, parent_id, task_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) ON CONFLICT (run_id, agent_id) DO UPDATE SET role = COALESCE(excluded.role, agents.role), title = COALESCE(excluded.title, agents.title), model = COALESCE(excluded.model, agents.model), effort = COALESCE(excluded.effort, agents.effort), effort_source = COALESCE(excluded.effort_source, agents.effort_source), access = COALESCE(excluded.access, agents.access), parent_id = COALESCE(excluded.parent_id, agents.parent_id), task_id = COALESCE(excluded.task_id, agents.task_id)";
/// Also fills in what the ledger needs, with the model and workspace as they are at this point in the batch.
/// An agent without a workspace of its own is filed with the driver.
const INSERT_EVENT: &str = "INSERT OR IGNORE INTO events (run_id, agent_id, session_id, harness, kind, ts_ms, recv_ms, dkey, tool, ok, tok_in, tok_out, fill_pm, harness_version, error_code, estimated_usd, event_id, status, model, scope)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?8,
  CASE ?10 WHEN 1 THEN 'succeeded' WHEN 0 THEN 'failed' END,
  (SELECT model FROM agents WHERE run_id = ?1 AND agent_id = ?2),
  (SELECT scope FROM ledger_agents WHERE run_id = ?1 AND agent_id IN (?2, 'main') ORDER BY agent_id = 'main' LIMIT 1)
WHERE NOT EXISTS (SELECT 1 FROM ledger_deleted WHERE dkey = ?8) RETURNING seq";
const EVENT_FIELDS: [&str; 16] = [
    "run_id",
    "agent_id",
    "session_id",
    "harness",
    "kind",
    "ts_ms",
    "recv_ms",
    "dkey",
    "tool",
    "ok",
    "tok_in",
    "tok_out",
    "fill_pm",
    "harness_version",
    "error_code",
    "estimated_usd",
];
const RUNS: &str = "SELECT run_id, harness, started_ms FROM runs ORDER BY started_ms";
const RUN: &str = "SELECT run_id, harness, started_ms FROM runs WHERE run_id = ?1";
const AGENTS: &str = "SELECT run_id, agent_id, role, title, family, model, effort, access, first_ms, effort_source, parent_id, task_id FROM agents";
const AGENTS_OF_RUN: &str = "SELECT run_id, agent_id, role, title, family, model, effort, access, first_ms, effort_source, parent_id, task_id FROM agents WHERE run_id = ?1";
// Only daemon telemetry, relative file changes and agent messages may be replayed to the viewer.
const REPLAY_PAGE: &str = "SELECT seq, run_id, agent_id, harness, kind, ts_ms, recv_ms, ok, fill_pm, message, file_path FROM events WHERE seq > ?1 AND seq <= ?2 AND (source = 'telemetry' OR message IS NOT NULL OR (?3 AND file_path IS NOT NULL)) ORDER BY seq LIMIT 512";
const REPLAY_PAGE_OF_RUN: &str = "SELECT seq, run_id, agent_id, harness, kind, ts_ms, recv_ms, ok, fill_pm, estimated_usd, message, file_path FROM events WHERE run_id = ?1 AND seq > ?2 AND seq <= ?3 AND (source = 'telemetry' OR message IS NOT NULL OR (?4 AND file_path IS NOT NULL)) ORDER BY seq LIMIT 512";

/// The rows of `events` that the open session works with: all messages between its agents, and what
/// resumes them. Its unread messages and open questions are among them.
pub(crate) const NEEDED: &str = "run_id IN (SELECT run FROM sessions WHERE closed_ms IS NULL)
    AND (message IS NOT NULL OR seq IN (SELECT seq FROM worker_sessions))";

/// Work sent to the store thread. Each call runs to completion before the next one starts.
enum Job {
    Call(Box<dyn FnOnce(&mut Db) + Send>),
    Close(oneshot::Sender<Result<()>>),
}

/// Async handle to the SQLite database. Clones share one store thread and one bounded queue.
///
/// Every method sends a request over the queue and awaits the reply, so the async runtime
/// never waits on SQLite. Once the store is closed, or its thread has stopped, calls fail.
#[derive(Clone)]
pub struct Store {
    jobs: mpsc::Sender<Job>,
}

impl Store {
    /// Opens the database at `path` on a dedicated thread. Returns once the schema is current.
    /// A database with a schema version newer than this build is refused and left unchanged.
    /// The notes are in the folder `memory` beside it.
    pub async fn open(path: &Path) -> Result<Self> {
        let notes = match path.parent() {
            Some(home) if path != Path::new(MEMORY_PATH) => home.join("memory"),
            _ => crate::memory_dir(),
        };
        Self::open_with(path, notes).await
    }

    async fn open_with(path: &Path, notes: PathBuf) -> Result<Self> {
        let path = path.to_path_buf();
        let (jobs, inbox) = mpsc::channel(QUEUE_DEPTH);
        let (ready, opened) = oneshot::channel();
        thread::Builder::new()
            .name("heldout-store".to_owned())
            .spawn(move || match Db::open(&path, notes) {
                Ok(db) => {
                    let _ = ready.send(Ok(()));
                    serve(db, inbox);
                }
                Err(error) => {
                    let _ = ready.send(Err(error));
                }
            })?;
        opened
            .await
            .map_err(|_| anyhow!("store: thread stopped before the database opened"))??;
        Ok(Self { jobs })
    }

    /// Opens the daemon's database. A damaged one is moved aside, and a new one takes its place.
    /// Returns where the old one is then. Only for the daemon: its lock proves that no other daemon
    /// has the file open.
    pub async fn open_or_replace(path: &Path, notes: PathBuf) -> Result<(Self, Option<PathBuf>)> {
        let opened = match check(path).await {
            Ok(()) => Self::open_with(path, notes.clone()).await,
            Err(error) => Err(error),
        };
        let error = match opened {
            Ok(store) => return Ok((store, None)),
            Err(error) if damaged(&error) => error,
            Err(error) => return Err(error),
        };
        let aside = set_aside(path)?;
        eprintln!(
            "heldout: {error:#}. The database is now {}",
            aside.display()
        );
        Ok((Self::open_with(path, notes).await?, Some(aside)))
    }

    async fn call<T, F>(&self, op: F) -> Result<T>
    where
        F: FnOnce(&mut Db) -> Result<T> + Send + 'static,
        T: Send + 'static,
    {
        self.call_then(|db| Ok((op(db)?, ())), |_, ()| Ok(())).await
    }

    /// Runs `after` once the caller has the reply of `op`, before anything else. If it fails, the
    /// caller never knows.
    async fn call_then<T, S, F, A>(&self, op: F, after: A) -> Result<T>
    where
        F: FnOnce(&mut Db) -> Result<(T, S)> + Send + 'static,
        A: FnOnce(&mut Db, S) -> Result<()> + Send + 'static,
        T: Send + 'static,
    {
        let (reply, output) = oneshot::channel();
        let job = Job::Call(Box::new(move |db| {
            let state = match guarded(|| op(db)) {
                Ok((value, state)) => {
                    let _ = reply.send(Ok(value));
                    state
                }
                Err(error) => {
                    let _ = reply.send(Err(error));
                    return;
                }
            };
            if let Err(error) = guarded(|| after(db, state)) {
                eprintln!("heldout: could not record how a task went: {error}");
            }
        }));
        self.jobs.send(job).await.map_err(|_| closed())?;
        output.await.map_err(|_| closed())?
    }

    /// Stores wire-format messages in one transaction. Duplicate events (same `dkey`) are skipped.
    /// Returns the stored messages with event sequence numbers and any worker usage estimates.
    pub async fn write(&self, msgs: Vec<Value>) -> Result<Vec<Value>> {
        self.write_with(msgs, Vec::new()).await
    }

    /// Stores messages together with the tasks they change, or neither. What they say about attempts
    /// follows on its own, so it never delays or stops a task.
    pub(crate) async fn write_with(
        &self,
        msgs: Vec<Value>,
        tasks: Vec<tasks::Task>,
    ) -> Result<Vec<Value>> {
        let write = move |db: &mut Db| {
            let written = db.write(msgs, &tasks)?;
            let events = written.iter().map(|msg| &msg["event"]);
            let usage = events.filter(|e| e["kind"] == "usage" && e["agent_id"] != "main");
            let usage: Vec<_> = usage.cloned().collect();
            Ok((written, (usage, tasks)))
        };
        self.call_then(write, |db, (usage, tasks)| {
            if usage.is_empty() && tasks.is_empty() {
                return Ok(());
            }
            attempts::update(&mut db.conn, &usage, &tasks)
        })
        .await
    }

    /// Returns `(runs, agents, last_seq)` for a replay, limited to `run` when given.
    pub async fn replay_start(&self, run: Option<String>) -> Result<(Vec<Value>, Vec<Value>, i64)> {
        self.call(move |db| db.replay_start(run.as_deref())).await
    }

    /// Returns up to 512 events with `after < seq <= last`, limited to `run` when given.
    pub async fn replay_page(
        &self,
        after: i64,
        last: i64,
        run: Option<String>,
    ) -> Result<Vec<Value>> {
        self.stream_page(after, last, run, true).await
    }

    pub(crate) async fn stream_page(
        &self,
        after: i64,
        last: i64,
        run: Option<String>,
        files: bool,
    ) -> Result<Vec<Value>> {
        self.call(move |db| db.replay_page(after, last, run.as_deref(), files))
            .await
    }

    /// Runs one ledger request and returns its reply. `crate::ledger` describes the operations.
    pub async fn ledger(&self, request: Value) -> Result<Value> {
        self.call(move |db| db.local(request, crate::ledger::apply))
            .await
    }

    /// Runs one memory request on the same writer and returns its reply.
    pub async fn memory(&self, request: Value) -> Result<Value> {
        // Without the folder, its ID still finds the notes.
        let folder = match request["folder"].as_str() {
            Some(cwd) => projects::Folder::of(cwd).await.ok(),
            None => None,
        };
        self.call(move |db| {
            let (workspace, _) = crate::ledger::scope(&request)?;
            match request["op"].as_str() {
                Some("impact") => crate::impact::report(&db.conn, Some(workspace), crate::now_ms()),
                Some("impact_record") => {
                    crate::impact::record(&db.conn, &request, workspace, crate::now_ms())
                }
                _ => {
                    let project = match folder {
                        Some(folder) => folder.notes(),
                        None => Project::new("folder", None, &[workspace]),
                    };
                    let notes = db.notes.clone();
                    db.local(request, |conn, request| {
                        crate::memory::apply(conn, &notes, &project, request)
                    })
                }
            }
        })
        .await
    }

    /// Deletes telemetry older than `RETENTION_MS` and runs that started before the cutoff,
    /// have none left, and are not in `keep`. Returns the removed run ids. What resumes an agent stays
    /// while its run is in `keep` or has an open task.
    /// Desktop events expire under the ledger's own limit.
    pub async fn prune(&self, now: i64, keep: Vec<String>) -> Result<Vec<String>> {
        self.call(move |db| db.prune(now, &keep)).await
    }

    /// Returns the database size in bytes, including the WAL and shared memory files.
    pub async fn db_size(&self) -> Result<i64> {
        self.call(|db| db.db_size()).await
    }

    /// Lets a locked database refuse at once, like a full disk does.
    #[cfg(test)]
    pub(crate) async fn refuse_at_once(&self) {
        let set = |db: &mut Db| Ok(db.conn.busy_timeout(std::time::Duration::ZERO)?);
        self.call(set).await.unwrap();
    }

    /// Closes the database and stops the store thread. Closing again is a no-op.
    pub async fn close(&self) -> Result<()> {
        let (reply, outcome) = oneshot::channel();
        if self.jobs.send(Job::Close(reply)).await.is_err() {
            return Ok(());
        }
        outcome.await.map_err(|_| closed())?
    }
}

/// Telemetry, the ledger and memory share the store thread, so a panic fails only its own request.
fn guarded<T>(run: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(run)).unwrap_or_else(|_| Err(anyhow!("store: request panicked")))
}

/// Whether the database could not be used just now, because of a lock, a full disk or the like.
pub(crate) fn unavailable(error: &anyhow::Error) -> bool {
    use rusqlite::ErrorCode::*;
    matches!(
        code(error),
        Some(DatabaseBusy | DatabaseLocked | DiskFull | SystemIoFailure | CannotOpen)
    )
}

/// Whether the file is no SQLite database or its content is broken, which no later try can change.
fn damaged(error: &anyhow::Error) -> bool {
    use rusqlite::ErrorCode::*;
    matches!(code(error), Some(DatabaseCorrupt | NotADatabase))
}

/// Reads the whole file for damage, which opening meets only where it happens to look. Any other
/// problem is for `open` to report. 200 MB take 0.1 to 0.7 s, and a daemon that starts has little more
/// than that, so a file that takes longer than `CHECK` is used as it is.
async fn check(path: &Path) -> Result<()> {
    protect(path)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(path, flags) else {
        return Ok(());
    };
    conn.busy_timeout(Duration::ZERO)?;
    let watch = conn.get_interrupt_handle();
    let mut reading = tokio::task::spawn_blocking(move || {
        conn.query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
    });
    let read = match tokio::time::timeout(CHECK, &mut reading).await {
        Ok(read) => read,
        Err(_) => {
            watch.interrupt();
            reading.await
        }
    };
    let error = match read? {
        Ok(found) if found == "ok" => return Ok(()),
        Ok(found) => {
            let corrupt = rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT);
            rusqlite::Error::SqliteFailure(corrupt, Some(found))
        }
        Err(error) => error,
    };
    let error = anyhow::Error::from(error).context("store: read the whole database");
    if damaged(&error) { Err(error) } else { Ok(()) }
}

fn code(error: &anyhow::Error) -> Option<rusqlite::ErrorCode> {
    let mut errors = error.chain();
    errors.find_map(|e| e.downcast_ref::<rusqlite::Error>()?.sqlite_error_code())
}

fn closed() -> anyhow::Error {
    anyhow!("store is closed")
}

fn serve(mut db: Db, mut inbox: mpsc::Receiver<Job>) {
    while let Some(job) = inbox.blocking_recv() {
        match job {
            Job::Call(run) => run(&mut db),
            Job::Close(reply) => {
                let outcome = db.close();
                // Whoever has a place in the queue may still fill it after a plain drop of the
                // inbox, and would then wait for ever.
                inbox.close();
                while let Some(job) = inbox.blocking_recv() {
                    // A dropped call tells its caller that the store is closed.
                    if let Job::Close(again) = job {
                        let _ = again.send(Ok(()));
                    }
                }
                let _ = reply.send(outcome);
                return;
            }
        }
    }
}

struct Db {
    // Delivered to the Orchestrator, but not yet marked on disk. One cursor per run.
    unsaved_reads: std::collections::HashMap<String, (i64, i64)>,
    conn: Connection,
    path: PathBuf,
    /// The folder with the notes.
    notes: PathBuf,
}

impl Db {
    fn open(path: &Path, notes: PathBuf) -> Result<Self> {
        if path != Path::new(MEMORY_PATH) {
            protect(path)?;
        }
        let mut conn = Connection::open(path)
            .with_context(|| format!("store: open database {}", path.display()))?;
        let version = user_version(&conn)?;
        ensure!(
            version <= SCHEMA_VERSION,
            "store: {} has schema version {version} but this build supports {SCHEMA_VERSION}, so it was not opened",
            path.display()
        );
        conn.execute_batch(PRAGMAS)?;
        if version < SCHEMA_VERSION {
            create(&mut conn)?;
        }
        Ok(Self {
            conn,
            unsaved_reads: Default::default(),
            path: path.to_path_buf(),
            notes,
        })
    }

    fn in_memory(&self) -> bool {
        self.path == Path::new(MEMORY_PATH)
    }

    /// Runs a request from the local endpoint. One that erases something also clears it from the log.
    fn local(
        &mut self,
        request: Value,
        apply: impl FnOnce(&mut Connection, Value) -> Result<Value>,
    ) -> Result<Value> {
        let erases = matches!(
            request["op"].as_str(),
            Some("delete" | "forget" | "reject" | "reset" | "save" | "settings" | "confirm")
        );
        let reply = apply(&mut self.conn, request)?;
        if erases {
            self.compact()?;
        }
        Ok(reply)
    }

    /// Gives freed pages back to the disk and empties the write-ahead log, which still holds deleted rows.
    fn compact(&self) -> Result<()> {
        {
            // SQLite frees one page for each row read here.
            let mut vacuum = self.conn.prepare("PRAGMA incremental_vacuum")?;
            let mut pages = vacuum.query([])?;
            while pages.next()?.is_some() {}
        }
        if !self.in_memory() {
            self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        }
        Ok(())
    }

    fn write(&mut self, msgs: Vec<Value>, tasks: &[tasks::Task]) -> Result<Vec<Value>> {
        let tx = self.conn.transaction()?;
        for task in tasks {
            tasks::save(&tx, task)?;
        }
        let mut fresh = Vec::with_capacity(msgs.len());
        for mut msg in msgs {
            if let Some(run) = msg.get("run") {
                upsert_run(&tx, run)?;
            } else if let Some(agent) = msg.get("agent") {
                upsert_agent(&tx, agent)?;
            } else if let Some(file) = msg.get_mut("file") {
                file["seq"] = files::insert(&tx, file)?.into();
            } else if msg.get("msg").is_some() {
                // Resume data stays on the store thread and never goes on the wire.
                let recipients = msg.as_object_mut().unwrap().remove("resume");
                let message = &mut msg["msg"];
                if message["to"] == "*" {
                    let workers = recipients
                        .as_ref()
                        .and_then(Value::as_array)
                        .context("A broadcast requires recipients.")?;
                    message["recipients"] = workers.iter().map(|w| w["id"].clone()).collect();
                }
                messages::check_replies(&tx, message)?;
                let seq = messages::insert(&tx, message)?;
                messages::track(&tx, message, seq, recipients)?;
                let copy = messages::copy_for_lead(&tx, message, seq)?;
                message["seq"] = seq.into();
                let cleared = messages::settle_referrals(&tx, message)?;
                fresh.push(msg);
                fresh.extend(copy);
                fresh.extend(cleared);
                continue;
            } else if let Some(event) = msg.get_mut("event") {
                let Some(seq) = insert_event(&tx, event)? else {
                    continue;
                };
                if let Some(fields) = event.as_object_mut() {
                    fields.insert("seq".to_owned(), Value::from(seq));
                }
                if let Some(resume) = msg.as_object_mut().unwrap().remove("resume") {
                    messages::save_session(&tx, seq, &msg["event"], &resume)?;
                }
            }
            fresh.push(msg);
        }
        tx.commit()?;
        Ok(fresh)
    }

    fn replay_start(&self, run: Option<&str>) -> Result<(Vec<Value>, Vec<Value>, i64)> {
        let (runs, agents) = match run {
            None => (
                query_json(&self.conn, RUNS, params![])?,
                query_json(&self.conn, AGENTS, params![])?,
            ),
            Some(run) => (
                query_json(&self.conn, RUN, params![run])?,
                query_json(&self.conn, AGENTS_OF_RUN, params![run])?,
            ),
        };
        let last = self
            .conn
            .query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |row| {
                row.get::<_, i64>(0)
            })?;
        Ok((runs, agents, last))
    }

    fn replay_page(
        &self,
        after: i64,
        last: i64,
        run: Option<&str>,
        files: bool,
    ) -> Result<Vec<Value>> {
        let mut page = match run {
            None => query_json(&self.conn, REPLAY_PAGE, params![after, last, files]),
            Some(run) => query_json(
                &self.conn,
                REPLAY_PAGE_OF_RUN,
                params![run, after, last, files],
            ),
        }?;
        for row in &mut page {
            if let Some(Value::String(path)) = row.as_object_mut().unwrap().remove("file_path") {
                *row = serde_json::json!({"seq":row["seq"],"run_id":row["run_id"],"agent_id":row["agent_id"],
                    "kind":row["kind"],"ts_ms":row["ts_ms"],"path":path});
            } else if let Some(Value::String(body)) = row.as_object_mut().unwrap().remove("message")
            {
                *row = messages::decode(row["seq"].as_i64().unwrap(), &body)?;
            }
        }
        Ok(page)
    }

    fn prune(&mut self, now: i64, keep: &[String]) -> Result<Vec<String>> {
        let cutoff = now - RETENTION_MS;
        let keep = serde_json::to_string(keep)?;
        let tx = self.conn.transaction()?;
        // A run with open tasks, or that somebody still works in, keeps what resumes its agents and what
        // they still wait on.
        tx.execute(
            "DELETE FROM events WHERE ((ts_ms < ?1 AND source IN ('telemetry','file')) OR ts_ms < ?3) AND NOT (
               (run_id IN (SELECT run_id FROM tasks WHERE state IN ('queued','in_progress'))
                 OR run_id IN (SELECT run FROM sessions WHERE closed_ms IS NULL)
                 OR run_id IN (SELECT value FROM json_each(?2)))
               AND (seq IN (SELECT seq FROM worker_sessions)
                 OR seq IN (SELECT seq FROM worker_inbox)
                 OR seq IN (SELECT seq FROM peer_messages)
                 OR seq IN (SELECT j.value FROM worker_sessions s, json_each(s.resume,'$.unanswered') j)
                 OR (message IS NOT NULL AND (kind = 'question'
                   OR (delivered_ms IS NULL AND json_extract(message,'$.to') = 'lead')))))",
            params![cutoff, keep, now - crate::ledger::RETENTION_MS],
        )?;
        crate::ledger::prune(&tx, now)?;
        crate::impact::prune(&tx, now)?;
        tasks::prune(&tx, now - HISTORY_MS)?;
        session::prune(&tx, now - HISTORY_MS)?;
        failures::prune(&tx, now)?;
        attempts::prune(&tx, now)?;
        let expired = {
            let mut stmt = tx.prepare(
                "DELETE FROM runs WHERE started_ms < ?1
                 AND run_id NOT IN (SELECT value FROM json_each(?2))
                 AND NOT EXISTS (SELECT 1 FROM events WHERE events.run_id = runs.run_id AND events.source = 'telemetry')
                 AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.run_id = runs.run_id AND tasks.state IN ('queued','in_progress'))
                 RETURNING run_id",
            )?;

            stmt.query_map(params![cutoff, keep], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<String>>>()?
        };
        tx.execute(
            "DELETE FROM agents WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = agents.run_id)",
            [],
        )?;
        tx.commit()?;
        self.compact()?;
        if let Err(error) = forget_aside(&self.path, now - HISTORY_MS) {
            eprintln!("heldout: could not delete an old database: {error}");
        }
        Ok(expired)
    }

    fn db_size(&self) -> Result<i64> {
        if self.in_memory() {
            let pages = self
                .conn
                .query_row("PRAGMA page_count", [], |row| row.get::<_, i64>(0))?;
            let page_size = self
                .conn
                .query_row("PRAGMA page_size", [], |row| row.get::<_, i64>(0))?;
            return Ok(pages * page_size);
        }
        let mut total = 0;
        for file in [
            self.path.clone(),
            sidecar(&self.path, "-wal"),
            sidecar(&self.path, "-shm"),
        ] {
            match fs::metadata(&file) {
                Ok(meta) => total += i64::try_from(meta.len())?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(total)
    }

    fn close(self) -> Result<()> {
        self.conn
            .close()
            .map_err(|(_, error)| anyhow::Error::from(error))
    }
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// The files that SQLite keeps beside a database.
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];
/// What comes after the name of a damaged database that was moved aside, before its number.
const ASIDE: &str = ".broken-";

/// Moves a database with its sidecars to the first free name.
fn set_aside(path: &Path) -> Result<PathBuf> {
    let aside = (1..)
        .map(|n| sidecar(path, &format!("{ASIDE}{n}")))
        .find(|aside| aside.symlink_metadata().is_err())
        .context("store: no free name")?;
    // The database goes last. SQLite would write an old log that is left behind into the new one.
    for suffix in SIDECARS.into_iter().chain([""]) {
        match fs::rename(sidecar(path, suffix), sidecar(&aside, suffix)) {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            moved => {
                moved.with_context(|| format!("store: move {} aside", path.display()))?;
            }
        }
    }
    Ok(aside)
}

/// Deletes the databases that were moved aside before `cutoff`. They hold conversations.
fn forget_aside(path: &Path, cutoff: i64) -> Result<()> {
    let name = path.file_name().unwrap_or_default();
    let prefix = format!("{}{ASIDE}", name.to_string_lossy());
    let dir = path.parent().filter(|dir| !dir.as_os_str().is_empty());
    for entry in fs::read_dir(dir.unwrap_or(".".as_ref()))? {
        let entry = entry?;
        // The move is the last change of the entry, not of its content.
        if entry.file_name().to_string_lossy().starts_with(&prefix)
            && entry.metadata()?.ctime() * 1000 < cutoff
        {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// Keeps the database private to its owner. SQLite copies the mode of the database to new sidecars, so the
/// file is created here first. Files that others can read are tightened.
fn protect(path: &Path) -> Result<()> {
    if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .with_context(|| format!("store: create {}", dir.display()))?;
    }
    let created = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path);
    if let Err(error) = created
        && error.kind() != ErrorKind::AlreadyExists
    {
        return Err(error).with_context(|| format!("store: create {}", path.display()));
    }
    for suffix in [""].into_iter().chain(SIDECARS) {
        let file = sidecar(path, suffix);
        let meta = match file.symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            meta => meta?,
        };
        ensure!(
            // SAFETY: geteuid has no arguments and does not borrow process data.
            meta.is_file() && meta.uid() == unsafe { libc::geteuid() },
            "store: {} must be a regular file that you own",
            file.display()
        );
        if meta.mode() & 0o077 != 0 {
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
        }
    }
    Ok(())
}

fn user_version(conn: &Connection) -> Result<i64> {
    let version = conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?;
    Ok(version)
}

fn create(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    for schema in [
        SCHEMA,
        crate::ledger::SCHEMA,
        messages::SCHEMA,
        files::SCHEMA,
        tasks::SCHEMA,
        session::SCHEMA,
        failures::SCHEMA,
        projects::SCHEMA,
        attempts::SCHEMA,
        crate::memory::SCHEMA,
        crate::impact::SCHEMA,
    ] {
        tx.execute_batch(schema)?;
    }
    tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    Ok(tx.commit()?)
}

fn upsert_run(tx: &Transaction<'_>, run: &Value) -> Result<()> {
    tx.prepare_cached(UPSERT_RUN)?.execute(params![
        field(run, "run_id"),
        field(run, "harness"),
        field(run, "started_ms"),
    ])?;
    Ok(())
}

fn upsert_agent(tx: &Transaction<'_>, agent: &Value) -> Result<()> {
    tx.prepare_cached(UPSERT_AGENT)?.execute(params![
        field(agent, "run_id"),
        field(agent, "agent_id"),
        field(agent, "role"),
        field(agent, "title"),
        field(agent, "family"),
        field(agent, "model"),
        field(agent, "effort"),
        field(agent, "access"),
        field(agent, "first_ms"),
        field(agent, "effort_source"),
        field(agent, "parent_id"),
        field(agent, "task_id"),
    ])?;
    Ok(())
}

/// Read the model at this point in the batch, before later agent updates can change it.
fn usage_estimate(tx: &Transaction<'_>, event: &Value) -> Result<Option<f64>> {
    if event["kind"] != "usage" || event["agent_id"] == "main" {
        return Ok(None);
    }
    let (Some(input), Some(output)) = (event["tok_in"].as_u64(), event["tok_out"].as_u64()) else {
        return Ok(None);
    };
    let model = tx
        .prepare_cached("SELECT model FROM agents WHERE run_id = ?1 AND agent_id = ?2")?
        .query_row(
            params![event["run_id"].as_str(), event["agent_id"].as_str()],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    Ok(model.and_then(|model| {
        let harness = event["harness"].as_str().unwrap_or_default();
        let id = crate::failures::catalog_model_id(harness, &model);
        crate::router::estimated_usd(&id, input, output)
    }))
}

fn insert_event(tx: &Transaction<'_>, event: &mut Value) -> Result<Option<i64>> {
    event
        .as_object_mut()
        .context("store: event must be a JSON object")?
        .remove("estimated_usd");
    if let Some(usd) = usage_estimate(tx, event)? {
        event["estimated_usd"] = usd.into();
    }
    let values = EVENT_FIELDS.iter().map(|key| field(event, key));
    let seq = tx
        .prepare_cached(INSERT_EVENT)?
        .query_row(params_from_iter(values), |row| row.get::<_, i64>(0))
        .optional()?;
    Ok(seq)
}

/// Reads one object field as a SQL value. A missing field is stored as NULL.
fn field(object: &Value, key: &str) -> Sql {
    object.get(key).map_or(Sql::Null, to_sql)
}

/// Binds JSON scalars as SQL scalars. Strings stay plain text, and arrays or objects are stored as JSON text.
fn to_sql(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::Bool(flag) => Sql::Integer(i64::from(*flag)),
        Value::Number(number) => match number.as_i64() {
            Some(integer) => Sql::Integer(integer),
            None => number.as_f64().map_or(Sql::Null, Sql::Real),
        },
        Value::String(text) => Sql::Text(text.clone()),
        Value::Array(_) | Value::Object(_) => Sql::Text(value.to_string()),
    }
}

pub(crate) fn query_json<P: Params>(conn: &Connection, sql: &str, values: P) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let rows = stmt.query_map(values, |row| {
        let mut object = Map::with_capacity(names.len());
        for (index, name) in names.iter().enumerate() {
            let value = json_column(row, index, name)?;
            if name != "estimated_usd" || !value.is_null() {
                object.insert(name.clone(), value);
            }
        }
        Ok(Value::Object(object))
    })?;
    let out = rows.collect::<rusqlite::Result<Vec<Value>>>()?;
    Ok(out)
}

fn json_column(row: &Row<'_>, index: usize, name: &str) -> rusqlite::Result<Value> {
    Ok(match row.get_ref(index)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(integer) => Value::from(integer),
        ValueRef::Real(real) => Value::from(real),
        ValueRef::Text(text) => {
            let text = std::str::from_utf8(text).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
            })?;
            Value::String(text.to_owned())
        }
        ValueRef::Blob(_) => {
            return Err(rusqlite::Error::InvalidColumnType(
                index,
                name.to_owned(),
                Type::Blob,
            ));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    const NOW: i64 = 2_000_000_000_000;
    const DAY: i64 = 24 * 60 * 60 * 1000;

    fn run(run_id: &str, started_ms: i64) -> Value {
        json!({"run": {"run_id": run_id, "harness": "codex", "started_ms": started_ms}})
    }

    fn event(dkey: &str, ts_ms: i64, run_id: &str) -> Value {
        json!({"event": {
            "run_id": run_id, "agent_id": "main", "session_id": "s", "harness": "codex", "kind": "usage",
            "ts_ms": ts_ms, "recv_ms": ts_ms, "dkey": dkey, "tool": null, "ok": null,
            "tok_in": 10, "tok_out": 5, "fill_pm": 100
        }})
    }

    fn agent(run_id: &str, agent_id: &str, title: Value, first_ms: i64) -> Value {
        json!({"agent": {
            "run_id": run_id, "agent_id": agent_id, "role": "implementer", "title": title, "family": "openai",
            "model": "gpt-6.3-astra", "effort": "xhigh", "access": null, "first_ms": first_ms
        }})
    }

    fn schema_version(path: &Path) -> Result<i64> {
        let conn = Connection::open(path)?;
        let version = conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?;
        Ok(version)
    }

    fn table_names(path: &Path) -> Result<Vec<String>> {
        let conn = Connection::open(path)?;
        let mut stmt = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")?;
        let names = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(names)
    }

    fn sorted_ids(values: &[Value], key: &str) -> Vec<String> {
        let mut ids: Vec<String> = values
            .iter()
            .filter_map(|v| v[key].as_str().map(str::to_owned))
            .collect();
        ids.sort();
        ids
    }

    #[test]
    fn store_is_clone_send_and_sync() {
        fn assert_traits<T: Clone + Send + Sync>() {}
        assert_traits::<Store>();
    }

    #[test]
    fn sql_binding_keeps_strings_as_text() {
        assert_eq!(to_sql(&json!("7")), Sql::Text("7".to_owned()));
        assert_eq!(to_sql(&json!(7)), Sql::Integer(7));
        assert_eq!(to_sql(&json!(true)), Sql::Integer(1));
        assert_eq!(to_sql(&json!(1.5)), Sql::Real(1.5));
        assert_eq!(to_sql(&Value::Null), Sql::Null);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn open_creates_current_schema_in_wal_mode() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let store = Store::open(&path).await?;
        assert_eq!(schema_version(&path)?, SCHEMA_VERSION);
        let names = table_names(&path)?;
        for table in [
            "runs",
            "agents",
            "events",
            "ledger_scopes",
            "ledger_agents",
            "ledger_deleted",
        ] {
            assert!(
                names.iter().any(|name| name == table),
                "missing table {table}"
            );
        }
        let conn = Connection::open(&path)?;
        let mode = conn.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))?;
        assert_eq!(mode, "wal");
        let vacuum = conn.query_row("PRAGMA auto_vacuum", [], |row| row.get::<_, i64>(0))?;
        assert_eq!(vacuum, 2);
        drop(conn);
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn write_numbers_events_once_and_keeps_agent_titles() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("heldout.db")).await?;
        let milestone = json!({"milestone": {"run_id": "r", "agent_id": "main", "done": 1, "total": 2, "label": "x"}});
        let first = store
            .write(vec![
                run("r", 1),
                event("a", NOW, "r"),
                event("b", NOW, "r"),
                milestone.clone(),
            ])
            .await?;
        let seqs: Vec<i64> = first
            .iter()
            .filter_map(|msg| msg["event"]["seq"].as_i64())
            .collect();
        assert_eq!(seqs, vec![1, 2]);
        assert_eq!(first.len(), 4);
        assert_eq!(first[3], milestone);
        assert!(store.write(vec![event("a", NOW, "r")]).await?.is_empty());
        let (runs, _, last) = store.replay_start(None).await?;
        assert_eq!(
            runs,
            vec![json!({"run_id": "r", "harness": "codex", "started_ms": 1})]
        );
        assert_eq!(last, 2);

        store
            .write(vec![agent("r", "w1", json!("First title"), 1)])
            .await?;
        store.write(vec![agent("r", "w1", Value::Null, 1)]).await?;
        let (_, agents, _) = store.replay_start(None).await?;
        assert_eq!(agents[0]["title"], "First title");
        store
            .write(vec![agent("r", "w1", json!("Retitled"), 1)])
            .await?;
        let (_, agents, _) = store.replay_start(None).await?;
        assert_eq!(agents[0]["title"], "Retitled");
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_failed_write_leaves_no_partial_rows() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("heldout.db")).await?;
        let failed = store
            .write(vec![run("atomic", 1), json!({"event": "not an object"})])
            .await;
        assert!(failed.is_err());
        let (runs, _, _) = store.replay_start(Some("atomic".to_owned())).await?;
        assert!(runs.is_empty());
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn paged_replay_has_a_fixed_boundary_and_one_run() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("heldout.db")).await?;
        let mut batch = vec![
            run("r", 1),
            run("other", 1),
            agent("r", "main", json!("T"), 1),
        ];
        batch.extend((0..520).map(|i| event(&i.to_string(), NOW, "r")));
        batch.push(event("other", NOW, "other"));
        store.write(batch).await?;

        let (runs, _, last) = store.replay_start(Some("r".to_owned())).await?;
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0]["run_id"], "r");
        assert_eq!(last, 521);
        store.write(vec![event("live", NOW, "r")]).await?;

        let page = store.replay_page(0, last, Some("r".to_owned())).await?;
        assert_eq!(page.len(), 512);
        let keys: Vec<&str> = page[0]
            .as_object()
            .map(|map| map.keys().map(String::as_str).collect())
            .unwrap_or_default();
        assert_eq!(
            keys,
            [
                "agent_id", "fill_pm", "harness", "kind", "ok", "recv_ms", "run_id", "seq", "ts_ms"
            ]
        );
        let after = page[511]["seq"].as_i64().unwrap_or_default();
        let rest = store.replay_page(after, last, Some("r".to_owned())).await?;
        assert_eq!(rest.len(), 8);
        assert_eq!(rest[7]["seq"], 520);
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn prune_drops_expired_events_and_unkept_runs() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("heldout.db")).await?;
        let old = NOW - 25 * 3_600_000;
        store
            .write(vec![
                run("r-live", old),
                agent("r-live", "main", json!("Live"), old),
                event("old-live", old, "r-live"),
                event("new-live", NOW, "r-live"),
                run("r-kept", old),
                agent("r-kept", "main", Value::Null, old),
                event("old-kept", old, "r-kept"),
                run("r-stale", old),
                agent("r-stale", "main", Value::Null, old),
                event("old-stale", old, "r-stale"),
            ])
            .await?;

        let removed = store.prune(NOW, vec!["r-kept".to_owned()]).await?;
        assert_eq!(removed, vec!["r-stale".to_owned()]);
        let (runs, agents, last) = store.replay_start(None).await?;
        assert_eq!(sorted_ids(&runs, "run_id"), ["r-kept", "r-live"]);
        assert_eq!(sorted_ids(&agents, "run_id"), ["r-kept", "r-live"]);
        let page = store.replay_page(0, last, None).await?;
        assert_eq!(page.len(), 1);
        assert_eq!(page[0]["run_id"], "r-live");
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_role_stays_in_snapshots_and_survives_records_that_omit_it() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("heldout.db")).await?;
        let named = |run_id: &str, role: Value| {
            let mut record = agent(run_id, "w1", json!("Edit"), 1);
            record["agent"]["role"] = role;
            record["agent"]["access"] = json!("full");
            record
        };
        store
            .write(vec![
                run("r", 1),
                run("other", 1),
                agent("r", "w1", Value::Null, 1),
                named("r", json!("tester")),
                named("other", Value::Null),
            ])
            .await?;
        let role_of = |agents: &[Value], run_id: &str| {
            agents
                .iter()
                .find(|a| a["run_id"] == run_id)
                .map(|a| a["role"].clone())
        };
        let (_, agents, _) = store.replay_start(None).await?;
        assert_eq!(role_of(&agents, "r"), Some(json!("tester")));
        assert_eq!(role_of(&agents, "other"), Some(Value::Null));
        let (_, one, _) = store.replay_start(Some("r".to_owned())).await?;
        assert_eq!(role_of(&one, "r"), Some(json!("tester")));

        // A resumed turn sends the same record. Telemetry sends none, and a null never erases it.
        for record in [named("r", json!("tester")), named("r", Value::Null)] {
            store.write(vec![record]).await?;
            let (_, agents, _) = store.replay_start(Some("r".to_owned())).await?;
            assert_eq!(role_of(&agents, "r"), Some(json!("tester")));
            assert_eq!(agents[0]["access"], "full");
        }
        store.write(vec![named("r", json!("planner"))]).await?;
        let (_, agents, _) = store.replay_start(None).await?;
        assert_eq!(role_of(&agents, "r"), Some(json!("planner")));
        assert_eq!(role_of(&agents, "other"), Some(Value::Null));
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn newer_schema_is_refused_without_edits() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let future = SCHEMA_VERSION + 1;
        Connection::open(&path)?
            .execute_batch(&format!("CREATE TABLE future (x INTEGER); INSERT INTO future VALUES (1); PRAGMA user_version = {future};"))?;
        let before = fs::read(&path)?;

        let error = Store::open(&path)
            .await
            .err()
            .ok_or_else(|| anyhow!("newer database was opened"))?;
        assert!(
            error
                .to_string()
                .contains(&format!("schema version {future}")),
            "{error}"
        );
        assert_eq!(fs::read(&path)?, before);
        assert_eq!(schema_version(&path)?, future);
        assert!(!dir.path().join("heldout.db-wal").exists());
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn only_a_damaged_database_moves_aside_and_it_goes_after_30_days() -> Result<()> {
        use rusqlite::ffi;
        for (code, moves) in [
            (ffi::SQLITE_NOTADB, true),
            (ffi::SQLITE_CORRUPT, true),
            (ffi::SQLITE_CORRUPT_INDEX, true),
            (ffi::SQLITE_BUSY, false),
            (ffi::SQLITE_LOCKED, false),
            (ffi::SQLITE_CANTOPEN, false),
            (ffi::SQLITE_IOERR, false),
            (ffi::SQLITE_FULL, false),
        ] {
            let error = rusqlite::Error::SqliteFailure(ffi::Error::new(code), None);
            let error = anyhow::Error::from(error).context("open");
            assert_eq!(damaged(&error), moves, "{code}");
        }

        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let names = || -> Vec<String> {
            let files = fs::read_dir(dir.path()).unwrap();
            let names = files.map(|f| f.unwrap().file_name().into_string().unwrap());
            let mut names: Vec<_> = names.filter(|n| n.contains(ASIDE)).collect();
            names.sort();
            names
        };
        // A newer version can still read its own.
        let newer = format!("PRAGMA user_version = {};", SCHEMA_VERSION + 1);
        Connection::open(&path)?.execute_batch(&newer)?;
        assert!(
            Store::open_or_replace(&path, "memory".into())
                .await
                .is_err()
        );
        assert_eq!(schema_version(&path)?, SCHEMA_VERSION + 1);
        assert_eq!(names(), [""; 0]);

        let garbage = "no database".repeat(1000);
        fs::write(&path, &garbage)?;
        fs::write(sidecar(&path, "-wal"), "its log")?;
        assert_eq!(set_aside(&path)?, sidecar(&path, ".broken-1"));
        fs::write(&path, &garbage)?;
        let (store, aside) = Store::open_or_replace(&path, "memory".into()).await?;
        let aside = aside.expect("a new name");
        assert_eq!(aside, sidecar(&path, ".broken-2"));
        assert_eq!(fs::read_to_string(&aside)?, garbage);
        store.close().await?;

        let (store, aside) = Store::open_or_replace(&path, "memory".into()).await?;
        assert_eq!(aside, None);
        let all = [
            "heldout.db.broken-1",
            "heldout.db.broken-1-wal",
            "heldout.db.broken-2",
        ];
        for (days, left) in [(29, &all[..]), (31, &[])] {
            store.prune(crate::now_ms() + days * DAY, vec![]).await?;
            assert_eq!(names(), left, "{days} days");
        }
        store.close().await
    }

    #[tokio::test]
    async fn a_database_moves_aside_wherever_its_damage_is() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let whole = dir.path().join("whole.db");
        Store::open(&whole).await?.close().await?;
        let db = Connection::open(&whole)?;
        let size: usize = db.query_row("PRAGMA page_size", [], |row| row.get(0))?;
        let roots = db
            .prepare("SELECT name, rootpage FROM sqlite_master WHERE rootpage > 0")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, usize)>>>()?;
        db.close().map_err(|(_, error)| error)?;
        let names = ["tasks", "sessions", "session_log", "events", "events_run"];
        assert!(
            names
                .iter()
                .all(|n| roots.iter().any(|(root, _)| root == n))
        );
        for (name, page) in roots {
            let path = dir.path().join(format!("{name}.db"));
            let mut bytes = fs::read(&whole)?;
            bytes[(page - 1) * size..page * size].fill(0xA5);
            fs::write(&path, &bytes)?;
            let (store, aside) = Store::open_or_replace(&path, "memory".into()).await?;
            let aside = aside.unwrap_or_else(|| panic!("{name} stays"));
            assert_eq!(fs::read(aside)?, bytes, "{name}");
            assert!(store.tasks(None).await?.is_empty());
            store.close().await?;
        }
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn database_files_are_private_and_regular() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("state").join("heldout.db");
        let mode = |file: &Path| Ok::<_, std::io::Error>(file.metadata()?.mode() & 0o777);
        let store = Store::open(&path).await?;
        store.write(vec![run("r", 1)]).await?;
        assert_eq!(mode(&dir.path().join("state"))?, 0o700);
        for suffix in ["", "-wal", "-shm"] {
            assert_eq!(mode(&sidecar(&path, suffix))?, 0o600, "{suffix}");
        }
        store.close().await?;

        // Somebody made it readable.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
        Store::open(&path).await?.close().await?;
        assert_eq!(mode(&path)?, 0o600);

        let link = dir.path().join("link.db");
        std::os::unix::fs::symlink(&path, &link)?;
        assert!(Store::open(&link).await.is_err());
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_panicking_request_rolls_back_and_spares_the_writer() -> Result<()> {
        let store = Store::open(Path::new(MEMORY_PATH)).await?;
        let outcome = store
            .call(|db| -> Result<()> {
                let tx = db.conn.transaction()?;
                upsert_run(&tx, &run("lost", 1)["run"])?;
                panic!("expected by this test")
            })
            .await;
        assert!(outcome.is_err());
        store.write(vec![run("kept", 1)]).await?;
        let (runs, _, _) = store.replay_start(None).await?;
        assert_eq!(sorted_ids(&runs, "run_id"), ["kept"]);
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn erasing_requests_empty_the_write_ahead_log() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let store = Store::open(&path).await?;
        for (op, erases) in [
            ("list", false),
            ("delete", true),
            ("forget", true),
            ("save", true),
            ("settings", true),
            ("reject", true),
            ("reset", true),
        ] {
            store.write(vec![run(op, 1)]).await?;
            store
                .call(move |db| db.local(json!({"op": op}), |_, _| Ok(Value::Null)))
                .await?;
            assert_eq!(
                sidecar(&path, "-wal").metadata()?.len() == 0,
                erases,
                "{op}"
            );
        }
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn pruning_returns_every_free_page_to_the_disk() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("heldout.db");
        let store = Store::open(&path).await?;
        let old = NOW - 2 * DAY;
        store
            .write(
                (0..2000)
                    .map(|i| event(&format!("e{i}"), old, "r"))
                    .collect(),
            )
            .await?;
        store.prune(NOW, Vec::new()).await?;
        let conn = Connection::open(&path)?;
        let free = conn.query_row("PRAGMA freelist_count", [], |row| row.get::<_, i64>(0))?;
        assert_eq!(free, 0);
        drop(conn);
        store.close().await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn open_reports_a_directory_path_as_an_error() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert!(Store::open(dir.path()).await.is_err());
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn closed_store_rejects_calls_and_close_is_idempotent() -> Result<()> {
        async fn answer<T>(call: impl Future<Output = Result<T>>) -> String {
            match tokio::time::timeout(Duration::from_secs(2), call).await {
                Ok(Ok(_)) => "ok".into(),
                Ok(Err(error)) => error.to_string(),
                Err(_) => "no answer".into(),
            }
        }
        let store = Store::open(Path::new(MEMORY_PATH)).await?;
        let (go, wait) = std::sync::mpsc::channel();
        let (call, close) = (store.jobs.reserve().await?, store.jobs.reserve().await?);
        let (called, late_call) = oneshot::channel();
        let (closed_again, late_close) = oneshot::channel();
        let answers = tokio::join!(
            // Holds the thread until the next three wait in the queue.
            answer(store.call(move |_| Ok(wait.recv()?))),
            answer(store.close()),
            answer(store.close()),
            answer(store.write(vec![run("r", 1)])),
            // These two have their place already and fill it once the queue is closed.
            answer(async { late_call.await.map_err(|_| closed()) }),
            answer(async { late_close.await.map_err(|_| closed())? }),
            async {
                go.send(()).unwrap();
                while !store.jobs.is_closed() {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
                call.send(Job::Call(Box::new(|_| _ = called.send(()))));
                close.send(Job::Close(closed_again));
            },
        );
        let (first, close, again, write, late_call, late_close, ()) = answers;
        let answers = [first, close, again, write, late_call, late_close];
        let refused = "store is closed";
        assert_eq!(answers, ["ok", "ok", "ok", refused, refused, "ok"]);
        assert_eq!(answer(store.write(vec![run("r", 1)])).await, refused);
        assert_eq!(answer(store.close()).await, "ok");
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn memory_database_opens_and_reports_size() -> Result<()> {
        let store = Store::open(Path::new(MEMORY_PATH)).await?;
        store.write(vec![run("r", 1)]).await?;
        assert!(store.db_size().await? > 0);
        store.close().await
    }
}
