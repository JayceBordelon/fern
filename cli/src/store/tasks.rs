//! The task queue. A task's `title`, `brief` and `result` stay on this machine: nothing here reaches
//! telemetry, history export or sync. Ids count from 1 in each run and never go back.
use super::*;
use crate::{
    rubric::Rubric,
    tasks::{LEAD, reason},
};
use serde::{Deserialize, Serialize};

/// `size` in `tasks` stays empty. 1.0.2 and earlier read it and take nothing for the default.
pub(super) const SCHEMA: &str = "
CREATE TABLE run_counters (run_id TEXT PRIMARY KEY, agent INTEGER NOT NULL DEFAULT 0,
    task INTEGER NOT NULL DEFAULT 0, starts INTEGER NOT NULL DEFAULT 0,
    extra INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0);
CREATE TABLE tasks (
    run_id TEXT NOT NULL, task_id TEXT NOT NULL, parent_task_id TEXT, created_by TEXT NOT NULL,
    title TEXT NOT NULL, brief TEXT NOT NULL, kind TEXT NOT NULL, size TEXT, role TEXT,
    model TEXT, effort TEXT, full_access INTEGER NOT NULL, workspace TEXT, cwd TEXT,
    after TEXT NOT NULL, held INTEGER NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL,
    claimed_by TEXT, attempt INTEGER NOT NULL, reason TEXT, result TEXT,
    created_ms INTEGER NOT NULL, claimed_ms INTEGER, finished_ms INTEGER,
    updated_ms INTEGER NOT NULL, extra TEXT NOT NULL,
    PRIMARY KEY (run_id, task_id));
ALTER TABLE agents ADD COLUMN parent_id TEXT;
ALTER TABLE agents ADD COLUMN task_id TEXT;
";

/// The day the start counts belong to. An older Fern refuses a newer schema version but ignores a
/// column it does not know, so this is added at every open that misses it.
pub(super) fn prepare(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    if !has_column(&tx, "run_counters", "day")? {
        tx.execute_batch("ALTER TABLE run_counters ADD COLUMN day INTEGER NOT NULL DEFAULT 0")?;
    }
    Ok(tx.commit()?)
}

/// Continues each run after the highest worker number it has used. No row is renumbered.
pub(super) const SEED: &str = "
INSERT INTO run_counters (run_id, agent)
SELECT run_id, max(CAST(substr(agent_id, 2) AS INTEGER)) FROM (
    SELECT run_id, agent_id FROM agents UNION ALL SELECT run_id, agent_id FROM events
    UNION ALL SELECT run_id, agent_id FROM worker_inbox
    UNION ALL SELECT run_id, agent_id FROM worker_sessions
    UNION ALL SELECT run_id, agent_id FROM ledger_agents)
WHERE run_id IS NOT NULL AND agent_id GLOB 'w[0-9]*' AND substr(agent_id, 2) NOT GLOB '*[^0-9]*'
GROUP BY run_id;
";

#[derive(Clone, Copy, Default, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum State {
    #[default]
    Queued,
    InProgress,
    Done,
    Failed,
    Cancelled,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Queued => "queued",
            State::InProgress => "in_progress",
            State::Done => "done",
            State::Failed => "failed",
            State::Cancelled => "cancelled",
        }
    }
    fn parse(text: &str) -> Self {
        match text {
            "in_progress" => State::InProgress,
            "done" => State::Done,
            "failed" => State::Failed,
            "cancelled" => State::Cancelled,
            _ => State::Queued,
        }
    }
    /// Waiting to start or running. Everything else is history.
    pub fn open(self) -> bool {
        matches!(self, State::Queued | State::InProgress)
    }
}

