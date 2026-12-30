//! One watch per checkout. Shared directories have one owner because filesystem
//! events do not identify the process that wrote a file.
//!
//! Events only say where to look. The recorder compares those paths with the files it last saw, so
//! repeated flags, short-lived files and lost events cannot produce a wrong or missing row.
use super::*;
use notify::{
    EventKind, RecommendedWatcher, RecursiveMode, Watcher,
    event::{CreateKind, ModifyKind},
};
use std::{
    collections::BTreeSet,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex as Directory,
};
use tokio::{
    io::AsyncWriteExt,
    time::{sleep, timeout},
};

/// Above this many waiting paths the whole workspace is compared instead.
const MAX_PATHS: usize = if cfg!(test) { 2_000 } else { 50_000 };
/// The most files of one workspace to remember.
const MAX_FILES: usize = 200_000;
/// Rows stored in one transaction, so a burst never holds up other writers.
const PAGE: usize = 256;

#[derive(Default)]
pub(super) struct Watches(Directory<HashMap<(String, PathBuf), Watch>>);

struct Watch {
    _watcher: RecommendedWatcher,
    recorder: tokio::task::JoinHandle<()>,
}

impl Watches {
    pub(super) fn close(&self, run: &str) {
        self.0.lock().unwrap().retain(|(r, _), _| r != run);
    }
    /// What happens in the folder of a finished agent is not its work.
    pub(super) fn leave(&self, dir: &Path) {
        self.0.lock().unwrap().retain(|(_, root), watch| {
            if root != dir {
                return true;
            }
            // Dropping the watcher alone would still flush a pending scan after removal.
            watch.recorder.abort();
            false
        });
    }
}

/// Build output, caches and the random directory names of `mktemp` and similar tools.
fn generated(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str().to_str().unwrap_or_default();
        let random = |prefix: &str, len: std::ops::RangeInclusive<usize>| {
            name.strip_prefix(prefix).is_some_and(|rest| {
                len.contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric())
            })
        };
        random(".tmp", 6..=6)
            || random("tmp.", 6..=12)
            || matches!(
                name,
                ".git"
                    | "target"
                    | "node_modules"
                    | ".venv"
                    | "venv"
                    | "__pycache__"
                    | "dist"
                    | "build"
                    | ".next"
                    | ".turbo"
                    | ".cache"
                    | "coverage"
            )
    })
}

/// The watched directory without what never belongs in the record.
struct Scope {
    root: PathBuf,
    runs: PathBuf,
    state: Option<PathBuf>,
}

impl Scope {
    fn relative<'a>(&self, path: &'a Path) -> Option<&'a Path> {
        let relative = path.strip_prefix(&self.root).ok()?;
        let inside = |dir: &Path| dir.starts_with(&self.root) && path.starts_with(dir);
        (!relative.as_os_str().is_empty()
            && !generated(relative)
            && !inside(&self.runs)
            && !self.state.as_deref().is_some_and(inside))
        .then_some(relative)
    }
}

/// What to look at again.
#[derive(Default)]
struct Dirty {
    paths: HashMap<PathBuf, Hint>,
    /// Events were lost, so only a full comparison is safe.
    rescan: bool,
}

#[derive(Clone, Copy, Default)]
struct Hint {
    at: i64,
    created: bool,
    /// The path itself came or went, so a directory there needs a look inside.
    moved: bool,
}

impl Dirty {
    fn add(&mut self, path: &Path, hint: Hint) {
        if self.rescan {
            return;
        }
        if self.paths.len() >= MAX_PATHS {
            self.lost();
            return;
        }
        let known = self.paths.entry(path.to_owned()).or_default();
        known.at = hint.at;
        known.created |= hint.created;
        known.moved |= hint.moved;
    }

    fn lost(&mut self) {
        self.paths = HashMap::new();
        self.rescan = true;
    }
}

/// Changes whenever a file is written, replaced or gets another mode.
#[derive(Clone, Copy, Default, PartialEq)]
struct Stamp {
    changed: (i64, i64),
    size: u64,
    file: u64,
    mode: u32,
}

