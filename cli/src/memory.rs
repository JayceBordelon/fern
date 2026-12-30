//! Notes that every model shares, and suggestions drawn from the user's own corrections. The notes are
//! files, see `memory/files.rs`. Settings, corrections and what follows from them are in `fern.db`.
//!
//! A note reaches a provider when the user picks it for a message, when a chat starts with words that fit
//! it and the user was not asked, and when a model searches. Learning is off until the user turns it on,
//! and a suggestion stays out of `recall` until they confirm it. Nothing here reads an approval, no
//! approval reads a note, and text that grants permission is refused.
//!
//! The Rust and desktop tests replay the same requests in `memory/contract.json`.
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fmt, path::Path};

mod claims;
mod files;
pub(crate) mod moved;
mod recall;
mod suggest;

use claims::Claim;
pub(crate) use files::Project;
use files::{Folder, Skipped};
#[cfg(test)]
pub(crate) use recall::tokens;
use recall::{Limit, Ranker, Selective};
pub(crate) use recall::{block, line};
use suggest::{Quote, Suggestion};

/// Notes in one scope, and quotes in one workspace.
const NOTES: usize = 100;
const QUOTES: i64 = 200;
/// The longest name of an author, in characters.
const AUTHOR: usize = 100;
/// Corrections read from one message, and the longest sentence worth keeping.
const PER_MESSAGE: usize = 5;
const QUOTE_LENGTH: usize = 240;

/// Which quotes support which note follows from what they say, so it is not stored.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS memory_settings (profile_id TEXT PRIMARY KEY NOT NULL, recall INTEGER NOT NULL, learning INTEGER NOT NULL, saves INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS memory_moved (note_id INTEGER PRIMARY KEY NOT NULL);
CREATE TABLE IF NOT EXISTS memory_quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, workspace_id TEXT NOT NULL, session TEXT NOT NULL, stage TEXT NOT NULL, text TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memory_quotes_scope ON memory_quotes (profile_id, workspace_id);
CREATE TABLE IF NOT EXISTS memory_rejections (profile_id TEXT NOT NULL, workspace_id TEXT NOT NULL, claim TEXT NOT NULL, PRIMARY KEY (profile_id, workspace_id, claim));
";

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
const OFF: Refused = Refused(
    "off",
    "The user turned off that the Orchestrator saves and deletes notes.",
);
const THEIRS: Refused = Refused(
    "theirs",
    "This note is the user's own, so only they can delete it.",
);
const GONE: Refused = Refused("gone", "That entry no longer exists.");
const EARLY: Refused = Refused(
    "early",
    "You need to say this on at least two days, and on more days than you say otherwise.",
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
    if !conn.column_exists(None, "memory_settings", "saves")? {
        conn.execute_batch(
            "ALTER TABLE memory_settings ADD COLUMN saves INTEGER NOT NULL DEFAULT 1",
        )?;
    }
    Ok(())
}

/// Creates the folder of the notes with its README.
pub(crate) fn folder(root: &Path) -> Result<()> {
    Folder::create(root).map(drop)
}

/// Runs one request on the store thread, with its own transaction. The files of `project` are in `root`.
pub(crate) fn apply(
    conn: &mut Connection,
    root: &Path,
    project: &Project,
    request: Value,
) -> Result<Value> {
    apply_at(conn, root, project, &request, crate::now_ms(), &Selective)
}

fn apply_at(
    conn: &mut Connection,
    root: &Path,
    project: &Project,
    request: &Value,
    now: i64,
    ranker: &dyn Ranker,
) -> Result<Value> {
    let (workspace, profile) = crate::ledger::scope(request)?;
    let op = string(request, "op")?.unwrap_or_default();
    let folder = match op {
        "save" | "confirm" | "add" => Folder::create(root).map(Some),
        _ => Folder::find(root),
    };
    let reads = matches!(op, "list" | "recall" | "open" | "search");
    let (folder, broken) = match folder {
        Ok(folder) => (folder, None),
        // The user learns why there are no notes. Nothing else can go on without them.
        Err(error) if reads => (None, Skipped::folder("memory", &error)),
        Err(error) => return Err(error),
    };
    if let Some(folder) = &folder
        && !reads
    {
        folder.lock()?;
    }
    let tx = conn.transaction()?;
    let memory = Memory {
        db: &tx,
        folder,
        project,
        profile,
        workspace,
        now,
    };
    let reply = match op {
        "list" => memory.list(broken),
        "recall" => memory.recall(request, ranker, &recall::OFFER),
        "open" => memory.recall(request, ranker, &recall::OPEN),
        "search" => memory.recall(request, ranker, &recall::SEARCH),
        "save" => memory.save(request),
        "add" => memory.add(request),
        "remove" => memory.remove(request),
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
            if !reads
                && reply.get("conflicts").or(reply.get("changed")).is_none()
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
        Err(error) => error
            .downcast::<Refused>()
            .map(|Refused(code, message)| json!({"refused": {"code": code, "message": message}})),
    }
}

