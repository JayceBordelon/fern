//! One row for each agent that worked on a task: its prompt, model and effort, and how it ended. The
//! guides count them. A row outlives its task, holds the area of each criterion that failed but never
//! its evidence, and stays on this machine.
use super::*;
use super::{
    projects::Folder,
    tasks::{State, Task},
};
use serde_json::json;

const KEPT_MS: i64 = 180 * 24 * 60 * 60 * 1000;
const KEPT: i64 = 2000;

/// Older versions ignore this table, so it needs no new schema version.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS task_attempts (
    id             INTEGER PRIMARY KEY,
    project_id     INTEGER REFERENCES projects (id) ON DELETE CASCADE,
    run_id         TEXT    NOT NULL,
    task_id        TEXT    NOT NULL,
    attempt        INTEGER NOT NULL, -- 1 for the first agent
    kind           TEXT    NOT NULL,
    role           TEXT,
    model          TEXT    NOT NULL,
    effort         TEXT,
    prompt         TEXT    NOT NULL, -- as its author wrote it
    prompt_version TEXT    NOT NULL, -- hash of the shipped prompts and tool texts
    base_commit    TEXT,
    result         TEXT CHECK (result IN ('accepted', 'returned', 'failed', 'cancelled', 'ungraded')),
    follow_ups     INTEGER NOT NULL DEFAULT 0, -- times it went back to the same agent
    failed_areas   TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(failed_areas)),
    tokens_in      INTEGER,
    tokens_out     INTEGER,
    estimated_usd  REAL,
    started_ms     INTEGER NOT NULL, -- claimed_ms of the task, which finds the row again
    finished_ms    INTEGER,
    UNIQUE (run_id, task_id, attempt)
);
CREATE INDEX IF NOT EXISTS task_attempts_project ON task_attempts (project_id, kind, started_ms);
CREATE INDEX IF NOT EXISTS task_attempts_age ON task_attempts (started_ms);
";

/// Adds the tables at the first open. The finished tasks of 1.1.0 become the first attempts, of which
/// only the latest prompt is known.
pub(super) fn prepare(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction()?;
    let new = !has_table(&tx, "task_attempts")?;
    tx.execute_batch(projects::SCHEMA)?;
    tx.execute_batch(SCHEMA)?;
    if new {
        let folders = tx
            .prepare(
                "SELECT DISTINCT json_extract(extra, '$.workspace_id') AS id FROM tasks
                 WHERE id IS NOT NULL AND state IN ('done','failed','cancelled')",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        for id in folders {
            // The ID is a hash, so the name is unknown until work starts there again.
            let now = crate::now_ms();
            let project = projects::create(&tx, "Folder from an earlier version", now)?;
            projects::link(&tx, &id, project, now)?;
        }
        tx.execute(
            "INSERT INTO task_attempts (project_id, run_id, task_id, attempt, kind, role, model,
                 effort, prompt, prompt_version, result, started_ms, finished_ms)
             SELECT f.project_id, t.run_id, t.task_id, max(t.attempt, 1), t.kind, t.role, t.model,
                 t.effort, t.brief, '1.1.0',
                 CASE t.state WHEN 'done' THEN 'ungraded' ELSE t.state END, t.claimed_ms, t.finished_ms
             FROM tasks t LEFT JOIN project_folders f
                 ON f.workspace_id = json_extract(t.extra, '$.workspace_id')
             WHERE t.state IN ('done','failed','cancelled') AND t.model IS NOT NULL
                 AND t.claimed_ms IS NOT NULL AND t.claimed_by IS NOT 'lead'",
            [],
        )?;
        projects::forget(&tx)?;
    }
    Ok(tx.commit()?)
}

pub(super) fn prune(tx: &Transaction<'_>, now: i64) -> Result<()> {
    tx.execute(
        "DELETE FROM task_attempts WHERE started_ms < ?1 OR id IN
         (SELECT id FROM task_attempts ORDER BY started_ms DESC LIMIT -1 OFFSET ?2)",
        [now - KEPT_MS, KEPT],
    )?;
    projects::forget(tx)
}

