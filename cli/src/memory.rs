//! Notes the user saved on this computer, and suggestions drawn from their own corrections.
//!
//! A note reaches a provider only when `recall` offers it and the user picks it for that message. Learning
//! is off until the user turns it on, and a suggestion stays out of `recall` until they confirm it.
//! Nothing here reads an approval, no approval reads a note, and text that grants permission is refused.
//!
//! A request is one flat object with an `op`, its `profile_id` and its `workspace_id`.
//!
//! - `list` replies `{recall, learning, items, suggestions}` with every note and quote kept for this workspace.
//! - `recall` takes `query` and `stage`. It replies `{recall, items, skipped, heading, tokens, limit}`, and each
//!   item says `why` it fits and which notes it `overrides`.
//! - `save` takes `text`, `scope`, `stage`, `always` and `enabled`, or an `id` with the fields to change. It
//!   replies `{item}`, or `{conflicts}` until `resolve` says `replace` or `keep`.
//! - `feedback` takes an `id` with the `kind` helpful, unhelpful or none and replies `{item}`. The kind
//!   correction takes the user's own `text` and its chat `session` and replies `{recorded, skipped}`.
//! - `confirm` turns a ready suggestion into a note and replies like `save`. `reject` drops it for good.
//! - `forget` deletes a note or a suggestion, with the quotes behind it.
//! - `settings` takes `recall` and `learning` and replies with both.
//! - `reset` takes the `scope` workspace, or all for every workspace and the settings too.
//!
//! A reply of `{refused: {code, message}}` changed nothing and holds a sentence to show. A malformed request
//! is an error. `memory/contract.json` is a worked exchange that the Rust and desktop tests both replay.
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fmt};

mod claims;
mod recall;
mod suggest;

use claims::Claim;
use recall::{Ranker, Selective};
use suggest::{Quote, Suggestion};

/// Notes in one scope, and quotes in one workspace.
const NOTES: usize = 100;
const QUOTES: i64 = 200;
/// Corrections read from one message, and the longest sentence worth keeping.
const PER_MESSAGE: usize = 5;
const QUOTE_LENGTH: usize = 240;

/// An empty `workspace_id` on a note means every workspace. Which quotes support which note follows from
/// what they say, so it is not stored.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS memory_settings (profile_id TEXT PRIMARY KEY NOT NULL, recall INTEGER NOT NULL, learning INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memory_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, workspace_id TEXT NOT NULL, stage TEXT NOT NULL, text TEXT NOT NULL, always INTEGER NOT NULL, enabled INTEGER NOT NULL, learned INTEGER NOT NULL, at_ms INTEGER NOT NULL, edited_ms INTEGER);
CREATE INDEX IF NOT EXISTS memory_notes_scope ON memory_notes (profile_id, workspace_id);
CREATE TABLE IF NOT EXISTS memory_ratings (note_id INTEGER NOT NULL, workspace_id TEXT NOT NULL, helpful INTEGER NOT NULL, PRIMARY KEY (note_id, workspace_id));
CREATE TABLE IF NOT EXISTS memory_quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, workspace_id TEXT NOT NULL, session TEXT NOT NULL, stage TEXT NOT NULL, text TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memory_quotes_scope ON memory_quotes (profile_id, workspace_id);
CREATE TABLE IF NOT EXISTS memory_rejections (profile_id TEXT NOT NULL, workspace_id TEXT NOT NULL, claim TEXT NOT NULL, PRIMARY KEY (profile_id, workspace_id, claim));
";

const NOTES_HERE: &str = "SELECT n.id, n.workspace_id, n.stage, n.text, n.always, n.enabled, n.learned, n.at_ms, n.edited_ms, r.helpful FROM memory_notes n LEFT JOIN memory_ratings r ON r.note_id = n.id AND r.workspace_id = ?2 WHERE n.profile_id = ?1 AND n.workspace_id IN ('', ?2) ORDER BY n.id";
const SAVE_NOTE: &str = "INSERT INTO memory_notes (id, profile_id, workspace_id, stage, text, always, enabled, learned, at_ms, edited_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) ON CONFLICT (id) DO UPDATE SET workspace_id = excluded.workspace_id, stage = excluded.stage, text = excluded.text, always = excluded.always, enabled = excluded.enabled, learned = excluded.learned, edited_ms = excluded.edited_ms RETURNING id";
const QUOTES_HERE: &str = "SELECT id, session, stage, text, at_ms FROM memory_quotes WHERE profile_id = ?1 AND workspace_id = ?2 ORDER BY at_ms, id";
/// Adds a quote, or moves the one this chat already gave to its latest wording.
const SAVE_QUOTE: &str = "INSERT INTO memory_quotes (id, profile_id, workspace_id, session, stage, text, at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (id) DO UPDATE SET stage = excluded.stage, text = excluded.text, at_ms = excluded.at_ms";
const TRIM_QUOTES: &str = "DELETE FROM memory_quotes WHERE id IN (SELECT id FROM memory_quotes WHERE profile_id = ?1 AND workspace_id = ?2 ORDER BY at_ms DESC, id DESC LIMIT -1 OFFSET ?3)";