impl Stamp {
    fn of(meta: &std::fs::Metadata) -> Self {
        Self {
            changed: (meta.mtime(), meta.mtime_nsec()),
            size: meta.size(),
            file: meta.ino(),
            mode: meta.mode(),
        }
    }
}

/// The files of a workspace as last recorded. Paths sort by component, so a directory's files are
/// next to each other.
struct Tree {
    scope: Scope,
    files: BTreeMap<PathBuf, Stamp>,
    /// Every file that was there at the start is known.
    complete: bool,
    /// Nothing was compared yet, so a file could go before the first look at it.
    fresh: bool,
}

struct Change {
    path: PathBuf,
    kind: &'static str,
    at: i64,
    now: Option<Stamp>,
}

impl Tree {
    /// `since` is when the watch began. What happened after it also has an event waiting, which
    /// must not look like old news: a new file is left out and a changed one never matches.
    fn load(scope: Scope, since: i64) -> Self {
        let mut tree = Self {
            scope,
            files: BTreeMap::new(),
            complete: true,
            fresh: true,
        };
        let (files, complete) = tree.walk(&tree.scope.root);
        tree.complete = complete;
        // File times can trail the clock by one kernel tick.
        let since = since - 10;
        let ms = |time: std::time::SystemTime| {
            time.duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |age| age.as_millis() as i64)
        };
        tree.files = files
            .into_iter()
            .filter(|(_, meta)| meta.created().map_or(0, ms) < since)
            .map(
                |(path, meta)| match meta.ctime() * 1000 + meta.ctime_nsec() / 1_000_000 {
                    changed if changed < since => (path, Stamp::of(&meta)),
                    _ => (path, Stamp::default()),
                },
            )
            .collect();
        tree
    }

    fn walk(&self, dir: &Path) -> (Vec<(PathBuf, std::fs::Metadata)>, bool) {
        let (mut files, mut dirs) = (Vec::new(), vec![dir.to_owned()]);
        let mut seen = 0;
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                seen += 1;
                if seen > MAX_FILES {
                    return (files, false);
                }
                let path = entry.path();
                let Some(relative) = self.scope.relative(&path) else {
                    continue;
                };
                match entry.metadata() {
                    Ok(meta) if meta.is_dir() => dirs.push(path),
                    Ok(meta) => files.push((relative.to_owned(), meta)),
                    Err(_) => {}
                }
            }
        }
        (files, true)
    }

    fn compare(&self, dirty: Dirty) -> Vec<Change> {
        let mut changes = Vec::new();
        if dirty.rescan {
            let at = now_ms();
            let hint = Hint {
                at,
                ..Default::default()
            };
            self.inside(Path::new(""), hint, &mut changes);
            return changes;
        }
        let mut paths: Vec<_> = dirty.paths.into_iter().collect();
        paths.sort_by(|a, b| a.0.cmp(&b.0));
        let mut covered: Option<PathBuf> = None;
        for (path, hint) in paths {
            if covered.as_ref().is_some_and(|dir| path.starts_with(dir)) {
                continue;
            }
            let meta = self.scope.root.join(&path).symlink_metadata().ok();
            let dir = meta.as_ref().is_some_and(|m| m.is_dir());
            if dir && !hint.moved {
                continue;
            }
            // A directory that is gone took its files with it.
            let was_dir = !self.files.contains_key(&path)
                && self.below(&path).next().is_some_and(|(p, _)| *p != path);
            if dir || was_dir {
                self.inside(&path, hint, &mut changes);
                covered = Some(path);
            } else {
                self.one(path, meta.as_ref().map(Stamp::of), hint, &mut changes);
            }
        }
        changes.sort_by_key(|change| change.at);
        changes
    }

    fn below<'a>(&'a self, dir: &'a Path) -> impl Iterator<Item = (&'a PathBuf, &'a Stamp)> {
        self.files
            .range(dir.to_owned()..)
            .take_while(move |(path, _)| path.starts_with(dir))
    }

    fn inside(&self, dir: &Path, hint: Hint, changes: &mut Vec<Change>) {
        let (files, whole) = self.walk(&self.scope.root.join(dir));
        let mut left: BTreeSet<_> = self.below(dir).map(|(path, _)| path.clone()).collect();
        for (path, meta) in files {
            left.remove(&path);
            self.one(path, Some(Stamp::of(&meta)), hint, changes);
        }
        for path in left {
            // An unfinished walk proves nothing about the files it did not reach.
            if whole || self.scope.root.join(&path).symlink_metadata().is_err() {
                self.one(path, None, hint, changes);
            }
        }
    }

    fn one(&self, path: PathBuf, now: Option<Stamp>, hint: Hint, changes: &mut Vec<Change>) {
        let kind = match (self.files.get(&path), now) {
            (Some(old), Some(new)) if *old == new => return,
            (Some(_), Some(_)) => "change",
            (None, Some(_)) if self.complete || hint.created => "create",
            (None, Some(_)) => "change",
            (Some(_), None) => "delete",
            // It came and went between two looks.
            (None, None) if (self.complete && !self.fresh) || hint.created => return,
            (None, None) => "delete",
        };
        changes.push(Change {
            path,
            kind,
            at: hint.at,
            now,
        });
    }

    fn apply(&mut self, changes: &[Change]) {
        for change in changes {
            match change.now {
                Some(stamp) => self.files.insert(change.path.clone(), stamp),
                None => self.files.remove(&change.path),
            };
        }
    }
}