/// Erases what is recorded for the project of a folder, or for one run there.
pub(crate) fn erase(tx: &Transaction<'_>, workspace: &str, run: Option<&str>) -> Result<()> {
    tx.execute(
        "DELETE FROM task_attempts WHERE (?2 IS NULL OR run_id = ?2) AND project_id =
         (SELECT project_id FROM project_folders WHERE workspace_id = ?1)",
        params![workspace, run],
    )?;
    projects::forget(tx)
}

/// Brings the row of the latest attempt up to date with its task. A task whose attempt was never
/// recorded has none, and one that somebody took over themselves has a later `claimed_ms`.
fn follow(tx: &Transaction<'_>, task: &Task) -> Result<()> {
    if task.state == State::Queued {
        // It waits for a new agent, so the last one is over.
        tx.prepare_cached(
            "UPDATE task_attempts SET finished_ms = coalesce(finished_ms, ?4),
                 result = CASE WHEN result IS NULL THEN 'failed'
                     WHEN result IN ('accepted', 'ungraded') THEN 'returned' ELSE result END
             WHERE run_id = ?1 AND task_id = ?2 AND started_ms = ?3",
        )?
        .execute(params![task.run, task.id, task.claimed_ms, task.updated_ms])?;
        return Ok(());
    }
    // Without an agent the launch failed, and the row belongs to the attempt before.
    let Some(agent) = task.claimed_by.as_deref() else {
        return Ok(());
    };
    let result = match task.state {
        State::Done if task.extra.rubric.is_some() && task.accepted() => Some("accepted"),
        State::Done => Some("ungraded"),
        State::Failed => Some("failed"),
        State::Cancelled => Some("cancelled"),
        State::Queued | State::InProgress => None,
    };
    let rubric = task.extra.rubric.as_ref();
    let (follow_ups, areas) = rubric.map(|r| r.sent_back(agent)).unwrap_or_default();
    tx.prepare_cached(
        "UPDATE task_attempts SET finished_ms = ?4, follow_ups = ?6, failed_areas = ?7,
             result = CASE WHEN ?5 = 'cancelled' AND result = 'failed' THEN result ELSE ?5 END
         WHERE run_id = ?1 AND task_id = ?2 AND started_ms = ?3",
    )?
    .execute(params![
        task.run,
        task.id,
        task.claimed_ms,
        task.finished_ms,
        result,
        follow_ups,
        json!(areas).to_string()
    ])?;
    Ok(())
}

/// Adds the tokens of one request to the attempt of its agent. Its cost stays unknown once one request
/// has no price.
fn spend(tx: &Transaction<'_>, event: &Value) -> Result<()> {
    tx.prepare_cached(
        "UPDATE task_attempts SET
             estimated_usd = iif(tokens_in IS NULL, 0, estimated_usd) + ?5,
             tokens_in = coalesce(tokens_in, 0) + ?3, tokens_out = coalesce(tokens_out, 0) + ?4
         WHERE (run_id, task_id, started_ms) IN (SELECT run_id, task_id, claimed_ms FROM tasks
             WHERE run_id = ?1 AND ?2 = coalesce(claimed_by, json_extract(extra, '$.previous')))",
    )?
    .execute(params![
        event["run_id"].as_str(),
        event["agent_id"].as_str(),
        event["tok_in"].as_i64().unwrap_or_default(),
        event["tok_out"].as_i64().unwrap_or_default(),
        event["estimated_usd"].as_f64()
    ])?;
    Ok(())
}

/// Records what stored messages and tasks say about attempts.
pub(super) fn update(conn: &mut Connection, usage: &[Value], tasks: &[Task]) -> Result<()> {
    let tx = conn.transaction()?;
    for event in usage {
        spend(&tx, event)?;
    }
    for task in tasks {
        follow(&tx, task)?;
    }
    Ok(tx.commit()?)
}