/// Something the user can change and try again. The code is stable and the sentence is for display.
#[derive(Clone, Copy, Debug)]
struct Refused(&'static str, &'static str);
const EMPTY: Refused = Refused("empty", "Write the note first.");
const HIDDEN: Refused = Refused("hidden", "Use plain text without hidden characters.");
const LONG: Refused = Refused(
    "long",
    "Shorten this note. All the notes in a message share about 300 tokens.",
);
const FULL: Refused = Refused("full", "Delete a note first. Each scope holds up to 100.");
const PERMISSION: Refused = Refused(
    "permission",
    "A note can't grant permission or skip an approval. Decide those in the client.",
);
const SECRET: Refused = Refused(
    "secret",
    "This looks like a password or a key. Keep those out of notes.",
);
const GONE: Refused = Refused("gone", "That entry no longer exists.");
const EARLY: Refused = Refused(
    "early",
    "This needs at least two chats that say it, and more than say otherwise.",
);
impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "memory: {}", self.1)
    }
}
impl std::error::Error for Refused {}

/// Creates the memory tables. Safe to repeat, and safe inside a migration's transaction.
pub fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Runs one request in its own transaction on the store thread.
pub fn apply(conn: &mut Connection, request: Value) -> Result<Value> {
    apply_at(conn, &request, crate::now_ms(), &Selective)
}

fn apply_at(
    conn: &mut Connection,
    request: &Value,
    now: i64,
    ranker: &dyn Ranker,
) -> Result<Value> {
    let (workspace, profile) = crate::ledger::scope(request)?;
    let tx = conn.transaction()?;
    let memory = Memory {
        db: &tx,
        profile,
        workspace,
        now,
    };
    let reply = match string(request, "op")?.unwrap_or_default() {
        "list" => memory.list(),
        "recall" => memory.recall(request, ranker),
        "save" => memory.save(request),
        "feedback" => memory.feedback(request),
        "confirm" => memory.confirm(request),
        "reject" => memory.reject(request),
        "forget" => memory.forget(request),
        "settings" => memory.settings(request),
        "reset" => memory.reset(request),
        _ => bail!("memory: unknown operation"),
    };
    match reply {
        Ok(reply) => {
            // The offline ranker evaluation also runs against memory-only databases.
            let op = request["op"].as_str().unwrap_or_default();
            if !matches!(op, "list" | "recall")
                && reply.get("conflicts").is_none()
                && reply["recorded"] != 0
                && tx.table_exists(None, "ledger_scopes")?
            {
                crate::ledger::append_in(
                    &tx,
                    &json!({
                        "op":"append", "workspace_id":workspace, "profile_id":profile,
                        "event_id":uuid::Uuid::new_v4().to_string(),"source":"local",
                        "kind":format!("preference.{op}"), "ts_ms":now
                    }),
                )?;
            }
            tx.commit()?;
            Ok(reply)
        }
        // The transaction rolls back when it drops, so a refusal leaves nothing half done.
        Err(error) => error
            .downcast::<Refused>()
            .map(|Refused(code, message)| json!({"refused": {"code": code, "message": message}})),
    }
}

#[derive(Clone)]
struct Note {
    /// Zero until the note is stored.
    id: i64,
    /// Empty when the note applies in every workspace.
    workspace: String,
    stage: String,
    text: String,
    always: bool,
    enabled: bool,
    learned: bool,
    at: i64,
    edited: Option<i64>,
    /// The user's rating in this workspace.
    helpful: Option<bool>,
    claims: Vec<Claim>,
}