/// The paths Git ignores in the repository at `root`. NUL separators keep arbitrary filenames
/// intact, and Git applies nested ignores, exceptions and tracked-file rules.
async fn ignored(root: &Path, paths: &[&Path]) -> std::io::Result<HashSet<PathBuf>> {
    let mut git = tokio::process::Command::new("git")
        .args([
            "-c",
            "core.fsmonitor=false",
            "check-ignore",
            "-z",
            "--stdin",
        ])
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path.as_os_str().as_bytes());
        input.push(0);
    }
    let mut stdin = git.stdin.take().unwrap();
    let (_, out) = tokio::try_join!(
        async move { stdin.write_all(&input).await },
        git.wait_with_output()
    )?;
    Ok(match out.status.success() {
        true => out
            .stdout
            .split(|&b| b == 0)
            .filter(|path| !path.is_empty())
            .map(|path| PathBuf::from(std::ffi::OsStr::from_bytes(path)))
            .collect(),
        false => HashSet::new(),
    })
}

/// Drops what Git ignores, in the workspace's own repository and in any checkout inside it. Looked
/// up for every burst, because an agent can create or clone a repository at any time.
async fn filter_ignored(root: &Path, changes: &mut Vec<Change>) {
    let mut repos: HashMap<&Path, bool> = HashMap::new();
    let mut groups: BTreeMap<&Path, Vec<&Path>> = BTreeMap::new();
    let whole = root.ancestors().any(|dir| dir.join(".git").exists());
    for change in changes.iter() {
        for dir in change.path.ancestors().skip(1) {
            let top = dir.as_os_str().is_empty();
            if (top && whole)
                || (!top
                    && *repos
                        .entry(dir)
                        .or_insert_with(|| root.join(dir).join(".git").exists()))
            {
                let path = change.path.strip_prefix(dir).unwrap();
                groups.entry(dir).or_default().push(path);
            }
        }
    }
    let mut skip = HashSet::new();
    for (dir, paths) in groups {
        // Missing or stalled Git must not halt the file record.
        if let Ok(Ok(found)) =
            timeout(Duration::from_secs(10), ignored(&root.join(dir), &paths)).await
        {
            skip.extend(found.into_iter().map(|path| dir.join(path)));
        }
    }
    changes.retain(|change| !skip.contains(&change.path));
}