/// What the attempts of one kind of work came to. Only graded ones count.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Tally {
    pub kind: String,
    /// The catalog ID.
    pub model: String,
    pub graded: usize,
    /// Accepted without a criterion that failed.
    pub at_once: usize,
    pub follow_ups: i64,
    pub median_usd: Option<f64>,
    /// The areas that failed, the most frequent first.
    pub areas: Vec<String>,
}

/// The attempts of a project, by kind and, with `models`, also by model.
fn tally(conn: &Connection, project: i64, models: bool) -> Result<Vec<Tally>> {
    let mut stmt = conn.prepare(
        "SELECT kind, iif(?2, model, '') AS model, follow_ups, failed_areas, estimated_usd
         FROM task_attempts WHERE project_id = ?1 AND (result = 'accepted' OR failed_areas != '[]')
         ORDER BY 1, 2, estimated_usd",
    )?;
    let mut rows = stmt.query(params![project, models])?;
    let mut out: Vec<Tally> = Vec::new();
    let mut costs: Vec<Vec<f64>> = Vec::new();
    while let Some(row) = rows.next()? {
        let (kind, model): (String, String) = (row.get(0)?, row.get(1)?);
        if out
            .last()
            .is_none_or(|t| (&t.kind, &t.model) != (&kind, &model))
        {
            out.push(Tally {
                kind,
                model,
                ..Default::default()
            });
            costs.push(Vec::new());
        }
        let (tally, costs) = (out.last_mut().unwrap(), costs.last_mut().unwrap());
        let areas: Vec<String> = serde_json::from_str(&row.get::<_, String>(3)?)?;
        tally.graded += 1;
        tally.at_once += usize::from(areas.is_empty());
        tally.follow_ups += row.get::<_, i64>(2)?;
        tally.areas.extend(areas);
        costs.extend(row.get::<_, Option<f64>>(4)?);
    }
    for (tally, costs) in out.iter_mut().zip(costs) {
        let middle = costs.len() / 2;
        tally.median_usd = match costs.len() {
            0 => None,
            n if n % 2 == 0 => Some((costs[middle - 1] + costs[middle]) / 2.0),
            _ => Some(costs[middle]),
        };
        let all = std::mem::take(&mut tally.areas);
        let times = |area: &String| all.iter().filter(|a| *a == area).count();
        let mut areas = all.clone();
        areas.sort_by(|a, b| times(b).cmp(&times(a)).then_with(|| a.cmp(b)));
        areas.dedup();
        tally.areas = areas;
    }
    Ok(out)
}