impl Note {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        let text: String = row.get(3)?;
        Ok(Self {
            id: row.get(0)?,
            workspace: row.get(1)?,
            stage: row.get(2)?,
            always: row.get(4)?,
            enabled: row.get(5)?,
            learned: row.get(6)?,
            at: row.get(7)?,
            edited: row.get(8)?,
            helpful: row.get(9)?,
            claims: claims::read(&text),
            text,
        })
    }
    fn key(&self) -> String {
        format!("n{}", self.id)
    }
    fn changed(&self) -> i64 {
        self.edited.unwrap_or(self.at)
    }
    /// A narrower note ranks higher: this workspace before all of them, then one stage before any.
    fn reach(&self) -> i64 {
        2 * i64::from(!self.workspace.is_empty()) + i64::from(self.stage != "any")
    }
    /// Wins or ties in a conflict, somewhere both notes apply.
    fn holds_against(&self, other: &Self) -> bool {
        let together = self.stage == other.stage || self.stage == "any" || other.stage == "any";
        together && self.reach() >= other.reach()
    }
    fn says(&self, claim: &Claim) -> bool {
        self.claims.iter().any(|own| own.key() == claim.key())
    }
    fn opposes(&self, claim: &Claim) -> bool {
        self.claims.iter().any(|own| own.clashes(claim))
    }
    fn repeats(&self, other: &Self) -> bool {
        let plain = |note: &Self| note.text.trim_end_matches('.').to_lowercase();
        plain(self) == plain(other)
    }
    /// Offering both would say the same thing twice or ask for opposite things.
    fn clashes(&self, other: &Self) -> bool {
        self.repeats(other) || other.claims.iter().any(|claim| self.opposes(claim))
    }
    fn show(&self) -> Value {
        json!({
            "id": self.key(),
            "text": self.text,
            "scope": if self.workspace.is_empty() { "everywhere" } else { "workspace" },
            "stage": self.stage,
            "always": self.always,
            "enabled": self.enabled,
            "helpful": self.helpful,
            "source": {
                "kind": if self.learned { "learned" } else { "user" },
                "at": self.at,
                "edited": self.edited,
            },
        })
    }
}

/// One request's view of the tables. Every read and write names the profile and workspace.
struct Memory<'a> {
    db: &'a Connection,
    profile: &'a str,
    workspace: &'a str,
    now: i64,
}

