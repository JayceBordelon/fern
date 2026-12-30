//! The one session of Fern Desktop: its route, its conversation and the messages that wait. The text
//! stays in this database. It is read only for the private socket, never for HTTP, a report or sync.
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Older versions ignore these tables, so they are added at every open without a new schema version.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sessions (
    run TEXT PRIMARY KEY, created_ms INTEGER NOT NULL, closed_ms INTEGER, state TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_open ON sessions ((1)) WHERE closed_ms IS NULL;
CREATE TABLE IF NOT EXISTS session_log (
    run TEXT NOT NULL REFERENCES sessions (run) ON DELETE CASCADE, seq INTEGER NOT NULL,
    type TEXT NOT NULL, id TEXT, at_ms INTEGER NOT NULL, row TEXT NOT NULL,
    PRIMARY KEY (run, seq)) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS session_messages ON session_log (run, id) WHERE id IS NOT NULL;
CREATE INDEX IF NOT EXISTS session_turns ON session_log (run, seq) WHERE type = 'turn';
CREATE INDEX IF NOT EXISTS session_commands ON session_log (run, seq) WHERE type = 'command';
CREATE TABLE IF NOT EXISTS session_waiting (
    run TEXT NOT NULL REFERENCES sessions (run) ON DELETE CASCADE, id TEXT NOT NULL,
    position INTEGER NOT NULL, message TEXT NOT NULL, PRIMARY KEY (run, id));
";
/// A page has at least this many rows, up to the start of the turn they reach into.
const PAGE: i64 = 200;

pub(super) fn prepare(conn: &Connection) -> Result<()> {
    Ok(conn.execute_batch(SCHEMA)?)
}

/// Everything about the session that is not a row of its conversation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Session {
    #[serde(skip)]
    pub run: String,
    /// None until the user chose a folder.
    pub workspace: Option<PathBuf>,
    pub driver: String,
    pub model: String,
    pub effort: String,
    /// The client's own ID of the conversation, known once it has answered.
    pub thread: Option<uuid::Uuid>,
    pub draft: String,
    /// Works without the tools for agents.
    pub solo: bool,
    /// The workspace before the first message, for the diff viewer: a commit and the untracked files.
    pub base: Option<String>,
    pub untracked: crate::session::base::Untracked,
    /// The client's process: its ID and its start time. A daemon that was killed leaves it behind.
    pub process: Option<[i64; 2]>,
}

/// Why a message stays in the list until the user continues it.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Pause {
    Stopped,
    Failed,
    /// The turn ended without a result, for example because the daemon did.
    Ended,
    SignedOut,
}

impl Pause {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Failed => "failed",
            Self::Ended => "ended",
            Self::SignedOut => "signed_out",
        }
    }
}

/// A message that has not reached the client.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Waiting {
    pub id: String,
    pub position: i64,
    pub at_ms: i64,
    pub text: String,
    /// What the client reads, if that is more than what the page shows.
    pub wire: Option<String>,
    pub images: Vec<String>,
    /// The message was handed over, and nothing has confirmed it.
    pub sent: bool,
    pub paused: Option<Pause>,
    /// The window offered notes for this message, so only those that the user checked go along.
    #[serde(default)]
    pub offered: bool,
    /// The row of the command, if this is not a message of the user but the result of one.
    #[serde(default)]
    pub command: Option<i64>,
    /// The questions this message replies to, chosen each time it is handed over.
    #[serde(skip)]
    pub replies: Vec<i64>,
    /// The commands whose results travel with this message, chosen at the same time.
    #[serde(skip)]
    pub results: Vec<i64>,
}

/// What one step changes. All of it is stored, or nothing.
#[derive(Default)]
pub(crate) struct Change {
    pub session: Option<Session>,
    pub rows: Vec<(i64, Value)>,
    pub waits: Vec<Waiting>,
    pub left: Vec<String>,
}

/// The open session as the daemon finds it.
#[derive(Debug, PartialEq)]
pub(crate) struct Opened {
    pub session: Session,
    /// The number of its last row.
    pub seq: i64,
    /// It has a turn or a command, so its workspace and its client are fixed.
    pub begun: bool,
    /// Its last turn has no end, because the daemon was killed.
    pub cut: Option<Cut>,
    pub waiting: Vec<Waiting>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Cut {
    /// How long the turn ran, as far as the rows tell.
    pub ms: i64,
    /// The client had begun to answer.
    pub accepted: bool,
}

/// Which agents' messages a chat from before the update had read.
#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct Read {
    /// Everything up to here, except the gaps.
    seq: Option<i64>,
    gaps: Vec<i64>,
    answered: Vec<i64>,
}