/// Bookkeeping for the engine. Clients see only `chosen_by`, `folder` and `rubric`. 1.0.2 drops a field
/// it does not know when it writes the row.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Extra {
    /// The `local::workspace_id` of the creator's directory, so workspace erasure finds the row.
    pub workspace_id: Option<String>,
    /// The route of the latest attempt.
    pub route: Option<Value>,
    /// The agent of the attempt a retry follows.
    pub previous: Option<String>,
    /// The approach before failed, so the agent of the latest retry starts without the earlier work.
    pub fresh: bool,
    /// The next launch repeats `route` because the last one produced nothing.
    pub same_route: bool,
    /// A launch that produced nothing has already been queued again once.
    pub requeued: bool,
    /// The latest attempt produced output, so its launch did not fail.
    pub output: bool,
    /// The branch of the latest attempt, when it writes on its own.
    pub branch: Option<String>,
    /// The creator has been told how this task stands.
    pub reported: bool,
    /// The driver reported the finished result with `report_failure`, so it may be retried.
    pub failure_reported: bool,
    /// What a running agent said with `task_done`, applied when its turn ends.
    pub verdict: Option<(String, bool)>,
    /// Why the folder of its finished agent stays, as a sentence for the user.
    pub folder: Option<String>,
    /// `lead` or the worker that named its model. Missing when an earlier version chose it.
    pub chosen_by: Option<String>,
    /// Its model cannot start, and whoever queued it has been told or is about to be.
    pub blocked: bool,
    /// What its work is graded on. Missing in tasks of agents, in those from before rubrics, and once
    /// the Orchestrator does it itself. They count as accepted when they are done.
    pub rubric: Option<Rubric>,
    /// The criteria of a task that the Orchestrator does itself. A retry puts them back, because then
    /// an agent does the work.
    pub waived: Option<Rubric>,
    /// The latest milestone, so progress survives a restart.
    pub progress: Option<Value>,
}

#[derive(Clone, Default)]
pub(crate) struct Task {
    pub run: String,
    pub id: String,
    pub parent: Option<String>,
    /// `lead` or a worker id. It receives the result.
    pub created_by: String,
    pub title: String,
    pub brief: String,
    pub kind: String,
    pub role: Option<String>,
    /// Missing only in tasks that 1.0.2 or earlier queued.
    pub model: Option<String>,
    pub effort: Option<String>,
    pub full: bool,
    pub workspace: Option<String>,
    pub cwd: Option<String>,
    pub after: Vec<String>,
    pub held: bool,
    pub position: i64,
    pub state: State,
    pub claimed_by: Option<String>,
    pub attempt: i64,
    pub reason: Option<String>,
    pub result: Option<String>,
    pub created_ms: i64,
    pub claimed_ms: Option<i64>,
    pub finished_ms: Option<i64>,
    pub updated_ms: i64,
    pub extra: Extra,
}

impl Task {
    /// A restart ended its agent, or the agent that queued it. That is no failure, so it can be
    /// taken up again.
    pub fn interrupted(&self) -> bool {
        self.state == State::Cancelled && self.reason.as_deref() == Some(reason::INTERRUPTED)
    }
    /// How a cancelled task ended, for a sentence about it.
    pub fn cancelled(&self) -> &'static str {
        match self.interrupted() {
            true => "was interrupted by a restart",
            false => "was cancelled",
        }
    }
    /// Done, and every criterion passes. Only then may other work build on it. `state` stays `done`
    /// either way, because 1.0.2 would start a task again whose state it does not know.
    pub fn accepted(&self) -> bool {
        self.state == State::Done && self.extra.rubric.as_ref().is_none_or(Rubric::accepted)
    }
    /// Done, but the Orchestrator still has to grade it or have it changed.
    pub fn undecided(&self) -> bool {
        self.state == State::Done && !self.accepted()
    }
    /// The catalog ID of the model of the latest attempt.
    pub fn ran_model(&self) -> String {
        let route = self.extra.route.as_ref();
        let field = |key: &str| route.and_then(|r| r[key].as_str()).unwrap_or_default();
        crate::failures::catalog_model_id(field("harness"), field("model"))
    }
    fn rubric(&self) -> Value {
        match &self.extra.rubric {
            Some(rubric) => rubric.wire(),
            None if self.created_by == LEAD && self.claimed_by.as_deref() == Some(LEAD) => {
                serde_json::json!({"state":"not_graded","by":LEAD})
            }
            None => Value::Null,
        }
    }
    /// The whole row as clients see it. A stream of every run leaves out `brief`, `result`, `folder`
    /// and `rubric`.
    pub fn wire(&self) -> Value {
        serde_json::json!({
            "v":1,"run_id":self.run,"task_id":self.id,"parent_task_id":self.parent,
            "created_by":self.created_by,"title":self.title,"brief":self.brief,"kind":self.kind,
            "role":self.role,"model":self.model,"effort":self.effort,"chosen_by":self.extra.chosen_by,
            "state":self.state,"claimed_by":self.claimed_by,"held":self.held,"after":self.after,
            "position":self.position,"attempt":self.attempt,"reason":self.reason,
            "result":self.result,"created_ms":self.created_ms,"claimed_ms":self.claimed_ms,
            "finished_ms":self.finished_ms,"folder":self.extra.folder,"rubric":self.rubric()
        })
    }

    /// The row for an agent that lists the tasks of a run. No agent hears about grading.
    pub fn plain(&self) -> Value {
        let mut row = self.wire();
        for hidden in ["rubric", "reason", "attempt"] {
            row.as_object_mut().map(|row| row.remove(hidden));
        }
        row
    }

    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        let after: String = row.get("after")?;
        let state: String = row.get("state")?;
        let extra: String = row.get("extra")?;
        Ok(Self {
            run: row.get("run_id")?,
            id: row.get("task_id")?,
            parent: row.get("parent_task_id")?,
            created_by: row.get("created_by")?,
            title: row.get("title")?,
            brief: row.get("brief")?,
            kind: row.get("kind")?,
            role: row.get("role")?,
            model: row.get("model")?,
            effort: row.get("effort")?,
            full: row.get("full_access")?,
            workspace: row.get("workspace")?,
            cwd: row.get("cwd")?,
            after: serde_json::from_str(&after).unwrap_or_default(),
            held: row.get("held")?,
            position: row.get("position")?,
            state: State::parse(&state),
            claimed_by: row.get("claimed_by")?,
            attempt: row.get("attempt")?,
            reason: row.get("reason")?,
            result: row.get("result")?,
            created_ms: row.get("created_ms")?,
            claimed_ms: row.get("claimed_ms")?,
            finished_ms: row.get("finished_ms")?,
            updated_ms: row.get("updated_ms")?,
            extra: serde_json::from_str(&extra).unwrap_or_default(),
        })
    }
}