impl Memory<'_> {
    fn notes(&self) -> Result<Vec<Note>> {
        let mut stmt = self.db.prepare_cached(NOTES_HERE)?;
        let rows = stmt.query_map([self.profile, self.workspace], Note::read)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn quotes(&self) -> Result<Vec<Quote>> {
        let mut stmt = self.db.prepare_cached(QUOTES_HERE)?;
        let rows = stmt.query_map([self.profile, self.workspace], Quote::read)?;
        Ok(rows
            .filter_map(|row| row.transpose())
            .collect::<rusqlite::Result<_>>()?)
    }

    fn switches(&self) -> Result<(bool, bool)> {
        let saved = self
            .db
            .query_row(
                "SELECT recall, learning FROM memory_settings WHERE profile_id = ?1",
                [self.profile],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        Ok(saved.unwrap_or((true, false)))
    }

    fn list(&self) -> Result<Value> {
        let (recall, learning) = self.switches()?;
        let (notes, heard) = (self.notes()?, self.quotes()?);
        let quotes = |fits: &dyn Fn(&Claim) -> bool| {
            let fitting = heard.iter().filter(|quote| fits(&quote.claim));
            fitting.map(Quote::show).collect::<Value>()
        };
        let items: Value = notes
            .iter()
            .map(|note| {
                let mut item = note.show();
                item["for"] = quotes(&|claim| note.says(claim));
                item["against"] = quotes(&|claim| note.opposes(claim));
                item
            })
            .collect();
        let suggestions: Value = Suggestion::all(&notes, &heard)
            .iter()
            .map(Suggestion::show)
            .collect();
        Ok(
            json!({"recall": recall, "learning": learning, "items": items, "suggestions": suggestions}),
        )
    }

    fn recall(&self, request: &Value, ranker: &dyn Ranker) -> Result<Value> {
        let message = string(request, "query")?.unwrap_or_default();
        let stage = stage(request)?.unwrap_or("chat");
        let (on, _) = self.switches()?;
        let notes = if on { self.notes()? } else { Vec::new() };
        let mut offer = recall::offer(&notes, message, stage, ranker);
        offer["recall"] = on.into();
        Ok(offer)
    }

    fn save(&self, request: &Value) -> Result<Value> {
        let mut notes = self.notes()?;
        let old = string(request, "id")?
            .map(|id| take(&mut notes, id))
            .transpose()?;
        let mut note = match &old {
            Some(old) => old.clone(),
            None => self.draft(String::new(), "any", false),
        };
        if let Some(text) = string(request, "text")? {
            note.text = one_line(text)?;
        }
        match string(request, "scope")? {
            Some("workspace") => note.workspace = self.workspace.to_owned(),
            Some("everywhere") => note.workspace.clear(),
            None => {}
            Some(_) => bail!("memory: unknown scope"),
        }
        if let Some(stage) = stage(request)? {
            note.stage = stage.to_owned();
        }
        note.always = flag(request, "always")?.unwrap_or(note.always);
        note.enabled = flag(request, "enabled")?.unwrap_or(note.enabled);
        self.store(note, old.as_ref(), &notes, request)
    }

    fn draft(&self, text: String, stage: &str, learned: bool) -> Note {
        Note {
            id: 0,
            workspace: self.workspace.to_owned(),
            stage: stage.to_owned(),
            text,
            always: false,
            enabled: true,
            learned,
            at: self.now,
            edited: None,
            helpful: None,
            claims: Vec::new(),
        }
    }

    /// Stores a note, unless it goes against one that would win or tie and the user has not chosen yet.
    /// Nothing is written before that point, so a reply with conflicts changes nothing.
    fn store(
        &self,
        mut note: Note,
        old: Option<&Note>,
        notes: &[Note],
        request: &Value,
    ) -> Result<Value> {
        let reworded = old.is_none_or(|old| old.text != note.text);
        let moved =
            old.is_none_or(|old| old.workspace != note.workspace || old.stage != note.stage);
        let resumed = old.is_none_or(|old| !old.enabled);
        if reworded {
            ensure!(!note.text.is_empty(), EMPTY);
            ensure!(!claims::grants(&note.text), PERMISSION);
            ensure!(!claims::secret(&note.text), SECRET);
            ensure!(recall::fits(&note.text), LONG);
            note.claims = claims::read(&note.text);
        }
        if old.is_some() {
            if reworded {
                // These are the user's own words now. The old rating was for the old ones.
                (note.learned, note.helpful) = (false, None);
            }
            if reworded || moved {
                note.edited = Some(self.now);
            }
        } else {
            let near = |peer: &&Note| peer.workspace == note.workspace;
            let held = notes.iter().filter(near).count();
            let twin = notes
                .iter()
                .find(|peer| near(peer) && peer.stage == note.stage && peer.repeats(&note));
            if let Some(twin) = twin {
                // Saving a note again, say after a lost reply, never makes a second one.
                (note.id, note.at, note.learned) = (twin.id, twin.at, twin.learned);
                (note.edited, note.helpful) = (twin.edited, twin.helpful);
            } else {
                ensure!(held < NOTES, FULL);
            }
        }
        let asks = note.enabled && (reworded || moved || resumed);
        let rivals: Vec<_> = notes
            .iter()
            .filter(|peer| asks && peer.enabled && peer.id != note.id)
            .filter(|peer| peer.holds_against(&note) && peer.clashes(&note))
            .collect();
        match string(request, "resolve")? {
            Some("keep") => {}
            Some("replace") => {
                for rival in rivals {
                    self.erase(rival)?;
                }
            }
            Some(_) => bail!("memory: unknown choice"),
            None if rivals.is_empty() => {}
            None => {
                let conflicts: Value = rivals.iter().map(|rival| rival.show()).collect();
                return Ok(json!({"conflicts": conflicts}));
            }
        }
        if let Some(old) = old
            && reworded
        {
            self.unrate(old.id)?;
            // Quotes for the old wording would come back as a suggestion the user just corrected.
            self.unhear(|claim| old.says(claim) && !note.says(claim))?;
        }
        note.id = self.db.prepare_cached(SAVE_NOTE)?.query_row(
            params![
                (note.id != 0).then_some(note.id),
                self.profile,
                note.workspace,
                note.stage,
                note.text,
                note.always,
                note.enabled,
                note.learned,
                note.at,
                note.edited
            ],
            |row| row.get(0),
        )?;
        Ok(json!({"item": note.show()}))
    }

    fn feedback(&self, request: &Value) -> Result<Value> {
        // There is no kind for an approval or a denial, so neither can ever be learned from.
        let helpful = match string(request, "kind")? {
            Some("correction") => return self.learn(request),
            Some("helpful") => Some(true),
            Some("unhelpful") => Some(false),
            Some("none") => None,
            _ => bail!("memory: unknown feedback"),
        };
        let mut note = take(&mut self.notes()?, id(request)?)?;
        note.helpful = helpful;
        self.db.execute(
            "DELETE FROM memory_ratings WHERE note_id = ?1 AND workspace_id = ?2",
            params![note.id, self.workspace],
        )?;
        if let Some(helpful) = helpful {
            self.db.execute(
                "INSERT INTO memory_ratings (note_id, workspace_id, helpful) VALUES (?1, ?2, ?3)",
                params![note.id, self.workspace, helpful],
            )?;
        }
        Ok(json!({"item": note.show()}))
    }

    /// Keeps the sentences that correct a reply for good. The rest of the message is never stored.
    fn learn(&self, request: &Value) -> Result<Value> {
        let message = string(request, "text")?.context("memory: a correction needs its text")?;
        let session = string(request, "session")?.unwrap_or_default();
        ensure!(
            session.len() <= 128 && session.bytes().all(|b| b.is_ascii_graphic()),
            "memory: invalid session"
        );
        let stage = stage(request)?.unwrap_or("chat");
        if !self.switches()?.1 {
            return Ok(json!({"recorded": 0, "skipped": ["off"]}));
        }
        let heard = self.quotes()?;
        let mut said = BTreeSet::new();
        let mut recorded = 0;
        let mut skipped = Vec::new();
        for sentence in claims::sentences(message) {
            let Ok(text) = one_line(sentence) else {
                continue;
            };
            let Some(claim) = Claim::parse(&text).filter(|claim| claim.lasting) else {
                continue;
            };
            let key = claim.key();
            if said.len() == PER_MESSAGE || !said.insert(key.clone()) {
                continue;
            }
            if claims::sensitive(&text) {
                skipped.push("sensitive");
            } else if text.chars().count() > QUOTE_LENGTH {
                skipped.push("long");
            } else if self.rejected(&key)? {
                skipped.push("rejected");
            } else {
                let known = heard
                    .iter()
                    .find(|quote| quote.session == session && quote.claim.key() == key);
                self.db.prepare_cached(SAVE_QUOTE)?.execute(params![
                    known.map(|quote| quote.id),
                    self.profile,
                    self.workspace,
                    session,
                    stage,
                    text,
                    self.now
                ])?;
                recorded += 1;
            }
        }
        self.db
            .execute(TRIM_QUOTES, params![self.profile, self.workspace, QUOTES])?;
        Ok(json!({"recorded": recorded, "skipped": skipped}))
    }

    fn confirm(&self, request: &Value) -> Result<Value> {
        let (notes, heard) = (self.notes()?, self.quotes()?);
        let suggestion = find(Suggestion::all(&notes, &heard), id(request)?)?;
        ensure!(suggestion.ready, EARLY);
        let note = self.draft(suggestion.text(), suggestion.stage(), true);
        self.store(note, None, &notes, request)
    }

    fn reject(&self, request: &Value) -> Result<Value> {
        let id = id(request)?;
        let (notes, heard) = (self.notes()?, self.quotes()?);
        let suggestion = find(Suggestion::all(&notes, &heard), id)?;
        let key = suggestion.claim().key();
        self.db.execute(
            "INSERT OR IGNORE INTO memory_rejections (profile_id, workspace_id, claim) VALUES (?1, ?2, ?3)",
            params![self.profile, self.workspace, key],
        )?;
        self.unhear(|claim| claim.key() == key)?;
        Ok(json!({"rejected": id}))
    }

    fn forget(&self, request: &Value) -> Result<Value> {
        let id = id(request)?;
        let (mut notes, heard) = (self.notes()?, self.quotes()?);
        if id.starts_with('s') {
            let key = find(Suggestion::all(&notes, &heard), id)?.claim().key();
            self.unhear(|claim| claim.key() == key)?;
        } else {
            self.erase(&take(&mut notes, id)?)?;
        }
        Ok(json!({"forgotten": id}))
    }

    fn settings(&self, request: &Value) -> Result<Value> {
        let (recall, learning) = self.switches()?;
        let recall = flag(request, "recall")?.unwrap_or(recall);
        let learning = flag(request, "learning")?.unwrap_or(learning);
        self.db.execute(
            "INSERT OR REPLACE INTO memory_settings (profile_id, recall, learning) VALUES (?1, ?2, ?3)",
            params![self.profile, recall, learning],
        )?;
        if !learning && self.db.table_exists(None, "recall_daily")? {
            self.db.execute(
                "DELETE FROM recall_daily WHERE profile_id=?1",
                [self.profile],
            )?;
        }
        Ok(json!({"recall": recall, "learning": learning}))
    }

    fn reset(&self, request: &Value) -> Result<Value> {
        // An empty workspace here means every one, including the notes that apply everywhere.
        let only = match string(request, "scope")? {
            Some("workspace") => self.workspace,
            Some("all") => "",
            _ => bail!("memory: reset needs a scope"),
        };
        let clear = |table: &str| {
            let sql = format!(
                "DELETE FROM {table} WHERE profile_id = ?1 AND (?2 = '' OR workspace_id = ?2)"
            );
            self.db.execute(&sql, [self.profile, only])
        };
        let notes = clear("memory_notes")?;
        let quotes = clear("memory_quotes")?;
        clear("memory_rejections")?;
        if self.db.table_exists(None, "recall_daily")? {
            clear("recall_daily")?;
        }
        // The totals in `crate::impact` count what these notes did, so they go with them.
        if self.db.table_exists(None, "recall_daily")? {
            clear("recall_daily")?;
        }
        self.db.execute(
            "DELETE FROM memory_ratings WHERE workspace_id = ?1 OR note_id NOT IN (SELECT id FROM memory_notes)",
            [only],
        )?;
        if only.is_empty() {
            self.db.execute(
                "DELETE FROM memory_settings WHERE profile_id = ?1",
                [self.profile],
            )?;
        }
        let (recall, learning) = self.switches()?;
        let removed = json!({"notes": notes, "quotes": quotes});
        Ok(json!({"removed": removed, "recall": recall, "learning": learning}))
    }

    fn rejected(&self, claim: &str) -> Result<bool> {
        let found = self.db.query_row(
            "SELECT EXISTS (SELECT 1 FROM memory_rejections WHERE profile_id = ?1 AND workspace_id = ?2 AND claim = ?3)",
            [self.profile, self.workspace, claim],
            |row| row.get(0),
        )?;
        Ok(found)
    }

    fn erase(&self, note: &Note) -> Result<()> {
        self.unrate(note.id)?;
        self.unhear(|claim| note.says(claim))?;
        self.db
            .execute("DELETE FROM memory_notes WHERE id = ?1", [note.id])?;
        Ok(())
    }

    fn unrate(&self, note: i64) -> Result<()> {
        self.db
            .execute("DELETE FROM memory_ratings WHERE note_id = ?1", [note])?;
        Ok(())
    }

    /// Deletes the quotes from this workspace that say something in particular.
    fn unhear(&self, says: impl Fn(&Claim) -> bool) -> Result<()> {
        for quote in self.quotes()?.iter().filter(|quote| says(&quote.claim)) {
            self.db
                .execute("DELETE FROM memory_quotes WHERE id = ?1", [quote.id])?;
        }
        Ok(())
    }
}

/// Removes one note from those this workspace can see. An ID from another workspace is as good as none.
fn take(notes: &mut Vec<Note>, id: &str) -> Result<Note> {
    let at = notes.iter().position(|note| note.key() == id);
    Ok(notes.remove(at.context(GONE)?))
}

fn find<'a>(all: Vec<Suggestion<'a>>, id: &str) -> Result<Suggestion<'a>> {
    let found = all.into_iter().find(|suggestion| suggestion.id == id);
    found.context(GONE)
}

/// One line of visible text. Control characters and direction marks could disguise what gets sent.
fn one_line(text: &str) -> Result<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    ensure!(!text.contains(hidden), HIDDEN);
    Ok(text)
}

fn string<'a>(request: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match &request[key] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text)),
        _ => bail!("memory: {key} must be text"),
    }
}

fn flag(request: &Value, key: &str) -> Result<Option<bool>> {
    match &request[key] {
        Value::Null => Ok(None),
        Value::Bool(on) => Ok(Some(*on)),
        _ => bail!("memory: {key} must be true or false"),
    }
}

fn id(request: &Value) -> Result<&str> {
    string(request, "id")?.context("memory: an entry needs its id")
}

/// The kind of work a message or a note is for, such as chat or review. Any means all of them.
fn stage(request: &Value) -> Result<Option<&str>> {
    let stage = string(request, "stage")?;
    let word = |s: &str| {
        (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    };
    ensure!(stage.is_none_or(word), "memory: invalid stage");
    Ok(stage)
}

#[cfg(test)]
mod evaluation;
#[cfg(test)]
mod tests;