impl Store {
    /// Returns the open session. Without one, `new` becomes it.
    pub(crate) async fn session(&self, new: Session) -> Result<Opened> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            let open = tx
                .query_row(
                    "SELECT run, state FROM sessions WHERE closed_ms IS NULL",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()?;
            let session = match open {
                Some((run, state)) => Session {
                    run,
                    ..serde_json::from_str(&state)?
                },
                None => {
                    insert(&tx, &new)?;
                    new
                }
            };
            let (seq, begun) = tx.query_row(
                "SELECT ifnull(max(seq), 0), ifnull(max(type IN ('turn', 'command')), 0)
                 FROM session_log WHERE run = ?1",
                [&session.run],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let cut = tx
                .query_row(
                    "SELECT type, max(at_ms, (SELECT max(at_ms) FROM session_log WHERE run = ?1)) - at_ms, seq
                     FROM session_log WHERE run = ?1 AND type IN ('turn', 'done')
                     ORDER BY seq DESC LIMIT 1",
                    [&session.run],
                    |row| {
                        let accepted = row.get::<_, i64>(2)? < seq;
                        let ms = row.get(1)?;
                        Ok((row.get::<_, String>(0)? == "turn").then_some(Cut { ms, accepted }))
                    },
                )
                .optional()?
                .flatten();
            let waiting = tx
                .prepare("SELECT message FROM session_waiting WHERE run = ?1 ORDER BY position")?
                .query_map([&session.run], |row| row.get::<_, String>(0))?
                .map(|message| Ok(serde_json::from_str(&message?)?))
                .collect::<Result<_>>()?;
            tx.commit()?;
            Ok(Opened {
                session,
                seq,
                begun,
                cut,
                waiting,
            })
        })
        .await
    }

    pub(crate) async fn session_write(&self, run: &str, change: Change) -> Result<()> {
        let run = run.to_owned();
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            if let Some(session) = &change.session {
                tx.execute(
                    "UPDATE sessions SET state = ?2 WHERE run = ?1",
                    params![run, serde_json::to_string(session)?],
                )?;
            }
            for (seq, row) in &change.rows {
                log(&tx, &run, *seq, row)?;
            }
            for message in &change.waits {
                tx.execute(
                    "INSERT OR REPLACE INTO session_waiting (run, id, position, message)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![
                        run,
                        message.id,
                        message.position,
                        serde_json::to_string(message)?
                    ],
                )?;
            }
            for id in &change.left {
                tx.execute(
                    "DELETE FROM session_waiting WHERE run = ?1 AND id = ?2",
                    params![run, id],
                )?;
            }
            Ok(tx.commit()?)
        })
        .await
    }

    /// Returns the newest rows below `before`, oldest first and only whole turns, and whether
    /// older ones exist.
    pub(crate) async fn session_page(&self, run: &str, before: i64) -> Result<(Vec<Value>, bool)> {
        let run = run.to_owned();
        self.call(move |db| {
            let from: i64 = db.conn.query_row(
                "SELECT ifnull(max(seq), 0) FROM session_log WHERE run = ?1 AND type = 'turn' AND seq <= (
                   SELECT min(seq) FROM (SELECT seq FROM session_log
                     WHERE run = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3))",
                params![run, before, PAGE],
                |row| row.get(0),
            )?;
            let more = db.conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM session_log WHERE run = ?1 AND seq < ?2)",
                params![run, from],
                |row| row.get(0),
            )?;
            let rows = db
                .conn
                .prepare_cached(
                    "SELECT seq, row FROM session_log
                     WHERE run = ?1 AND seq >= ?2 AND seq < ?3 ORDER BY seq",
                )?
                .query_map(params![run, from, before], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                })?
                .map(|row| {
                    let (seq, row) = row?;
                    let mut row: Value = serde_json::from_str(&row)?;
                    row["seq"] = seq.into();
                    Ok(row)
                })
                .collect::<Result<_>>()?;
            Ok((rows, more))
        })
        .await
    }

    /// Whether the conversation already holds the message with this ID.
    pub(crate) async fn session_has(&self, run: &str, id: &str) -> Result<bool> {
        let (run, id) = (run.to_owned(), id.to_owned());
        self.call(move |db| {
            Ok(db.conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM session_log WHERE run = ?1 AND id = ?2)",
                params![run, id],
                |row| row.get(0),
            )?)
        })
        .await
    }

    /// The commands of the session whose result the Orchestrator does not have, oldest first.
    pub(crate) async fn session_commands(&self, run: &str) -> Result<Vec<(i64, Value)>> {
        let run = run.to_owned();
        self.call(move |db| {
            db.conn
                .prepare_cached(
                    "SELECT seq, row FROM session_log
                     WHERE run = ?1 AND type = 'command' AND row ->> '$.untold' ORDER BY seq",
                )?
                .query_map([&run], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                })?
                .map(|row| {
                    let (seq, row) = row?;
                    Ok((seq, serde_json::from_str(&row)?))
                })
                .collect()
        })
        .await
    }

    /// The Orchestrator has the results of these commands, or the user does not want it to.
    pub(crate) async fn session_told(&self, run: &str, commands: Vec<i64>) -> Result<()> {
        let run = run.to_owned();
        self.call(move |db| {
            db.conn.execute(
                "UPDATE session_log SET row = json_remove(row, '$.untold')
                 WHERE run = ?1 AND type = 'command' AND seq IN (SELECT value FROM json_each(?2))",
                params![run, json!(commands).to_string()],
            )?;
            Ok(())
        })
        .await
    }

    /// The sessions in which the user wrote something, the one with the newest row first. The first
    /// message or command is the title.
    pub(crate) async fn session_chats(&self) -> Result<Vec<Value>> {
        self.call(|db| {
            let mut chats = db.conn.prepare_cached(
                "SELECT run, json_extract(state, '$.workspace'), closed_ms, title,
                   (SELECT max(at_ms) FROM session_log WHERE session_log.run = sessions.run) AS at
                 FROM (SELECT *, (SELECT substr(CASE type
                       WHEN 'command' THEN '!' || json_extract(row, '$.command')
                       ELSE ifnull(nullif(json_extract(row, '$.text'), ''), 'Image') END, 1, 200)
                     FROM session_log WHERE session_log.run = sessions.run
                       AND (type = 'command' OR (type = 'turn' AND json_extract(row, '$.from') = 'user'))
                     ORDER BY seq LIMIT 1) AS title
                   FROM sessions WHERE json_valid(state)) AS sessions
                 WHERE title IS NOT NULL ORDER BY at DESC",
            )?;
            let chats = chats.query_map([], |row| {
                Ok(json!({
                    "run": row.get::<_, String>(0)?,
                    "workspace": row.get::<_, Option<String>>(1)?,
                    "closed_ms": row.get::<_, Option<i64>>(2)?,
                    "title": row.get::<_, String>(3)?,
                    "at_ms": row.get::<_, i64>(4)?,
                }))
            })?;
            Ok(chats.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Every run whose conversation is still stored.
    pub(crate) async fn session_runs(&self) -> Result<Vec<String>> {
        self.call(|db| {
            let mut runs = db.conn.prepare("SELECT run FROM sessions")?;
            let runs = runs.query_map([], |row| row.get(0))?;
            Ok(runs.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Lets a chat from before the update take the place of an open session without rows. Its
    /// first row says so. Returns false if the open session has rows, or if the chat was here before.
    pub(crate) async fn session_adopt(
        &self,
        chat: Session,
        note: Value,
        read: Read,
    ) -> Result<bool> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            let taken: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM sessions WHERE run = ?1)
                 OR EXISTS (SELECT 1 FROM session_log JOIN sessions USING (run) WHERE closed_ms IS NULL)",
                [&chat.run],
                |row| row.get(0),
            )?;
            if taken {
                return Ok(false);
            }
            tx.execute("DELETE FROM sessions WHERE closed_ms IS NULL", [])?;
            insert(&tx, &chat)?;
            log(&tx, &chat.run, 1, &note)?;
            tx.execute(
                "UPDATE events SET delivered_ms = ?5 WHERE run_id = ?1 AND delivered_ms IS NULL
                 AND message IS NOT NULL AND json_extract(message, '$.to') = 'lead'
                 AND (seq <= ?2 AND seq NOT IN (SELECT value FROM json_each(?3))
                   OR seq IN (SELECT value FROM json_each(?4)))",
                params![
                    chat.run,
                    read.seq,
                    json!(read.gaps).to_string(),
                    json!(read.answered).to_string(),
                    crate::now_ms()
                ],
            )?;
            tx.commit()?;
            Ok(true)
        })
        .await
    }

    /// Closes the open session and starts `new` in the same step.
    pub(crate) async fn session_restart(&self, new: Session) -> Result<()> {
        self.call(move |db| {
            let tx = db.conn.transaction()?;
            tx.execute(
                "UPDATE sessions SET closed_ms = ?1 WHERE closed_ms IS NULL",
                [crate::now_ms()],
            )?;
            insert(&tx, &new)?;
            Ok(tx.commit()?)
        })
        .await
    }
}

fn insert(tx: &Transaction<'_>, session: &Session) -> Result<()> {
    tx.execute(
        "INSERT INTO sessions (run, created_ms, state) VALUES (?1, ?2, ?3)",
        params![
            session.run,
            crate::now_ms(),
            serde_json::to_string(session)?
        ],
    )?;
    Ok(())
}

/// Removes closed sessions, and what the tools of the open one were called with.
pub(super) fn prune(tx: &Transaction<'_>, cutoff: i64) -> Result<()> {
    tx.execute("DELETE FROM sessions WHERE closed_ms < ?1", [cutoff])?;
    tx.execute(
        "DELETE FROM session_log WHERE type = 'item' AND at_ms < ?1
         AND json_extract(row, '$.item.role') = 'activity'",
        [cutoff],
    )?;
    Ok(())
}

fn log(tx: &Transaction<'_>, run: &str, seq: i64, row: &Value) -> Result<()> {
    tx.execute(
        "INSERT INTO session_log (run, seq, type, id, at_ms, row)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (run, seq) DO UPDATE SET row = excluded.row",
        params![
            run,
            seq,
            row["type"].as_str(),
            row["id"].as_str(),
            crate::now_ms(),
            row.to_string()
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(run: &str) -> Session {
        Session {
            run: run.into(),
            workspace: None,
            driver: "claude".into(),
            model: "claude-opus-5-6".into(),
            effort: "high".into(),
            thread: None,
            draft: String::new(),
            solo: false,
            base: None,
            untracked: Default::default(),
            process: None,
        }
    }
    fn new(session: Session) -> Opened {
        Opened {
            session,
            seq: 0,
            begun: false,
            cut: None,
            waiting: vec![],
        }
    }
    fn waiting(id: &str, position: i64) -> Waiting {
        Waiting {
            id: id.into(),
            position,
            at_ms: 1,
            text: format!("text of {id}"),
            wire: None,
            images: vec!["data:image/png;base64,AA==".into()],
            sent: false,
            paused: (position == 0).then_some(Pause::Stopped),
            offered: false,
            command: None,
            replies: Vec::new(),
            results: Vec::new(),
        }
    }
    fn seqs(rows: &[Value]) -> Vec<i64> {
        rows.iter().map(|r| r["seq"].as_i64().unwrap()).collect()
    }

    #[tokio::test]
    async fn a_session_outlives_its_store_and_a_restart_leaves_it_closed_and_whole() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("fern.db");
        let store = Store::open(&path).await?;
        assert_eq!(store.session(session("a")).await?, new(session("a")));
        let changed = Session {
            workspace: Some("/orchid".into()),
            thread: Some(uuid::Uuid::from_u128(7)),
            draft: "half a sent".into(),
            ..session("a")
        };
        let row = |text: &str| json!({"type":"item","item":{"id":"i","text":text}});
        let turn = json!({"type":"turn","id":"m1","text":"Go"});
        let change = Change {
            session: Some(changed.clone()),
            rows: vec![(1, turn.clone()), (2, row("begun"))],
            waits: vec![waiting("m2", 1), waiting("m3", 2), waiting("m4", 0)],
            left: vec![],
        };
        store.session_write("a", change).await?;
        let change = Change {
            rows: vec![(2, row("finished"))],
            left: vec!["m3".into()],
            ..Default::default()
        };
        store.session_write("a", change).await?;
        // A change with a message that is already in the conversation leaves nothing behind.
        let twice = Change {
            rows: vec![(3, turn)],
            left: vec!["m2".into()],
            ..Default::default()
        };
        assert!(store.session_write("a", twice).await.is_err());
        store.close().await?;

        let store = Store::open(&path).await?;
        let open = Opened {
            session: changed,
            seq: 2,
            begun: true,
            cut: None,
            waiting: vec![waiting("m4", 0), waiting("m2", 1)],
        };
        let mut found = store.session(session("b")).await?;
        let cut = found.cut.take().expect("a turn without an end");
        assert!(cut.accepted && (0..5_000).contains(&cut.ms), "{cut:?}");
        assert_eq!(found, open);
        assert!(store.session_has("a", "m1").await?);
        assert!(!store.session_has("a", "m2").await?);
        let kept = store.session_page("a", i64::MAX).await?;
        assert_eq!(kept.0[1]["item"]["text"], "finished");

        store.session_restart(session("b")).await?;
        assert_eq!(store.session(session("c")).await?, new(session("b")));
        assert_eq!(store.session_page("a", i64::MAX).await?, kept);
        assert_eq!(store.session_page("b", i64::MAX).await?, (vec![], false));

        // After 30 days only the open session is left, without what its tools were called with.
        let of = |role: &str| json!({"type":"item","item":{"role":role}});
        let change = Change {
            rows: (1..)
                .zip([row("Go"), of("activity"), of("assistant")])
                .collect(),
            ..Default::default()
        };
        store.session_write("b", change).await?;
        for (days, old, open) in [(29, 2, &[1, 2, 3][..]), (31, 0, &[1, 3])] {
            let now = crate::now_ms() + days * 24 * 3_600_000;
            store.prune(now, vec![]).await?;
            let (rows, _) = store.session_page("a", i64::MAX).await?;
            assert_eq!(rows.len(), old, "{days} days");
            let (rows, _) = store.session_page("b", i64::MAX).await?;
            assert_eq!(seqs(&rows), open, "{days} days");
        }
        store.close().await
    }

    #[tokio::test]
    async fn an_adopted_chat_knows_which_messages_it_had_read() -> Result<()> {
        let store = Store::open(":memory:".as_ref()).await?;
        store.session(session("empty")).await?;
        let mail =
            |run: &str, to: &str| crate::daemon::messages::message(run, "w1", to, "done", "x");
        let mut rows: Vec<_> = (0..5).map(|_| mail("old", "lead")).collect();
        rows.extend([mail("old", "w2"), mail("other", "lead")]);
        let rows = store.write(rows).await?;
        let seqs: Vec<_> = rows
            .iter()
            .map(|r| r["msg"]["seq"].as_i64().unwrap())
            .collect();
        let read = json!({"seq":seqs[2],"gaps":[seqs[1]],"answered":[seqs[3]]});
        let adopt = |run: &str| {
            let read = serde_json::from_value(read.clone()).unwrap();
            store.session_adopt(session(run), json!({"type":"note"}), read)
        };
        assert!(adopt("old").await?);
        for (run, left) in [
            ("old", &[seqs[1], seqs[4]][..]),
            ("other", &seqs[seqs.len() - 1..]),
        ] {
            let (unread, _) = store.pending_messages(run.into(), 0).await?;
            assert_eq!(super::tests::seqs(&unread), *left, "{run}");
        }
        let open = store.session(session("empty")).await?;
        assert_eq!(
            (&*open.session.run, open.seq, open.begun),
            ("old", 1, false)
        );
        assert!(!adopt("older").await?);
        // Not even an empty session takes back a chat that a restart has closed.
        store.session_restart(session("new")).await?;
        assert!(!adopt("old").await?);
        store.close().await
    }

    #[tokio::test]
    async fn pages_hold_whole_turns_and_miss_no_row() -> Result<()> {
        let store = Store::open(":memory:".as_ref()).await?;
        store.session(session("a")).await?;
        // A note, a turn of 150 rows, one that no page can split and a short one.
        let mut rows = vec![json!({"type":"note"})];
        for size in [150, 300, 3] {
            rows.push(json!({"type":"turn"}));
            rows.extend((1..size).map(|_| json!({"type":"item"})));
        }
        let rows = (1..).zip(rows).collect();
        let change = Change {
            rows,
            ..Default::default()
        };
        store.session_write("a", change).await?;
        let mut before = i64::MAX;
        for (first, last, more) in [(152, 454, true), (1, 151, false)] {
            let (rows, older) = store.session_page("a", before).await?;
            assert_eq!(seqs(&rows), (first..=last).collect::<Vec<_>>());
            assert_eq!(older, more);
            before = first;
        }
        store.close().await
    }
}
