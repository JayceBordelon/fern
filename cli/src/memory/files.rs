//! The notes on disk, one Markdown file each, in a folder that every model shares. The files are the
//! only record, so this reads them for each request and people can change them with any tool.
//!
//! Every folder and file below the root is opened relative to its parent and never through a link, and
//! no name comes from a request. So nothing outside the root is read or written.
use super::{AUTHOR, NOTES, Note, check, named, one_line};
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, NaiveDate, SecondsFormat};
use rustix::{
    fs::{
        AtFlags, Dir, FileType, FlockOperation, Mode, OFlags, RenameFlags, fchmod, flock, fstat,
        fsync, mkdirat, open, openat, renameat, renameat_with, statat, unlinkat,
    },
    io::Errno,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::File,
    io::{Read, Write},
    os::{
        fd::{AsFd, OwnedFd},
        unix::fs::DirBuilderExt,
    },
    path::Path,
    time::{Duration, Instant, UNIX_EPOCH},
};

const README: &str = include_str!("readme.md");
const GLOBAL: &str = "global";
const PROJECTS: &str = "projects";
/// The longest name that a title or a project gives a file, in characters.
const NAME: usize = 48;
/// How the names of files start that are not done yet.
const TEMP: &str = ".heldout-";
/// The most a file may hold and the most files read from one folder.
const SIZE: u64 = 16 * 1024;
const FILES: usize = 1000;
/// IDs are the time a note was saved. A file without one of its own gets one from this on.
const DERIVED: i64 = 1_000_000_000_000_000;
const PATIENCE: Duration = Duration::from_secs(2);
const LINK: &str = "This is a link, and links are not followed.";
const ODD: &str = "This is not a folder, or it is a link.";

/// The project whose notes count: a repository with its worktrees, or a folder outside Git.
#[derive(Clone, Debug)]
pub(crate) struct Project {
    name: String,
    /// What the names of its folders can end in. New notes go into a folder with the first.
    keys: Vec<String>,
}

impl Project {
    /// The path of the main folder makes the key, so it outlives a restored backup, which changes every
    /// `workspace_id`. Those find the notes from before anybody knew the path.
    pub(crate) fn new(name: &str, path: Option<&Path>, workspaces: &[&str]) -> Self {
        let path = path.map(|path| {
            let hash = Sha256::digest(path.as_os_str().as_encoded_bytes());
            hash[..4].iter().map(|byte| format!("{byte:02x}")).collect()
        });
        let ids = workspaces.iter().map(|id| {
            let hash = id.trim_start_matches("ws-");
            hash.chars().take(8).collect()
        });
        Self {
            name: name.to_owned(),
            keys: path.into_iter().chain(ids).collect(),
        }
    }

    pub(super) fn keys(&self) -> &[String] {
        &self.keys
    }

    pub(super) fn holds(&self, folder: &str) -> bool {
        let key = folder.rsplit_once('-').map_or("", |(_, key)| key);
        self.keys.iter().any(|own| own == key)
    }
}

/// Where a note is, with what the file holds besides the fields that Fern knows.
#[derive(Clone, Default)]
pub(super) struct Place {
    /// The folder in `projects`. None for a note that counts everywhere.
    pub(super) project: Option<String>,
    name: String,
    /// The text as it is written, which can have more than one line.
    body: String,
    rest: Vec<String>,
    /// A hash of the file as it was read.
    pub(super) version: String,
}

/// A file that is not used and stays as it is.
pub(super) struct Skipped {
    pub file: String,
    pub reason: String,
}

impl Skipped {
    /// A folder that is there and cannot be read. Nobody has to keep an empty one.
    pub(super) fn folder(name: &str, error: &anyhow::Error) -> Option<Self> {
        let missing = error.downcast_ref() == Some(&Errno::NOENT);
        (!missing).then(|| Self {
            file: name.to_owned(),
            reason: reason(error),
        })
    }
    /// The folder in `projects` that it is in, or that it is.
    pub(super) fn project(&self) -> Option<&str> {
        let (folder, rest) = self.file.split_once('/')?;
        let project = rest.split('/').next();
        project.filter(|_| folder == PROJECTS)
    }
    pub(super) fn show(&self) -> Value {
        json!({"file": self.file, "reason": self.reason})
    }
}

pub(super) struct Folder(OwnedFd);