fn hint(kind: EventKind) -> Option<Hint> {
    let created = matches!(kind, EventKind::Create(_));
    let moved = created
        || matches!(
            kind,
            EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
        );
    let known = moved || matches!(kind, EventKind::Modify(_) | EventKind::Any);
    known.then(|| Hint {
        at: now_ms(),
        created: created && kind != EventKind::Create(CreateKind::Folder),
        moved,
    })
}

impl Daemon {
    pub(crate) fn watch_files(self: &App, run: &str, author: &str, cwd: &Path) -> Result<()> {
        let root = cwd.canonicalize()?;
        ensure!(
            root.parent().is_some() && root.is_dir(),
            "Choose a workspace directory."
        );
        let key = (run.to_owned(), root.clone());
        let mut watches = self.files.0.lock().unwrap();
        if watches.contains_key(&key) {
            return Ok(());
        }
        let scope = || -> Result<Scope> {
            Ok(Scope {
                root: root.clone(),
                runs: crate::workspace::root()?.join("runs"),
                state: crate::state_dir().canonicalize().ok(),
            })
        };
        let (seen, dirty) = (scope()?, Arc::new(Directory::new(Dirty::default())));
        // The set above holds the events. This only wakes the recorder, and closes with the watch.
        let (wake, woken) = tokio::sync::mpsc::channel(1);
        let found = dirty.clone();
        let since = now_ms();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                match event {
                    Ok(event) if !event.need_rescan() => {
                        let Some(hint) = hint(event.kind) else {
                            return;
                        };
                        let mut paths = event
                            .paths
                            .iter()
                            .filter_map(|path| seen.relative(path))
                            .peekable();
                        if paths.peek().is_none() {
                            return;
                        }
                        let mut found = found.lock().unwrap();
                        paths.for_each(|path| found.add(path, hint));
                    }
                    _ => found.lock().unwrap().lost(),
                }
                let _ = wake.try_send(());
            })?;
        watcher.watch(&key.1, RecursiveMode::Recursive)?;
        let recorder = Recorder {
            app: Arc::downgrade(self),
            run: run.to_owned(),
            author: author.to_owned(),
            dirty,
        };
        let recorder = tokio::spawn(recorder.run(scope()?, since, woken));
        watches.insert(
            key,
            Watch {
                _watcher: watcher,
                recorder,
            },
        );
        Ok(())
    }
}

struct Recorder {
    app: std::sync::Weak<Daemon>,
    run: String,
    author: String,
    dirty: Arc<Directory<Dirty>>,
}