impl Store {
    /// Records that an agent has started on a task.
    pub(crate) async fn start_attempt(
        &self,
        task: Task,
        role: String,
        base: Option<String>,
        folder: Folder,
    ) -> Result<()> {
        self.call(move |db| {
            let route = task.extra.route.as_ref();
            let tx = db.conn.transaction()?;
            let project = projects::resolve(&tx, &folder, crate::now_ms())?;
            tx.execute(
                "INSERT INTO task_attempts (project_id, run_id, task_id, attempt, kind, role, model,
                     effort, prompt, prompt_version, base_commit, started_ms)
                 SELECT ?1, ?2, ?3, coalesce(max(attempt), 0) + 1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
                 FROM task_attempts WHERE run_id = ?2 AND task_id = ?3",
                params![
                    project,
                    task.run,
                    task.id,
                    task.kind,
                    role,
                    task.ran_model(),
                    route.and_then(|r| r["effort"].as_str()),
                    task.brief,
                    env!("FERN_PROMPT_VERSION"),
                    base,
                    task.claimed_ms
                ],
            )?;
            Ok(tx.commit()?)
        })
        .await
    }

    /// The graded attempts of the project of a folder. Nothing for a folder that has none.
    pub(crate) async fn tally(&self, folder: Folder, models: bool) -> Result<Vec<Tally>> {
        self.call(move |db| match projects::find(&db.conn, &folder)? {
            Some(project) => tally(&db.conn, project, models),
            None => Ok(Vec::new()),
        })
        .await
    }

    /// Forgets every attempt and the projects they belong to.
    pub(crate) async fn forget_attempts(&self) -> Result<()> {
        self.call(|db| {
            db.conn
                .execute_batch("DELETE FROM task_attempts; DELETE FROM projects")?;
            db.compact()
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::types::FromSql;

    const DAY: i64 = 24 * 60 * 60 * 1000;

    fn folder(ids: [&str; 2], remote: Option<&str>) -> Folder {
        Folder::fixed(ids, remote)
    }

    fn task(run: &str, id: &str, started: i64) -> Task {
        Task {
            run: run.into(),
            id: id.into(),
            created_by: "lead".into(),
            brief: "Fix the parser.".into(),
            kind: "implement".into(),
            state: State::InProgress,
            claimed_by: Some("w1".into()),
            claimed_ms: Some(started),
            attempt: 1,
            ..Default::default()
        }
    }

    async fn start(store: &Store, task: &Task, folder: Folder) -> Result<()> {
        let mut task = task.clone();
        task.extra.route =
            Some(json!({"harness":"claude","model":"claude-sonnet-5-6","effort":"medium"}));
        store
            .start_attempt(task, "implementer".into(), None, folder)
            .await
    }

    /// The first column of every row, read by another connection.
    fn column<T: FromSql>(path: &Path, sql: &str) -> Vec<T> {
        let conn = Connection::open(path).unwrap();
        let mut rows = conn.prepare(sql).unwrap();
        let rows = rows.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<rusqlite::Result<_>>().unwrap()
    }

    #[tokio::test]
    async fn finished_tasks_of_1_1_0_become_attempts_once_and_nothing_else_changes() -> Result<()> {
        const TABLES: &str =
            "SELECT count(*) FROM tasks UNION ALL SELECT count(*) FROM memory_notes
            UNION ALL SELECT count(*) FROM runs";
        const ROWS: &str =
            "SELECT json_array(task_id, attempt, result, prompt_version, prompt, model,
                started_ms, p.name) FROM task_attempts LEFT JOIN projects p ON p.id = project_id
            ORDER BY task_id";
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        let store = Store::open(&path).await?;
        let mut tasks = Vec::new();
        for (id, state, started, by) in [
            ("t1", State::Done, Some(1), Some("w1")),
            ("t2", State::Failed, Some(2), None),
            ("t3", State::Cancelled, Some(3), Some("w3")),
            // No agent has finished one of these.
            ("t4", State::InProgress, Some(4), Some("w4")),
            ("t5", State::Cancelled, None, None),
            ("t6", State::Done, Some(6), Some("lead")),
        ] {
            let mut task = task("r", id, 0);
            (task.state, task.claimed_ms, task.claimed_by) = (state, started, by.map(Into::into));
            task.model = Some("claude-sonnet-5-6".into());
            task.extra.workspace_id = Some("ws-old".into());
            tasks.push(task);
        }
        let run = json!({"run":{"run_id":"r","harness":"claude","started_ms":1}});
        store.write_with(vec![run], tasks).await?;
        store.close().await?;
        // 1.1.0 has every other table.
        let db = Connection::open(&path)?;
        db.execute_batch(
            "DROP TABLE task_attempts; DROP TABLE project_folders; DROP TABLE projects;
             INSERT INTO memory_notes (profile_id, workspace_id, stage, text, always, enabled, learned, at_ms)
                 VALUES ('local', 'ws-old', 'any', 'Use pnpm.', 0, 1, 0, 1);",
        )?;
        let before: Vec<i64> = column(&path, TABLES);
        let row = |id: &str, result: &str, at: i64| {
            let project = "Folder from an earlier version";
            json!([
                id,
                1,
                result,
                "1.1.0",
                "Fix the parser.",
                "claude-sonnet-5-6",
                at,
                project
            ])
            .to_string()
        };
        let rows = [
            row("t1", "ungraded", 1),
            row("t2", "failed", 2),
            row("t3", "cancelled", 3),
        ];
        for _ in 0..2 {
            Store::open(&path).await?.close().await?;
            assert_eq!(column::<String>(&path, ROWS), rows);
            assert_eq!(column::<i64>(&path, TABLES), before);
        }

        // The project gets its name when work starts there again, also from another worktree.
        let store = Store::open(&path).await?;
        let seen = folder(["ws-main", "ws-old"], None);
        start(&store, &task("r", "t7", 7), seen).await?;
        let names: Vec<String> = column(&path, "SELECT name FROM projects");
        assert_eq!(names, ["shop"]);
        store.close().await
    }

    #[tokio::test]
    async fn a_project_keeps_to_its_folders_until_it_is_deleted_or_expires() -> Result<()> {
        const LEFT: &str = "SELECT task_id FROM task_attempts ORDER BY task_id";
        const PROJECTS: &str = "SELECT name || ' ' || coalesce(git_remote, '-') FROM projects";
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        let store = Store::open(&path).await?;
        let now = crate::now_ms();
        let remote = Some("github.com/acme/shop");
        let [main, tree, clone, other] =
            ["a", "b", "c", "d"].map(|c| format!("ws-{}", c.repeat(64)));
        for (id, run, ids, started) in [
            ("t1", "a", [&main, &main], now),
            ("t2", "b", [&main, &tree], now - 1),
            // A clone claims the same remote.
            ("t3", "a", [&clone, &clone], now - 2),
            ("t4", "a", [&clone, &clone], now - 181 * DAY),
        ] {
            start(
                &store,
                &task(run, id, started),
                folder(ids.map(|id| id.as_str()), remote),
            )
            .await?;
        }
        assert_eq!(
            column::<String>(&path, PROJECTS),
            ["shop github.com/acme/shop", "shop -"]
        );
        store.prune(now, Vec::new()).await?;
        assert_eq!(column::<String>(&path, LEFT), ["t1", "t2", "t3"]);
        for (workspace, run, left) in [
            (&tree, Some("a"), vec!["t2", "t3"]),
            (&tree, None, vec!["t3"]),
            (&other, None, vec!["t3"]),
        ] {
            let mut request =
                json!({"op":"delete","profile_id":"local","workspace_id":workspace.as_str()});
            if let Some(run) = run {
                request["run_id"] = run.into();
            }
            store.ledger(request).await?;
            assert_eq!(column::<String>(&path, LEFT), left, "{workspace} {run:?}");
        }
        assert_eq!(column::<String>(&path, PROJECTS), ["shop -"]);

        store
            .call(move |db| {
                Ok(db.conn.execute(
                    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)
                     INSERT INTO task_attempts (run_id, task_id, attempt, kind, model, prompt,
                         prompt_version, started_ms) SELECT 'many', i, 1, 'quick', 'm', '', '', ?1 - i FROM n",
                    [now],
                )?)
            })
            .await?;
        store.prune(now, Vec::new()).await?;
        let newest = "SELECT count(*) || ' ' || max(CAST(task_id AS INTEGER)) FROM task_attempts";
        assert_eq!(column::<String>(&path, newest), ["2000 1999"]);
        store.close().await
    }

    #[tokio::test]
    async fn costs_add_up_and_trouble_with_an_attempt_never_reaches_its_task() -> Result<()> {
        const SPENT: &str =
            "SELECT json_array(tokens_in, tokens_out, estimated_usd) FROM task_attempts";
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        let store = Store::open(&path).await?;
        let mut task = task("r", "t1", 5);
        store.write_with(Vec::new(), vec![task.clone()]).await?;
        start(&store, &task, folder(["ws", "ws"], None)).await?;
        let agent = |model: &str| json!({"agent":{"run_id":"r","agent_id":"w1","model":model}});
        let usage = |key: &str, who: &str| {
            json!({"event":{"run_id":"r","agent_id":who,"harness":"claude","kind":"usage","ts_ms":1,
            "recv_ms":1,"dkey":key,"tok_in":1_000_000,"tok_out":0}})
        };
        let price = crate::router::estimated_usd("claude-sonnet-5-6", 1_000_000, 0).unwrap();
        let known = agent("claude-sonnet-5-6");
        for (messages, spent) in [
            (
                vec![known, usage("a", "w1"), usage("a", "w1"), usage("b", "w2")],
                json!([1_000_000, 0, price]),
            ),
            (vec![usage("c", "w1")], json!([2_000_000, 0, price * 2.0])),
            (
                vec![agent("nobody-knows"), usage("d", "w1")],
                json!([3_000_000, 0, null]),
            ),
            (vec![usage("e", "w1")], json!([4_000_000, 0, null])),
        ] {
            store.write(messages).await?;
            // The attempt follows after the reply, and before the next request.
            store.db_size().await?;
            let found: Vec<String> = column(&path, SPENT);
            assert_eq!(serde_json::from_str::<Value>(&found[0])?, spent);
        }

        store
            .call(|db| Ok(db.conn.execute_batch("DROP TABLE task_attempts")?))
            .await?;
        task.state = State::Done;
        store.write_with(Vec::new(), vec![task]).await?;
        assert!(store.tasks(None).await?[0].state == State::Done);
        store.close().await
    }

    #[test]
    fn a_tally_counts_graded_work_by_model_and_kind() -> Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(projects::SCHEMA)?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(
            r#"INSERT INTO projects (id, name, created_ms) VALUES (1, 'shop', 1), (2, 'other', 1);
            WITH a(project, kind, model, result, back, areas, usd) AS (VALUES
                (1, 'implement', 'm1', 'accepted', 0, '[]', 0.4),
                (1, 'implement', 'm1', 'accepted', 2, '["tests"]', 0.1),
                (1, 'implement', 'm1', 'returned', 1, '["project","tests"]', 0.2),
                (1, 'implement', 'm1', 'accepted', 0, '[]', 0.9),
                (1, 'implement', 'm2', 'accepted', 0, '[]', NULL),
                (1, 'review', 'm2', 'accepted', 0, '[]', 0.3),
                (1, 'implement', 'm1', 'ungraded', 0, '[]', 7),
                (1, 'implement', 'm1', 'failed', 0, '[]', 7),
                (1, 'implement', 'm1', NULL, 0, '[]', 7),
                (2, 'implement', 'm1', 'accepted', 0, '[]', 7))
            INSERT INTO task_attempts (project_id, run_id, task_id, attempt, kind, model, prompt,
                prompt_version, result, follow_ups, failed_areas, estimated_usd, started_ms)
            SELECT project, 'r', row_number() OVER (), 1, kind, model, '', '', result, back, areas, usd, 1 FROM a"#,
        )?;
        let expected =
            |kind: &str, model: &str, graded, at_once, follow_ups, median, areas: &[&str]| Tally {
                kind: kind.into(),
                model: model.into(),
                graded,
                at_once,
                follow_ups,
                median_usd: median,
                areas: areas.iter().map(|a| (*a).into()).collect(),
            };
        let failed = ["tests", "project"];
        assert_eq!(
            tally(&conn, 1, true)?,
            [
                expected("implement", "m1", 4, 2, 3, Some((0.2 + 0.4) / 2.0), &failed),
                expected("implement", "m2", 1, 1, 0, None, &[]),
                expected("review", "m2", 1, 1, 0, Some(0.3), &[]),
            ]
        );
        assert_eq!(
            tally(&conn, 1, false)?,
            [
                expected(
                    "implement",
                    "",
                    5,
                    2 + 1,
                    3,
                    Some((0.2 + 0.4) / 2.0),
                    &failed
                ),
                expected("review", "", 1, 1, 0, Some(0.3), &[]),
            ]
        );
        Ok(())
    }
}