#[derive(Clone)]
struct Note {
    /// 0 until the note is saved.
    id: i64,
    /// Whether the note counts in every project.
    everywhere: bool,
    stage: String,
    text: String,
    always: bool,
    enabled: bool,
    learned: bool,
    at: i64,
    edited: Option<i64>,
    helpful: Option<bool>,
    /// The client and model that wrote it. None for the user.
    author: Option<String>,
    claims: Vec<Claim>,
    place: files::Place,
}

impl Note {
    fn new(at: i64) -> Self {
        Self {
            id: 0,
            everywhere: false,
            stage: "any".into(),
            text: String::new(),
            always: false,
            enabled: true,
            learned: false,
            at,
            edited: None,
            helpful: None,
            author: None,
            claims: Vec::new(),
            place: files::Place::default(),
        }
    }
    fn key(&self) -> String {
        format!("n{}", self.id)
    }
    fn changed(&self) -> i64 {
        self.edited.unwrap_or(self.at)
    }
    /// A narrower note ranks higher: this project before all of them, then one stage before any.
    fn reach(&self) -> i64 {
        2 * i64::from(!self.everywhere) + i64::from(self.stage != "any")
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
        let mut note = json!({
            "id": self.key(),
            "text": self.text,
            "scope": if self.everywhere { "everywhere" } else { "workspace" },
            "stage": self.stage,
            "always": self.always,
            "enabled": self.enabled,
            "helpful": self.helpful,
            "source": {
                "kind": if self.learned { "learned" } else { "user" },
                "at": self.at,
                "edited": self.edited,
            },
        });
        if let Some(author) = &self.author {
            note["source"]["kind"] = "model".into();
            note["source"]["author"] = author.as_str().into();
        }
        note
    }
    /// With what an edit has to name, so that it never replaces a change nobody saw.
    fn versioned(&self) -> Value {
        let mut note = self.show();
        note["version"] = self.place.version.as_str().into();
        note
    }
}

/// What the user turned on.
struct Switches {
    recall: bool,
    learning: bool,
    /// Whether the Orchestrator may save notes.
    saves: bool,
}

impl Switches {
    fn show(&self) -> Value {
        json!({"recall": self.recall, "learning": self.learning, "saves": self.saves})
    }
}

/// One request's view of the notes and tables. Every query names the profile and workspace.
struct Memory<'a> {
    db: &'a Connection,
    /// None until there is a first note.
    folder: Option<Folder>,
    project: &'a Project,
    profile: &'a str,
    workspace: &'a str,
    now: i64,
}