impl Recorder {
    async fn run(self, scope: Scope, since: i64, mut woken: tokio::sync::mpsc::Receiver<()>) {
        let root = scope.root.clone();
        let load = tokio::task::spawn_blocking(move || Tree::load(scope, since));
        let Ok(mut tree) = load.await else { return };
        let mut pause = Duration::from_millis(150);
        let mut open = true;
        while open {
            open = woken.recv().await.is_some();
            // A fixed window also flushes during continuous writes.
            if open {
                sleep(pause).await;
            }
            let dirty = std::mem::take(&mut *self.dirty.lock().unwrap());
            if dirty.rescan {
                eprintln!("heldout: file events were lost, so the workspace is compared again");
            }
            let busy = dirty.rescan || dirty.paths.len() > PAGE;
            pause = Duration::from_millis(if busy { 1000 } else { 150 });
            let Ok((back, mut changes)) = tokio::task::spawn_blocking(move || {
                let changes = tree.compare(dirty);
                tree.fresh = false;
                (tree, changes)
            })
            .await
            else {
                return;
            };
            tree = back;
            filter_ignored(&root, &mut changes).await;
            for page in changes.chunks(PAGE) {
                let Some(app) = self.app.upgrade() else {
                    return;
                };
                let rows: Vec<_> = page
                    .iter()
                    .map(|change| {
                        json!({"file":{"run_id":self.run,"agent_id":self.author,
                            "path":change.path.to_string_lossy(),"kind":change.kind,"ts_ms":change.at}})
                    })
                    .collect();
                if let Err(e) = app.persist(|| app.record(|_| Ok(rows.clone()))).await {
                    eprintln!("heldout: cannot record file changes: {e}");
                    // What was not stored is still different at the next comparison.
                    self.dirty.lock().unwrap().lost();
                    break;
                }
                tree.apply(page);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;

    #[test]
    fn generated_directories_are_whole_path_components() {
        for dir in [
            ".git",
            "target",
            "node_modules",
            ".venv",
            "venv",
            "__pycache__",
            "dist",
            "build",
            ".next",
            ".turbo",
            ".cache",
            "coverage",
        ] {
            assert!(generated(Path::new(&format!("project/{dir}/output"))));
        }
        for temporary in ["t/.tmpA1b2C3/x", "tmp.Ab12Cd34Ef/x"] {
            assert!(generated(Path::new(temporary)));
        }
        for kept in [
            "src/build.rs",
            ".tmpl/page",
            "tmp.rs",
            "tmp/notes",
            ".tmp-keep/x",
        ] {
            assert!(!generated(Path::new(kept)), "{kept}");
        }
    }

    #[tokio::test]
    async fn git_ignores_respect_exceptions_tracked_files_and_unusual_names() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .current_dir(root)
                .args(args)
                .status()
        };
        assert!(git(&["init", "-q"])?.success());
        std::fs::write(root.join("tracked.log"), "")?;
        assert!(git(&["add", "tracked.log"])?.success());
        std::fs::write(root.join(".gitignore"), "*.log\n!keep.log\n")?;
        std::fs::create_dir(root.join("src"))?;
        std::fs::write(root.join("src/.gitignore"), "*.out\n")?;
        let mut changes: Vec<_> = [
            "src/new\nfile.out",
            "name with spaces.log",
            "keep.log",
            "tracked.log",
        ]
        .into_iter()
        .map(|name| Change {
            path: name.into(),
            kind: "change",
            at: 1,
            now: None,
        })
        .collect();
        filter_ignored(root, &mut changes).await;
        let left: Vec<_> = changes.iter().map(|c| c.path.to_str().unwrap()).collect();
        assert_eq!(left, ["keep.log", "tracked.log"]);
        Ok(())
    }

    #[tokio::test]
    async fn a_replay_skips_files_unless_requested_and_keeps_later_messages() -> Result<()> {
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let mut rows: Vec<_> = (0..513)
            .map(|i| {
                json!({"file":{"run_id":"r","agent_id":"w1",
            "path":format!("src/{i}"),"kind":"change","ts_ms":i}})
            })
            .collect();
        rows.push(messages::message("r", "w1", "lead", "note", "done"));
        app.record(|_| Ok(rows)).await?;
        for (run, files) in [(false, false), (false, true), (true, false), (true, true)] {
            let mut query = Params::from([("snapshot".into(), "1".into())]);
            if run {
                query.insert("run".into(), "r".into());
            }
            if files {
                query.insert("files".into(), "1".into());
            }
            let mut lines = stream(State(app.clone()), Query(query))
                .await
                .unwrap()
                .into_body()
                .into_data_stream();
            let (mut count, mut notes) = (0, 0);
            while let Some(bytes) = lines.next().await {
                let row: Value = serde_json::from_slice(&bytes?)?;
                if row["snapshot"] == "end" {
                    break;
                }
                if row.get("file").is_some() {
                    count += 1;
                }
                if row.get("msg").is_some() {
                    notes += 1;
                }
            }
            assert_eq!(count, if files { 513 } else { 0 });
            assert_eq!(notes, 1);
        }
        Ok(())
    }

    async fn next(lines: &mut axum::body::BodyDataStream, kind: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(bytes) = lines.next().await {
                let Ok(row) = serde_json::from_slice::<Value>(&bytes.unwrap()) else {
                    continue;
                };
                if row["file"]["kind"] == kind {
                    return row["file"].clone();
                }
            }
            panic!("stream ended");
        })
        .await
        .expect("missing file change")
    }

    #[tokio::test]
    async fn native_file_events_are_scoped_relative_replayed_and_detached() -> Result<()> {
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        std::fs::create_dir(root.join("src"))?;
        std::fs::create_dir(root.join(".git"))?;
        let name = root.join("src/file.txt");
        app.watch_files("run", "w2", root)?;
        let query = Params::from([("run".into(), "run".into()), ("files".into(), "1".into())]);
        let mut live = stream(State(app.clone()), Query(query.clone()))
            .await
            .unwrap()
            .into_body()
            .into_data_stream();
        std::fs::write(root.join(".git/index"), "ignored")?;
        std::fs::write(&name, "first")?;
        let created = next(&mut live, "create").await;
        assert_eq!(created["path"], "src/file.txt");
        assert_eq!(created["agent_id"], "w2");
        std::fs::write(&name, "second")?;
        let changed = next(&mut live, "change").await;
        std::fs::remove_file(name)?;
        let deleted = next(&mut live, "delete").await;
        assert!(deleted["seq"].as_i64() > changed["seq"].as_i64());
        let mut replay = stream(State(app.clone()), Query(query))
            .await
            .unwrap()
            .into_body()
            .into_data_stream();
        assert_eq!(next(&mut replay, "create").await, created);
        let files = app
            .store
            .files(json!({"run":"run","agent":"w2","after":created["seq"]}))
            .await?;
        assert_eq!(files.as_array().unwrap().last(), Some(&deleted));
        assert!(!files.to_string().contains("second"));
        assert!(!files.to_string().contains(".git"));
        for req in [json!({"run":"other"}), json!({"run":"run","agent":"w3"})] {
            assert_eq!(app.store.files(req).await?, json!([]));
        }
        app.cleanup_disconnected_run("run");
        assert!(app.files.0.lock().unwrap().is_empty());
        Ok(())
    }

    fn git(root: &Path, args: &[&str]) {
        let done = std::process::Command::new("git")
            .current_dir(root)
            .args(args)
            .status()
            .unwrap();
        assert!(done.success(), "git {args:?}");
    }

    /// Watches `root` and returns once the files that are there are known.
    async fn watched(root: &Path) -> Result<App> {
        let store = Store::open(":memory:".as_ref()).await?;
        let app = Daemon::new(store, HashMap::new(), None);
        // File times are too coarse to tell what was there from what is new within a tick.
        tokio::time::sleep(Duration::from_millis(50)).await;
        app.watch_files("run", "w1", root)?;
        std::fs::write(root.join(READY), "x")?;
        rows_after(&app, READY, 0).await;
        Ok(app)
    }

    #[tokio::test]
    async fn file_history_expires_after_one_day() -> Result<()> {
        let store = Store::open(":memory:".as_ref()).await?;
        let day = crate::store::RETENTION_MS;
        let rows = [day-1,day,day+1].map(|at| json!({"file":{"run_id":"r","agent_id":"w1","path":"a","kind":"change","ts_ms":at}}));
        store.write(rows.into()).await?;
        store.prune(day * 2, vec![]).await?;
        assert_eq!(
            store
                .files(json!({"run":"r"}))
                .await?
                .as_array()
                .unwrap()
                .len(),
            2
        );
        Ok(())
    }

    #[tokio::test]
    async fn releasing_a_finished_folder_stops_recording_before_removal() -> Result<()> {
        use crate::workspace::Crew;
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let app = Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            HashMap::new(),
            None,
        );
        app.watch_files("run", "w1", &root)?;
        let _guard = app.free("run", "w1", &root).await?;
        assert!(app.files.0.lock().unwrap().is_empty());
        Ok(())
    }

    const READY: &str = "ready";

    #[test]
    fn a_file_that_goes_before_the_first_look_is_still_a_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let scope = Scope {
            root: dir.path().to_owned(),
            runs: "/elsewhere".into(),
            state: None,
        };
        let mut tree = Tree::load(scope, now_ms());
        let gone = |created| {
            let hint = Hint {
                at: 1,
                created,
                moved: true,
            };
            Dirty {
                paths: HashMap::from([(PathBuf::from("old"), hint)]),
                rescan: false,
            }
        };
        let changes = tree.compare(gone(false));
        assert_eq!(changes[0].kind, "delete");
        assert!(tree.compare(gone(true)).is_empty(), "it only came and went");
        tree.fresh = false;
        assert!(tree.compare(gone(false)).is_empty());
    }

    /// Every row so far, as (path, kind), once `path` and at least `count` files have been recorded.
    /// A busy macOS reports files late and out of order, so the newest one alone proves nothing.
    async fn rows_after(app: &App, path: &str, count: usize) -> Vec<(String, String)> {
        let (mut rows, mut after) = (Vec::new(), json!(0));
        for _ in 0..600 {
            loop {
                let page = app
                    .store
                    .files(json!({"run":"run","after":after}))
                    .await
                    .unwrap();
                let page = page.as_array().unwrap();
                let Some(last) = page.last() else { break };
                after = last["seq"].clone();
                rows.extend(page.iter().map(|row| {
                    let field = |key: &str| row[key].as_str().unwrap().to_owned();
                    (field("path"), field("kind"))
                }));
            }
            let found = rows.iter().any(|(p, _)| p == path);
            rows.retain(|(p, _)| p != READY);
            if found && rows.len() >= count {
                rows.sort();
                return rows;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        rows.truncate(20);
        panic!("{path} and {count} files were never recorded: {rows:?}");
    }

    #[tokio::test]
    async fn ignore_rules_apply_when_a_workspace_becomes_a_repository_later() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let app = watched(&root).await?;
        git(&root, &["init", "-q"]);
        std::fs::write(root.join(".git/info/exclude"), "/t\n")?;
        std::fs::create_dir_all(root.join("repo/logs"))?;
        git(&root.join("repo"), &["init", "-q"]);
        std::fs::write(root.join("repo/.git/info/exclude"), "/logs\n")?;
        std::fs::create_dir(root.join("t"))?;
        for n in 0..50 {
            std::fs::write(root.join(format!("t/{n}")), "x")?;
            std::fs::write(root.join(format!("repo/logs/{n}")), "x")?;
        }
        std::fs::write(root.join("kept"), "x")?;
        tokio::time::sleep(Duration::from_millis(500)).await;
        std::fs::write(root.join("last"), "x")?;
        let rows = rows_after(&app, "last", 2).await;
        let create = |path: &str| (path.to_owned(), "create".to_owned());
        assert_eq!(rows, [create("kept"), create("last")]);
        Ok(())
    }

    #[tokio::test]
    async fn short_lived_files_leave_no_trace_and_older_files_keep_their_deletion() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        std::fs::write(root.join("old"), "x")?;
        let app = watched(&root).await?;
        std::fs::remove_file(root.join("old"))?;
        for n in 0..50 {
            let path = root.join(format!("scratch-{n}"));
            std::fs::write(&path, "x")?;
            std::fs::remove_file(path)?;
        }
        std::fs::create_dir(root.join(".tmpA1b2C3"))?;
        std::fs::write(root.join(".tmpA1b2C3/file"), "x")?;
        tokio::time::sleep(Duration::from_millis(500)).await;
        std::fs::write(root.join("last"), "x")?;
        let rows = rows_after(&app, "last", 2).await;
        let row = |path: &str, kind: &str| (path.to_owned(), kind.to_owned());
        assert_eq!(rows, [row("last", "create"), row("old", "delete")]);
        Ok(())
    }

    #[tokio::test]
    async fn a_burst_larger_than_any_buffer_loses_nothing() -> Result<()> {
        // Linux keeps up to 16,384 events. On a Mac the buffer to exceed is `MAX_PATHS`, and writing
        // files takes most of this test.
        const FILES: usize = if cfg!(target_os = "linux") {
            12_000
        } else {
            3 * MAX_PATHS
        };
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        git(&root, &["init", "-q"]);
        std::fs::create_dir(root.join("src"))?;
        let app = watched(&root).await?;
        let files = root.clone();
        tokio::task::spawn_blocking(move || {
            for n in 0..FILES {
                std::fs::write(files.join(format!("src/{n}")), "x").unwrap();
            }
        })
        .await?;
        tokio::time::sleep(Duration::from_secs(2)).await;
        std::fs::write(root.join("last"), "x")?;
        let rows = rows_after(&app, "last", FILES + 1).await;
        // A file seen before its first write has a change after its creation.
        let (created, later): (Vec<_>, Vec<_>) = rows.iter().partition(|row| row.1 == "create");
        let files: HashSet<_> = created.iter().map(|(path, _)| path).collect();
        assert_eq!((created.len(), files.len()), (FILES + 1, FILES + 1));
        assert!(later.len() < 10 && later.iter().all(|(_, kind)| kind == "change"));
        Ok(())
    }

    #[tokio::test]
    async fn a_moved_directory_records_the_files_inside_it() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        std::fs::create_dir_all(root.join("a/deep"))?;
        std::fs::write(root.join("a/one"), "x")?;
        std::fs::write(root.join("a/deep/two"), "x")?;
        let app = watched(&root).await?;
        std::fs::rename(root.join("a"), root.join("b"))?;
        tokio::time::sleep(Duration::from_millis(500)).await;
        std::fs::write(root.join("last"), "x")?;
        let rows = rows_after(&app, "last", 5).await;
        let row = |path: &str, kind: &str| (path.to_owned(), kind.to_owned());
        assert_eq!(
            rows,
            [
                row("a/deep/two", "delete"),
                row("a/one", "delete"),
                row("b/deep/two", "create"),
                row("b/one", "create"),
                row("last", "create"),
            ]
        );
        Ok(())
    }

    /// What one agent did to the real ledger on 2026-12-22: a plain copy that became a repository
    /// later, with test runs in an ignored folder of its own. Prints the cost.
    #[tokio::test]
    #[ignore = "a measurement"]
    async fn measure_a_noisy_workspace() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let database = tempfile::tempdir()?;
        let store = Store::open(&database.path().join("heldout.db")).await?;
        let app = Daemon::new(store, HashMap::new(), None);
        app.watch_files("run", "w1", &root)?;
        git(&root, &["init", "-q"]);
        std::fs::write(root.join(".git/info/exclude"), "/t\n")?;
        // SAFETY: getrusage fills the zeroed structure.
        let cpu = || unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            libc::getrusage(libc::RUSAGE_SELF, &mut usage);
            let ms = |t: libc::timeval| t.tv_sec as f64 * 1000. + t.tv_usec as f64 / 1000.;
            ms(usage.ru_utime) + ms(usage.ru_stime)
        };
        let before = cpu();
        let files = root.clone();
        // A separate process makes the changes, so only the daemon's own time is counted.
        let script = "for r in 1 2 3 4 5 6; do d=t/.tmpAbCd0$r; mkdir -p $d; \
            i=0; while [ $i -lt 4000 ]; do : > $d/$i; i=$((i+1)); done; rm -r $d; done; \
            i=0; while [ $i -lt 200 ]; do echo x > real-$i; i=$((i+1)); done";
        let done = tokio::process::Command::new("/bin/sh")
            .args(["-c", script])
            .current_dir(files)
            .status()
            .await?;
        assert!(done.success());
        tokio::time::sleep(Duration::from_secs(8)).await;
        std::fs::write(root.join("last"), "x")?;
        let rows = rows_after(&app, "last", 201).await;
        let real: HashSet<_> = rows
            .iter()
            .filter(|(p, _)| p.starts_with("real-"))
            .collect();
        println!(
            "rows {} real {} of 200, cpu {:.0} ms, database {} KB",
            rows.len(),
            real.len(),
            cpu() - before,
            app.store.db_size().await? / 1024
        );
        Ok(())
    }
}
