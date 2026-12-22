//! One watch per checkout. Shared directories have one owner because filesystem
//! events do not identify the process that wrote a file.
use super::*;
use notify::{
    EventKind, RecommendedWatcher, RecursiveMode, Watcher,
    event::{CreateKind, ModifyKind, RemoveKind},
};
use std::{
    path::{Path, PathBuf},
    sync::Mutex as Directory,
};

#[derive(Default)]
pub(super) struct Watches(Directory<HashMap<(String, PathBuf), RecommendedWatcher>>);

impl Watches {
    pub(super) fn close(&self, run: &str) {
        self.0.lock().unwrap().retain(|(r, _), _| r != run);
    }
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
        let (send, mut receive) = tokio::sync::mpsc::channel(4096);
        let (run, author) = (run.to_owned(), author.to_owned());
        let mut watcher = notify::recommended_watcher(
            move |event: notify::Result<notify::Event>| {
                let Ok(event) = event else {
                    eprintln!("fern: file watcher lost events");
                    return;
                };
                for path in event.paths {
                    let Ok(relative) = path.strip_prefix(&root) else {
                        continue;
                    };
                    if relative.as_os_str().is_empty()
                        || relative.components().any(|p| {
                            matches!(
                                p.as_os_str().to_str(),
                                Some(".git" | "target" | "node_modules")
                            )
                        })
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
                    let row = json!({"file":{"run_id":run,"agent_id":author,"path":relative.to_string_lossy(),
                    "kind":kind,"ts_ms":now_ms()}});
                    if send.try_send(row).is_err() {
                        eprintln!("fern: file watcher queue full");
                        break;
                    }
                }
            },
        )?;
        watcher.watch(&key.1, RecursiveMode::Recursive)?;
        watches.insert(key, watcher);
        let app = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let mut batch = Vec::new();
                if receive.recv_many(&mut batch, 256).await == 0 {
                    break;
                }
                let Some(app) = app.upgrade() else { break };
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
