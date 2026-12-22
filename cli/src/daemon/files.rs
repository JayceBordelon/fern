//! One watch per checkout. Shared directories have one owner because filesystem
//! events do not identify the process that wrote a file.
use super::*;
use notify::{
    EventKind, RecommendedWatcher, RecursiveMode, Watcher,
    event::{CreateKind, ModifyKind, RemoveKind},
};
use std::{
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex as Directory,
};
use tokio::{
    io::AsyncWriteExt,
    time::{Instant, timeout, timeout_at},
};

#[derive(Default)]
pub(super) struct Watches(Directory<HashMap<(String, PathBuf), RecommendedWatcher>>);

impl Watches {
    pub(super) fn close(&self, run: &str) {
        self.0.lock().unwrap().retain(|(r, _), _| r != run);
    }
}

fn generated(path: &Path) -> bool {
    path.components().any(|part| {
        matches!(
            part.as_os_str().to_str(),
            Some(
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
        )
    })
}

type Changes = HashMap<PathBuf, (&'static str, i64)>;
type Change = (PathBuf, &'static str, i64);

fn merge(changes: &mut Changes, (path, kind, at): Change) {
    let kind = match (changes.get(&path).map(|c| c.0), kind) {
        (Some("create"), "change") => "create",
        (Some("delete"), "create") => "change",
        _ => kind,
    };
    changes.insert(path, (kind, at));
}

// Ask Git once per burst. NUL separators keep arbitrary filenames intact,
// and Git applies nested ignores, exceptions and tracked-file rules.
async fn filter_ignored(root: &Path, changes: &mut Changes) -> std::io::Result<()> {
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
    for path in changes.keys() {
        input.extend_from_slice(path.as_os_str().as_bytes());
        input.push(0);
    }
    let mut stdin = git.stdin.take().unwrap();
    let (_, out) = tokio::try_join!(
        async move { stdin.write_all(&input).await },
        git.wait_with_output()
    )?;
    if out.status.success() {
        for path in out.stdout.split(|&b| b == 0) {
            changes.remove(Path::new(std::ffi::OsStr::from_bytes(path)));
        }
    }
    Ok(())
}

fn action(kind: EventKind, path: &Path) -> Option<&'static str> {
    match kind {
        EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder) => None,
        EventKind::Create(_) => Some("create"),
        EventKind::Remove(_) => Some("delete"),
        EventKind::Modify(ModifyKind::Name(_)) => match path.symlink_metadata() {
            Ok(m) if m.is_dir() => None,
            Ok(_) => Some("create"),
            Err(_) => Some("delete"),
        },
        EventKind::Modify(_) if path.symlink_metadata().is_ok_and(|m| !m.is_dir()) => {
            Some("change")
        }
        _ => None,
    }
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
        let state = crate::state_dir().canonicalize().ok();
        let runs = crate::workspace::root()?.join("runs");
        let repo = root
            .ancestors()
            .any(|p| p.join(".git").exists())
            .then(|| root.clone());
        let (send, mut receive) = tokio::sync::mpsc::channel(4096);
        let (run, author) = (run.to_owned(), author.to_owned());
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                let Ok(event) = event else {
                    eprintln!("fern: file watcher lost events");
                    return;
                };
                for path in event.paths {
                    let Ok(relative) = path.strip_prefix(&root) else {
                        continue;
                    };
                    if relative.as_os_str().is_empty()
                        || generated(relative)
                        || (runs.starts_with(&root) && path.starts_with(&runs))
                        || state
                            .as_ref()
                            .is_some_and(|s| s.starts_with(&root) && path.starts_with(s))
                    {
                        continue;
                    }
                    let Some(kind) = action(event.kind, &path) else {
                        continue;
                    };
                    if send
                        .try_send((relative.to_owned(), kind, now_ms()))
                        .is_err()
                    {
                        eprintln!("fern: file watcher queue full");
                        break;
                    }
                }
            })?;
        watcher.watch(&key.1, RecursiveMode::Recursive)?;
        watches.insert(key, watcher);
        let app = Arc::downgrade(self);
        tokio::spawn(async move {
            // FSEvents can repeat the create flag on later writes. Remember
            // only newly created paths until deletion or watch teardown.
            let mut created = HashSet::new();
            while let Some(first) = receive.recv().await {
                // A fixed window also flushes during continuous writes.
                let until = Instant::now() + Duration::from_millis(150);
                let mut changes = Changes::new();
                merge(&mut changes, first);
                while changes.len() < 256
                    && Instant::now() < until
                    && let Ok(Some(change)) = timeout_at(until, receive.recv()).await
                {
                    merge(&mut changes, change);
                }
                if let Some(root) = &repo {
                    // Missing or stalled Git must not halt the file record.
                    let _ =
                        timeout(Duration::from_secs(1), filter_ignored(root, &mut changes)).await;
                }
                if changes.is_empty() {
                    continue;
                }
                let Some(app) = app.upgrade() else { break };
                let mut ordered: Vec<_> = changes.into_iter().collect();
                ordered.sort_by_key(|(_, (_, at))| *at);
                let batch = ordered
                    .into_iter()
                    .map(|(path, (kind, at))| {
                        let kind = match kind {
                            "create" if !created.insert(path.clone()) => "change",
                            "delete" => {
                                created.remove(&path);
                                "delete"
                            }
                            _ => kind,
                        };
                        json!({"file":{"run_id":run,"agent_id":author,"path":path.to_string_lossy(),
                        "kind":kind,"ts_ms":at}})
                    })
                    .collect();
                if let Err(e) = app.record(|_| Ok(batch)).await {
                    eprintln!("fern: cannot record file changes: {e}");
                }
            }
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;

    #[test]
    fn generated_directories_and_bursts_are_scoped_to_path_components() {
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
        assert!(!generated(Path::new("src/build.rs")));
        let mut changes = Changes::new();
        merge(&mut changes, ("a".into(), "create", 1));
        for at in 2..100 {
            merge(&mut changes, ("a".into(), "change", at));
        }
        merge(&mut changes, ("b".into(), "change", 3));
        merge(&mut changes, ("b".into(), "delete", 4));
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[Path::new("a")], ("create", 99));
        assert_eq!(changes[Path::new("b")], ("delete", 4));
        merge(&mut changes, ("b".into(), "create", 5));
        assert_eq!(changes[Path::new("b")], ("change", 5));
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
        let mut changes = Changes::new();
        for name in [
            "src/new\nfile.out",
            "name with spaces.log",
            "keep.log",
            "tracked.log",
        ] {
            merge(&mut changes, (name.into(), "change", 1));
        }
        filter_ignored(root, &mut changes).await?;
        assert_eq!(changes.len(), 2);
        assert!(changes.contains_key(Path::new("keep.log")));
        assert!(changes.contains_key(Path::new("tracked.log")));
        Ok(())
    }

    #[tokio::test]
    async fn global_replay_skips_files_unless_requested_and_keeps_later_messages() -> Result<()> {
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
        for files in [false, true] {
            let mut query = Params::from([("snapshot".into(), "1".into())]);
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
        tokio::time::timeout(Duration::from_secs(5), async {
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
        let query = Params::from([("run".into(), "run".into())]);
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
}