const UPSERT: &str = "INSERT OR REPLACE INTO tasks (run_id, task_id, parent_task_id, created_by,
    title, brief, kind, role, model, effort, full_access, workspace, cwd, after, held,
    position, state, claimed_by, attempt, reason, result, created_ms, claimed_ms, finished_ms,
    updated_ms, extra) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,
    ?19,?20,?21,?22,?23,?24,?25,?26)";

pub(super) fn save(tx: &Transaction<'_>, t: &Task) -> Result<()> {
    tx.prepare_cached(UPSERT)?.execute(params![
        t.run,
        t.id,
        t.parent,
        t.created_by,
        t.title,
        t.brief,
        t.kind,
        t.role,
        t.model,
        t.effort,
        t.full,
        t.workspace,
        t.cwd,
        serde_json::to_string(&t.after)?,
        t.held,
        t.position,
        t.state.as_str(),
        t.claimed_by,
        t.attempt,
        t.reason,
        t.result,
        t.created_ms,
        t.claimed_ms,
        t.finished_ms,
        t.updated_ms,
        serde_json::to_string(&t.extra)?,
    ])?;
    Ok(())
}

/// Drops finished rows after their month. An open task and its progress never expire, and neither does
/// what a queued one waits on: without its row the wait would be over.
pub(super) fn prune(tx: &Transaction<'_>, cutoff: i64) -> Result<()> {
    tx.execute(
        "DELETE FROM tasks WHERE updated_ms < ?1 AND state NOT IN ('queued','in_progress')
         AND NOT EXISTS (SELECT 1 FROM tasks w, json_each(w.after) j
             WHERE w.run_id = tasks.run_id AND w.state = 'queued' AND j.value = tasks.task_id)",
        [cutoff],
    )?;
    Ok(())
}

/// Workspace erasure removes the task text filed under it, but none of the open session.
pub(crate) fn erase(tx: &Transaction<'_>, workspace: &str, run: Option<&str>) -> Result<()> {
    tx.execute(
        "DELETE FROM tasks WHERE json_extract(extra,'$.workspace_id') = ?1
         AND (?2 IS NULL OR run_id = ?2)
         AND run_id NOT IN (SELECT run FROM sessions WHERE closed_ms IS NULL)",
        params![workspace, run],
    )?;
    Ok(())
}

/// One counter of a run, raised by `by` and returned.
fn bump(tx: &Connection, run: &str, column: &str, by: i64) -> Result<i64> {
    let sql = format!(
        "INSERT INTO run_counters (run_id, {column}) VALUES (?1, ?2)
         ON CONFLICT (run_id) DO UPDATE SET {column} = {column} + ?2 RETURNING {column}"
    );
    Ok(tx.query_row(&sql, params![run, by], |row| row.get(0))?)
}

/// A run can go on for weeks, so its start limit begins again every day.
fn new_day(conn: &Connection, run: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO run_counters (run_id, day) VALUES (?1, ?2)
         ON CONFLICT (run_id) DO UPDATE SET day = ?2, starts = 0, extra = 0, told = 0
         WHERE day != ?2",
        params![run, crate::local_day(crate::now_ms())],
    )?;
    Ok(())
}