impl Memory<'_> {
    fn read(&self) -> (Vec<Note>, Vec<Skipped>) {
        let folder = self.folder.as_ref();
        folder.map_or_else(Default::default, |folder| folder.read(Some(self.project)))
    }

    fn notes(&self) -> Vec<Note> {
        self.read().0
    }

    fn folder(&self) -> Result<&Folder> {
        self.folder.as_ref().context(GONE)
    }

    fn quotes(&self) -> Result<Vec<Quote>> {
        let mut stmt = self.db.prepare_cached(QUOTES_HERE)?;
        let rows = stmt.query_map([self.profile, self.workspace], Quote::read)?;
        Ok(rows
            .filter_map(|row| row.transpose())
            .collect::<rusqlite::Result<_>>()?)
    }

    fn switches(&self) -> Result<Switches> {
        let saved = self
            .db
            .query_row(
                "SELECT recall, learning, saves FROM memory_settings WHERE profile_id = ?1",
                [self.profile],
                |row| {
                    Ok(Switches {
                        recall: row.get(0)?,
                        learning: row.get(1)?,
                        saves: row.get(2)?,
                    })
                },
            )
            .optional()?;
        Ok(saved.unwrap_or(Switches {
            recall: true,
            learning: false,
            saves: true,
        }))
    }

    fn list(&self, broken: Option<Skipped>) -> Result<Value> {
        let ((notes, mut skipped), heard) = (self.read(), self.quotes()?);
        skipped.extend(broken);
        let quotes = |fits: &dyn Fn(&Claim) -> bool| {
            let fitting = heard.iter().filter(|quote| fits(&quote.claim));
            fitting.map(Quote::show).collect::<Value>()
        };
        let items: Value = notes
            .iter()
            .map(|note| {
                let mut item = note.versioned();
                item["for"] = quotes(&|claim| note.says(claim));
                item["against"] = quotes(&|claim| note.opposes(claim));
                item
            })
            .collect();
        let suggestions: Value = Suggestion::all(&notes, &heard)
            .iter()
            .map(Suggestion::show)
            .collect();
        let mut list = self.switches()?.show();
        list["items"] = items;
        list["suggestions"] = suggestions;
        list["unreadable"] = skipped.iter().map(Skipped::show).collect();
        Ok(list)
    }

    fn recall(&self, request: &Value, ranker: &dyn Ranker, limit: &Limit) -> Result<Value> {
        let message = string(request, "query")?.unwrap_or_default();
        let stage = stage(request)?.unwrap_or("chat");
        let on = self.switches()?.recall;
        let notes = if on { self.notes() } else { Vec::new() };
        let mut offer = recall::offer(&notes, message, stage, ranker, limit);
        offer["recall"] = on.into();
        Ok(offer)
    }

    fn save(&self, request: &Value) -> Result<Value> {
        let mut notes = self.notes();
        let old = string(request, "id")?
            .map(|id| take(&mut notes, id))
            .transpose()?;
        let mut note = match &old {
            Some(old) => old.clone(),
            None => Note::new(self.now),
        };
        if let Some(text) = string(request, "text")? {
            if let Some(old) = &old {
                let seen = string(request, "version")?;
                let seen = seen.context("memory: an edit needs the version it began from")?;
                if seen != old.place.version {
                    return Ok(json!({"changed": old.versioned()}));
                }
            }
            note.text = one_line(text)?;
        }
        match string(request, "scope")? {
            Some("workspace") => note.everywhere = false,
            Some("everywhere") => note.everywhere = true,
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

    /// Saves what a model learned. The user is not asked, so it changes nothing that is there already.
    fn add(&self, request: &Value) -> Result<Value> {
        let switches = self.switches()?;
        ensure!(switches.saves, OFF);
        let mut note = Note::new(self.now);
        note.text = one_line(string(request, "text")?.unwrap_or_default())?;
        check(&note.text)?;
        note.claims = claims::read(&note.text);
        note.everywhere = string(request, "scope")? == Some("everywhere");
        let author = string(request, "author")?.context("memory: a model needs its name")?;
        let author: String = author.chars().take(AUTHOR).collect();
        note.author = Some(named(&author)?);
        let notes = self.notes();
        // With notes off, no model reads one, and a refusal is no way around that.
        let reads = switches.recall;
        if let Some(twin) = notes.iter().find(|peer| peer.repeats(&note)) {
            return Ok(match reads {
                true => json!({"item": twin.show(), "known": true}),
                false => json!({"known": true}),
            });
        }
        let rivals = notes.iter().filter(|peer| peer.enabled);
        let rivals: Vec<_> = rivals.filter(|peer| peer.clashes(&note)).collect();
        if !rivals.is_empty() {
            let shown = rivals.iter().filter(|_| reads);
            let conflicts: Value = shown.map(|rival| rival.show()).collect();
            return Ok(json!({"conflicts": conflicts}));
        }
        self.write(&mut note, &notes)?;
        Ok(json!({"item": note.show()}))
    }

    /// Deletes a note that a model saved and the user has not made their own.
    fn remove(&self, request: &Value) -> Result<Value> {
        ensure!(self.switches()?.saves, OFF);
        let note = take(&mut self.notes(), id(request)?)?;
        ensure!(note.author.is_some(), THEIRS);
        self.erase(&note)?;
        Ok(json!({"item": note.show()}))
    }

    /// Writes the file of a note, with an ID and within the limit if it is a new one.
    fn write(&self, note: &mut Note, notes: &[Note]) -> Result<()> {
        if note.id == 0 {
            let near = |peer: &&Note| peer.everywhere == note.everywhere;
            ensure!(notes.iter().filter(near).count() < NOTES, FULL);
            note.id = files::next_id(notes, self.now);
        }
        self.folder()?.save(note, self.project)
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
            old.is_none_or(|old| old.everywhere != note.everywhere || old.stage != note.stage);
        let resumed = old.is_none_or(|old| !old.enabled);
        if reworded {
            check(&note.text)?;
            note.claims = claims::read(&note.text);
        }
        if old.is_some() {
            if reworded {
                // These are the user's own words now. The old rating was for the old ones.
                (note.learned, note.helpful, note.author) = (false, None, None);
            }
            if reworded || moved {
                note.edited = Some(self.now);
            }
        } else {
            let twin = notes.iter().find(|peer| {
                peer.everywhere == note.everywhere
                    && peer.stage == note.stage
                    && peer.repeats(&note)
            });
            if let Some(twin) = twin {
                // Saving a note again, say after a lost reply, never makes a second one.
                (note.id, note.at, note.learned) = (twin.id, twin.at, twin.learned);
                (note.edited, note.helpful) = (twin.edited, twin.helpful);
                note.place = twin.place.clone();
            }
        }
        let asks = note.enabled && (reworded || moved || resumed);
        let rivals: Vec<_> = notes
            .iter()
            .filter(|peer| asks && peer.enabled && peer.id != note.id)
            .filter(|peer| peer.holds_against(&note) && peer.clashes(&note))
            .collect();
        let replaced = match string(request, "resolve")? {
            Some("keep") => Vec::new(),
            Some("replace") => rivals,
            Some(_) => bail!("memory: unknown choice"),
            None if rivals.is_empty() => rivals,
            None => {
                let conflicts: Value = rivals.iter().map(|rival| rival.show()).collect();
                return Ok(json!({"conflicts": conflicts}));
            }
        };
        self.write(&mut note, notes)?;
        for rival in replaced {
            self.erase(rival)?;
        }
        if let Some(old) = old
            && reworded
        {
            // Quotes for the old wording would come back as a suggestion the user just corrected.
            self.unhear(|claim| old.says(claim) && !note.says(claim))?;
        }
        Ok(json!({"item": note.show()}))
    }

    fn feedback(&self, request: &Value) -> Result<Value> {
        let helpful = match string(request, "kind")? {
            Some("correction") => return self.learn(request),
            Some("helpful") => Some(true),
            Some("unhelpful") => Some(false),
            Some("none") => None,
            _ => bail!("memory: unknown feedback"),
        };
        let mut note = take(&mut self.notes(), id(request)?)?;
        note.helpful = helpful;
        self.folder()?.save(&mut note, self.project)?;
        Ok(json!({"item": note.show()}))
    }

    fn learn(&self, request: &Value) -> Result<Value> {
        let message = string(request, "text")?.context("memory: a correction needs its text")?;
        let session = string(request, "session")?.unwrap_or_default();
        ensure!(
            session.len() <= 128 && session.bytes().all(|b| b.is_ascii_graphic()),
            "memory: invalid session"
        );
        let stage = stage(request)?.unwrap_or("chat");
        if !self.switches()?.learning {
            return Ok(json!({"recorded": 0, "skipped": ["off"]}));
        }
        let heard = self.quotes()?;
        let today = crate::local_day(self.now);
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
                let known = heard.iter().find(|quote| {
                    quote.session == session && quote.day() == today && quote.claim.key() == key
                });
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
        let (notes, heard) = (self.notes(), self.quotes()?);
        let suggestion = find(Suggestion::all(&notes, &heard), id(request)?)?;
        ensure!(suggestion.ready, EARLY);
        let mut note = Note::new(self.now);
        note.text = suggestion.text();
        note.stage = suggestion.stage().to_owned();
        note.learned = true;
        self.store(note, None, &notes, request)
    }

    fn reject(&self, request: &Value) -> Result<Value> {
        let id = id(request)?;
        let (notes, heard) = (self.notes(), self.quotes()?);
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
        let (mut notes, heard) = (self.notes(), self.quotes()?);
        if id.starts_with('s') {
            let key = find(Suggestion::all(&notes, &heard), id)?.claim().key();
            self.unhear(|claim| claim.key() == key)?;
        } else {
            self.erase(&take(&mut notes, id)?)?;
        }
        Ok(json!({"forgotten": id}))
    }

    fn settings(&self, request: &Value) -> Result<Value> {
        let mut on = self.switches()?;
        on.recall = flag(request, "recall")?.unwrap_or(on.recall);
        on.learning = flag(request, "learning")?.unwrap_or(on.learning);
        on.saves = flag(request, "saves")?.unwrap_or(on.saves);
        self.db.execute(
            "INSERT OR REPLACE INTO memory_settings (profile_id, recall, learning, saves) VALUES (?1, ?2, ?3, ?4)",
            params![self.profile, on.recall, on.learning, on.saves],
        )?;
        if !on.learning && self.db.table_exists(None, "recall_daily")? {
            self.db.execute(
                "DELETE FROM recall_daily WHERE profile_id=?1",
                [self.profile],
            )?;
        }
        Ok(on.show())
    }

    fn reset(&self, request: &Value) -> Result<Value> {
        // An empty workspace here means every one, including the notes that apply everywhere.
        let scope = string(request, "scope")?;
        let only = match scope {
            Some("workspace") => self.workspace,
            Some("all" | "corrections") => "",
            _ => bail!("memory: reset needs a scope"),
        };
        let clear = |table: &str| {
            let sql = format!(
                "DELETE FROM {table} WHERE profile_id = ?1 AND (?2 = '' OR workspace_id = ?2)"
            );
            self.db.execute(&sql, [self.profile, only])
        };
        let quotes = clear("memory_quotes")?;
        if scope == Some("corrections") {
            return Ok(json!({"removed":{"notes":0,"quotes":quotes}}));
        }
        clear("memory_rejections")?;
        if self.db.table_exists(None, "recall_daily")? {
            clear("recall_daily")?;
        }
        let here = Some(self.project).filter(|_| !only.is_empty());
        moved::forget(self.db, here)?;
        let (mut notes, mut kept) = (0, Vec::new());
        if let Some(folder) = &self.folder {
            let within = |home: Option<&str>| {
                here.is_none_or(|here| home.is_some_and(|name| here.holds(name)))
            };
            let (read, skipped) = folder.read(None);
            for note in read {
                if within(note.place.project.as_deref()) {
                    folder.remove(&note)?;
                    notes += 1;
                }
            }
            // A file that cannot be read stays, because nobody knows what is in it.
            kept.extend(skipped.into_iter().filter(|file| within(file.project())));
        }
        if only.is_empty() {
            self.db.execute(
                "DELETE FROM memory_settings WHERE profile_id = ?1",
                [self.profile],
            )?;
        }
        let mut reply = self.switches()?.show();
        reply["removed"] = json!({"notes": notes, "quotes": quotes});
        reply["kept"] = kept.iter().map(Skipped::show).collect();
        Ok(reply)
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
        self.folder()?.remove(note)?;
        self.unhear(|claim| note.says(claim))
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

/// Removes one note from those this project can see. An ID from another project is as good as none.
fn take(notes: &mut Vec<Note>, id: &str) -> Result<Note> {
    let at = notes.iter().position(|note| note.key() == id);
    Ok(notes.remove(at.context(GONE)?))
}

fn find<'a>(all: Vec<Suggestion<'a>>, id: &str) -> Result<Suggestion<'a>> {
    let found = all.into_iter().find(|suggestion| suggestion.id == id);
    found.context(GONE)
}

/// What no note may say, whoever wrote it and wherever it is read.
fn check(text: &str) -> Result<()> {
    ensure!(!text.is_empty(), EMPTY);
    ensure!(!claims::grants(text), PERMISSION);
    ensure!(!claims::secret(text), SECRET);
    ensure!(recall::fits(text), LONG);
    Ok(())
}

/// Who saved a note, which a model reads beside it. Anybody can write that into a file too.
fn named(author: &str) -> Result<String> {
    let author = one_line(author)?;
    ensure!(!claims::grants(&author), PERMISSION);
    ensure!(!claims::secret(&author), SECRET);
    Ok(author)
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
    ensure!(stage.is_none_or(word), "memory: invalid stage");
    Ok(stage)
}
fn word(s: &str) -> bool {
    (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

#[cfg(test)]
mod evaluation;
#[cfg(test)]
mod tests;