impl Folder {
    /// The folder, if there is one.
    pub(super) fn find(path: &Path) -> Result<Option<Self>> {
        match open(path, OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty()) {
            Ok(root) => Ok(Some(Self(root))),
            Err(Errno::NOENT) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn create(path: &Path) -> Result<Self> {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)?;
        let folder = Self::find(path)?.context("The folder with the notes is gone")?;
        private(&folder.0)?;
        let fresh = mkdirat(&folder.0, GLOBAL, Mode::RWXU).is_ok();
        let _ = mkdirat(&folder.0, PROJECTS, Mode::RWXU);
        if fresh {
            put(&folder.0, "README.md", README, true)?;
        }
        Ok(folder)
    }

    /// Keeps every other Fern from writing until this folder is dropped.
    pub(super) fn lock(&self) -> Result<()> {
        let start = Instant::now();
        while let Err(error) = flock(&self.0, FlockOperation::NonBlockingLockExclusive) {
            ensure!(error == Errno::WOULDBLOCK, error);
            ensure!(start.elapsed() < PATIENCE, "Another Fern writes notes.");
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    /// The folders in `projects` that hold notes of this project, or of any without one.
    fn projects(&self, project: Option<&Project>, skipped: &mut Vec<Skipped>) -> Vec<String> {
        let parent = match below(&self.0, PROJECTS) {
            Ok(parent) => parent,
            Err(error) => {
                skipped.extend(Skipped::folder(PROJECTS, &error));
                return Vec::new();
            }
        };
        let mut found = Vec::new();
        for (name, kind) in entries(&parent) {
            if project.is_some_and(|project| !project.holds(&name)) {
                continue;
            }
            match kind {
                FileType::Directory => found.push(name),
                FileType::Symlink => skipped.push(Skipped {
                    file: format!("{PROJECTS}/{name}"),
                    reason: LINK.into(),
                }),
                _ => {}
            }
        }
        found
    }

    fn dir(&self, project: Option<&str>) -> Result<OwnedFd> {
        Ok(match project {
            None => below(&self.0, GLOBAL)?,
            Some(name) => below(&below(&self.0, PROJECTS)?, name)?,
        })
    }

    /// The notes for every project and those of this one, or of all, oldest first.
    pub(super) fn read(&self, project: Option<&Project>) -> (Vec<Note>, Vec<Skipped>) {
        let mut skipped = Vec::new();
        let mut places = vec![None];
        places.extend(self.projects(project, &mut skipped).into_iter().map(Some));
        let (mut notes, mut known) = (Vec::new(), BTreeSet::new());
        for place in &places {
            let path = |name: &str| match place {
                None => format!("{GLOBAL}/{name}"),
                Some(project) => format!("{PROJECTS}/{project}/{name}"),
            };
            let dir = match self.dir(place.as_deref()) {
                Ok(dir) => dir,
                Err(error) => {
                    skipped.extend(Skipped::folder(path("").trim_end_matches('/'), &error));
                    continue;
                }
            };
            let files = entries(&dir).into_iter().filter(|(name, _)| {
                let hidden = name.starts_with('.') || name.eq_ignore_ascii_case("readme.md");
                name.to_lowercase().ends_with(".md") && !hidden
            });
            for (at, (name, _)) in files.enumerate() {
                let file = path(&name);
                let read = match at < FILES {
                    true => load(&dir, &name).and_then(|(text, at)| {
                        let mut note = parse(&text, at)?;
                        let hash = Sha256::digest(&text);
                        note.place.version =
                            hash[..8].iter().map(|byte| format!("{byte:02x}")).collect();
                        Ok(note)
                    }),
                    false => Err(anyhow::anyhow!("This folder has more than {FILES} files.")),
                };
                match read {
                    Ok(mut note) => {
                        note.everywhere = place.is_none();
                        note.place.project.clone_from(place);
                        note.place.name = name;
                        // A copied file has the ID of the first one.
                        if note.id == 0 || !known.insert(note.id) {
                            note.id = derived(&file);
                            known.insert(note.id);
                        }
                        notes.push(note);
                    }
                    Err(error) => skipped.push(Skipped {
                        file,
                        reason: reason(&error),
                    }),
                }
            }
        }
        notes.sort_by_key(|note| note.id);
        let mut held = [0; 2];
        notes.retain(|note| {
            // Without a project this reads them all, and the limit is for each.
            let count = &mut held[usize::from(note.everywhere)];
            *count += 1;
            let fits = *count <= NOTES || project.is_none();
            if !fits {
                skipped.push(Skipped {
                    file: note.place.path(),
                    reason: format!("Only the oldest {NOTES} notes of a folder count."),
                });
            }
            fits
        });
        (notes, skipped)
    }

    /// Writes a note into its file, or a new one into the folder of its scope.
    pub(super) fn save(&self, note: &mut Note, project: &Project) -> Result<()> {
        let old = note.place.project.clone();
        let new = match old {
            _ if note.everywhere => None,
            Some(folder) => Some(folder),
            None => Some(self.home(project)?),
        };
        let dir = self.dir(new.as_deref())?;
        private(&dir)?;
        // A crash can leave these, and nobody else writes now.
        for (name, _) in entries(&dir) {
            if unfinished(&name) {
                unlinkat(&dir, name.as_str(), AtFlags::empty())?;
            }
        }
        if note.place.name.is_empty() {
            let text = note.file();
            for name in names(&slug(&note.text)) {
                if put(&dir, &name, &text, true)? {
                    note.place.name = name;
                    break;
                }
            }
        } else {
            // It gets its new text where it is and then moves, so there is never a second one.
            let from = self.dir(note.place.project.as_deref())?;
            put(&from, &note.place.name, &note.file(), false)?;
            if note.place.project != new {
                let name = note.place.name.clone();
                let stem = name.rsplit_once('.').map_or(&*name, |(stem, _)| stem);
                for free in names(stem) {
                    if shift(&from, &name, &dir, &free)? {
                        note.place.name = free;
                        break;
                    }
                }
            }
        }
        note.place.project = new;
        Ok(())
    }

    /// The folder in `projects` for new notes of a project, made when it has none.
    fn home(&self, project: &Project) -> Result<String> {
        let known = self.projects(Some(project), &mut Vec::new());
        let own = known.iter().find(|name| name.ends_with(&project.keys[0]));
        if let Some(name) = own.or(known.first()) {
            return Ok(name.clone());
        }
        let name = format!("{}-{}", slug(&project.name), project.keys[0]);
        mkdirat(below(&self.0, PROJECTS)?, name.as_str(), Mode::RWXU)?;
        Ok(name)
    }

    pub(super) fn remove(&self, note: &Note) -> Result<()> {
        let dir = self.dir(note.place.project.as_deref())?;
        match unlinkat(&dir, note.place.name.as_str(), AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

impl Place {
    fn path(&self) -> String {
        match &self.project {
            None => format!("{GLOBAL}/{}", self.name),
            Some(project) => format!("{PROJECTS}/{project}/{}", self.name),
        }
    }
}

/// The ID of the next note, after every other and never one that a file only got from its path.
pub(super) fn next_id(notes: &[Note], now: i64) -> i64 {
    let given = notes.iter().map(|note| note.id).filter(|id| *id < DERIVED);
    now.max(given.max().unwrap_or(0) + 1)
}

fn derived(file: &str) -> i64 {
    let hash = Sha256::digest(file.as_bytes());
    let hash = u64::from_be_bytes(hash[..8].try_into().unwrap());
    DERIVED + (hash % DERIVED as u64) as i64
}

/// A name that is readable and safe in any file system: letters, digits and single hyphens.
fn slug(text: &str) -> String {
    let text = text.to_lowercase().replace(['\'', '’'], "");
    let mut name = String::new();
    for word in text.split(|c: char| !c.is_alphanumeric()) {
        let word: String = word.chars().take(NAME).collect();
        if word.is_empty() {
            continue;
        }
        if !name.is_empty() {
            if name.chars().count() + 1 + word.chars().count() > NAME {
                break;
            }
            name.push('-');
        }
        name += &word;
    }
    match name.as_str() {
        "" | "readme" => "note".into(),
        _ => name,
    }
}

/// The names to try for a file, one after the other.
fn names(stem: &str) -> impl Iterator<Item = String> {
    let more = (2..).map(move |n| format!("{stem}-{n}.md"));
    std::iter::once(format!("{stem}.md")).chain(more)
}

/// Whether `put` made this name for a file that is not done yet. Any other belongs to the user.
fn unfinished(name: &str) -> bool {
    let id = name.strip_prefix(TEMP).unwrap_or_default();
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn below(parent: impl AsFd, name: &str) -> Result<OwnedFd> {
    let flags = OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    Ok(openat(parent, name, flags, Mode::empty())?)
}

/// Only the user may read what is in here.
fn private(dir: &OwnedFd) -> Result<()> {
    let mode = Mode::from_raw_mode(fstat(dir)?.st_mode);
    if mode.intersects(Mode::RWXG | Mode::RWXO) {
        fchmod(dir, Mode::RWXU)?;
    }
    Ok(())
}

/// The names in a folder with what they are, in order.
fn entries(dir: &OwnedFd) -> Vec<(String, FileType)> {
    let Ok(found) = Dir::read_from(dir) else {
        return Vec::new();
    };
    let mut entries: Vec<_> = found
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str().ok()?;
            let kind = match entry.file_type() {
                // Some file systems do not say.
                FileType::Unknown => statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)
                    .map_or(FileType::Unknown, |stat| {
                        FileType::from_raw_mode(stat.st_mode)
                    }),
                kind => kind,
            };
            (!matches!(name, "." | "..")).then(|| (name.to_owned(), kind))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    entries
}

/// The text of a file and when it was last changed.
fn load(dir: &OwnedFd, name: &str) -> Result<(String, i64)> {
    // A pipe must not hold up the daemon.
    let flags = OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let file = File::from(openat(dir, name, flags, Mode::empty())?);
    let meta = file.metadata()?;
    ensure!(meta.is_file(), "This is not a file.");
    let mut bytes = Vec::new();
    file.take(SIZE + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= SIZE, "This file is over 16 KB.");
    let text = String::from_utf8(bytes)
        .ok()
        .context("This file is not UTF-8 text.")?;
    let since = meta.modified()?.duration_since(UNIX_EPOCH);
    Ok((text, since.map_or(0, |since| since.as_millis() as i64)))
}

/// Writes a file as one step. A new one never replaces another, which returns false.
fn put(dir: &OwnedFd, name: &str, text: &str, new: bool) -> Result<bool> {
    let temp = format!("{TEMP}{}", uuid::Uuid::new_v4().simple());
    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC;
    let mut file = File::from(openat(dir, &temp, flags, Mode::RUSR | Mode::WUSR)?);
    let done = (|| {
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        let done = match new {
            true => shift(dir, &temp, dir, name)?,
            false => renameat(dir, &temp, dir, name).map(|()| true)?,
        };
        // Not every file system can do this for a folder, and the file is there already.
        let _ = fsync(dir);
        Ok(done)
    })();
    if !matches!(done, Ok(true)) {
        let _ = unlinkat(dir, &temp, AtFlags::empty());
    }
    done
}

/// Renames a file, unless the name is taken.
fn shift(from: &OwnedFd, old: &str, to: &OwnedFd, new: &str) -> Result<bool> {
    match renameat_with(from, old, to, new, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(true),
        Err(Errno::EXIST) => Ok(false),
        // A file system without this. The lock still keeps every other Fern away.
        Err(Errno::INVAL | Errno::NOTSUP | Errno::NOSYS) => {
            if statat(to, new, AtFlags::SYMLINK_NOFOLLOW).is_ok() {
                return Ok(false);
            }
            renameat(from, old, to, new)?;
            Ok(true)
        }
        Err(error) => Err(error.into()),
    }
}

/// Why a file is not used, for the user.
fn reason(error: &anyhow::Error) -> String {
    let code = error.downcast_ref::<Errno>().copied().or_else(|| {
        let error = error.downcast_ref::<std::io::Error>()?;
        Errno::from_io_error(error)
    });
    match code {
        Some(Errno::LOOP) => LINK.into(),
        Some(Errno::NOTDIR) => ODD.into(),
        Some(Errno::ACCESS | Errno::PERM) => "Your user may not read this.".into(),
        Some(_) => "This could not be read.".into(),
        None => match error.downcast_ref::<super::Refused>() {
            Some(super::Refused(_, message)) => (*message).into(),
            None => error.to_string(),
        },
    }
}

// ---- the text of a file

const FENCE: &str = "---";

/// Reads a file. `at` stands in for dates that it does not have.
fn parse(text: &str, at: i64) -> Result<Note> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut note = Note::new(at);
    let mut body = text;
    if text.lines().next().map(str::trim_end) == Some(FENCE) {
        let closed = text.lines().skip(1).any(|line| line.trim_end() == FENCE);
        ensure!(closed, "The front matter has no closing {FENCE}.");
        let mut lines = text.split_inclusive('\n');
        let mut read = lines.next().map_or(0, str::len);
        let (mut created, mut updated) = (None, None);
        for (number, line) in (2..).zip(lines) {
            read += line.len();
            let line = line.trim_end();
            if line == FENCE {
                break;
            }
            let field = line
                .split_once(':')
                .filter(|_| !line.starts_with([' ', '\t', '-', '#']));
            let Some((key, value)) = field else {
                // More of a field that Fern does not know, a comment or an empty line.
                let more = line.is_empty() || line.starts_with([' ', '\t', '-', '#']);
                ensure!(more, "Line {number} is not a field with a value.");
                note.place.rest.push(line.to_owned());
                continue;
            };
            let value = plain(value);
            let flag = || match value.as_str() {
                "true" => Ok(true),
                "false" => Ok(false),
                _ => bail!("\"{key}\" must be true or false."),
            };
            match key {
                "id" => note.id = id(&value).unwrap_or(0),
                "created" => created = Some(moment(key, &value)?),
                "updated" => updated = Some(moment(key, &value)?),
                "author" => {
                    let author = named(&value)?;
                    ensure!(author.chars().count() <= AUTHOR, "\"author\" is too long.");
                    note.author = Some(author).filter(|name| !matches!(&**name, "" | "user"));
                }
                "always" => note.always = flag()?,
                "enabled" => note.enabled = flag()?,
                "learned" => note.learned = flag()?,
                "helpful" if matches!(&*value, "" | "null" | "~") => note.helpful = None,
                "helpful" => note.helpful = Some(flag()?),
                "stage" => {
                    ensure!(super::word(&value), "\"stage\" must be one word.");
                    note.stage = value;
                }
                _ => note.place.rest.push(line.to_owned()),
            }
        }
        note.at = created.or(updated).unwrap_or(at);
        note.edited = updated.filter(|updated| *updated != note.at);
        body = &text[read..];
    }
    note.place.body = body.trim().to_owned();
    note.text = one_line(body)?;
    check(&note.text)?;
    note.claims = super::claims::read(&note.text);
    Ok(note)
}

fn id(value: &str) -> Option<i64> {
    let digits = value.strip_prefix('n')?;
    let id = digits.parse().ok()?;
    (digits.bytes().all(|b| b.is_ascii_digit()) && (1..DERIVED * 2).contains(&id)).then_some(id)
}

/// A value without its quotes or the comment after it.
fn plain(value: &str) -> String {
    let value = value.trim();
    if value.starts_with('"')
        && let Some(Ok(text)) = serde_json::Deserializer::from_str(value)
            .into_iter::<String>()
            .next()
    {
        return text;
    }
    if let Some(rest) = value.strip_prefix('\'')
        && let Some((text, _)) = rest.rsplit_once('\'')
    {
        return text.replace("''", "'");
    }
    let end = value.find(" #").unwrap_or(value.len());
    value[..end].trim_end().to_owned()
}

fn quoted(value: &str) -> String {
    let simple = |c: char| c.is_alphanumeric() || " ._-/()·".contains(c);
    match value.starts_with(char::is_alphabetic) && value.chars().all(simple) {
        true => value.to_owned(),
        false => json!(value).to_string(),
    }
}

fn moment(key: &str, value: &str) -> Result<i64> {
    let time = DateTime::parse_from_rfc3339(value).map(|time| time.timestamp_millis());
    let day = || {
        let day = NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()?;
        Some(day.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis())
    };
    time.ok()
        .or_else(day)
        .with_context(|| format!("\"{key}\" must be a date, such as 2026-12-29T18:00:00Z."))
}

fn date(at: i64) -> String {
    let time = DateTime::from_timestamp_millis(at).unwrap_or_default();
    time.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

impl Note {
    /// The file as Fern writes it. What it does not know stays as somebody wrote it.
    fn file(&self) -> String {
        let mut text = format!(
            "{FENCE}\nid: {}\ncreated: {}\nupdated: {}\nauthor: {}\nalways: {}\nenabled: {}\nhelpful: {}\n",
            self.key(),
            date(self.at),
            date(self.changed()),
            quoted(self.author.as_deref().unwrap_or("user")),
            self.always,
            self.enabled,
            self.helpful.map_or("null".into(), |yes| yes.to_string()),
        );
        if self.learned {
            text += "learned: true\n";
        }
        if self.stage != "any" {
            text += &format!("stage: {}\n", self.stage);
        }
        for line in &self.place.rest {
            text += &format!("{line}\n");
        }
        // The text has only one line unless somebody wrote more by hand.
        let same = one_line(&self.place.body).is_ok_and(|body| body == self.text);
        let body = if same { &self.place.body } else { &self.text };
        text + &format!("{FENCE}\n\n{body}\n")
    }
}

#[test]
fn names_are_readable_and_stay_in_their_folder() {
    for (text, name) in [
        ("Don't use npm, use pnpm.", "dont-use-npm-use-pnpm"),
        ("../../etc/passwd", "etc-passwd"),
        ("/", "note"),
        ("README", "note"),
        ("Größe in 測試", "größe-in-測試"),
        ("..", "note"),
        ("a\0b\nc", "a-b-c"),
    ] {
        assert_eq!(slug(text), name, "{text}");
    }
    assert_eq!(slug(&"x".repeat(500)).chars().count(), NAME);
    assert!(slug(&"word ".repeat(100)).chars().count() < NAME);
}