/// The agent starts a run has used today, what `queue_extend` added and whether the driver was told.
#[derive(Default, Clone, Copy)]
pub(crate) struct Starts {
    pub used: i64,
    pub extra: i64,
    pub told: bool,
}

impl Store {
    /// The tasks of one run, or of every run, in run and queue order.
    pub(crate) async fn tasks(&self, run: Option<String>) -> Result<Vec<Task>> {
        self.call(move |db| {
            let mut stmt = db.conn.prepare_cached(
                "SELECT * FROM tasks WHERE ?1 IS NULL OR run_id = ?1
                 ORDER BY run_id, position",
            )?;
            let rows = stmt.query_map([run], Task::read)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    #[cfg(test)]
    async fn save_tasks(&self, tasks: Vec<Task>) -> Result<()> {
        self.write_with(Vec::new(), tasks).await.map(drop)
    }

    /// Allocates the next agent number of a run.
    pub(crate) async fn next_agent(&self, run: String) -> Result<i64> {
        self.call(move |db| bump(&db.conn, &run, "agent", 1)).await
    }

    /// Allocates `count` task numbers and returns the first.
    pub(crate) async fn next_tasks(&self, run: String, count: i64) -> Result<i64> {
        self.call(move |db| Ok(bump(&db.conn, &run, "task", count)? - count + 1))
            .await
    }

    pub(crate) async fn starts(&self, run: String) -> Result<Starts> {
        self.call(move |db| {
            Ok(db
                .conn
                .query_row(
                    "SELECT starts, extra, told FROM run_counters WHERE run_id = ?1 AND day = ?2",
                    params![run, crate::local_day(crate::now_ms())],
                    |row| {
                        Ok(Starts {
                            used: row.get(0)?,
                            extra: row.get(1)?,
                            told: row.get(2)?,
                        })
                    },
                )
                .optional()?
                .unwrap_or_default())
        })
        .await
    }

    pub(crate) async fn count_start(&self, run: String) -> Result<()> {
        self.call(move |db| {
            new_day(&db.conn, &run)?;
            bump(&db.conn, &run, "starts", 1).map(drop)
        })
        .await
    }

    /// Records that the driver was told the run reached its start limit.
    pub(crate) async fn mark_told(&self, run: String) -> Result<()> {
        self.call(move |db| {
            new_day(&db.conn, &run)?;
            db.conn
                .execute("UPDATE run_counters SET told = 1 WHERE run_id = ?1", [run])?;
            Ok(())
        })
        .await
    }

    pub(crate) async fn extend_starts(&self, run: String, by: i64) -> Result<()> {
        self.call(move |db| {
            new_day(&db.conn, &run)?;
            bump(&db.conn, &run, "extra", by)?;
            db.conn
                .execute("UPDATE run_counters SET told = 0 WHERE run_id = ?1", [run])?;
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tasks_and_counters_round_trip_and_only_finished_rows_expire() -> Result<()> {
        let store = Store::open(":memory:".as_ref()).await?;
        assert_eq!(store.next_agent("a".into()).await?, 1);
        assert_eq!(store.next_agent("a".into()).await?, 2);
        assert_eq!(store.next_agent("b".into()).await?, 1);
        assert_eq!(store.next_tasks("a".into(), 3).await?, 1);
        assert_eq!(store.next_tasks("a".into(), 1).await?, 4);
        let old = |id: &str, state| Task {
            run: "a".into(),
            id: id.into(),
            created_by: "lead".into(),
            brief: "private".into(),
            after: vec!["t1".into()],
            position: id[1..].parse().unwrap(),
            state,
            updated_ms: 1,
            ..Default::default()
        };
        // One waits on a finished task, which is why that one stays.
        let mut waits = old("t4", State::Queued);
        waits.after = vec!["t3".into()];
        store
            .save_tasks(vec![
                old("t2", State::InProgress),
                old("t1", State::Done),
                old("t3", State::Done),
                waits,
            ])
            .await?;
        let rows = store.tasks(Some("a".into())).await?;
        assert_eq!(
            rows.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["t1", "t2", "t3", "t4"]
        );
        assert_eq!(rows[1].after, ["t1"]);
        assert!(rows[1].state == State::InProgress);
        store.prune(crate::now_ms(), Vec::new()).await?;
        let left = store.tasks(None).await?;
        assert_eq!(
            left.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["t2", "t3", "t4"]
        );
        assert_eq!(store.next_tasks("a".into(), 1).await?, 5);
        store.close().await
    }
}
