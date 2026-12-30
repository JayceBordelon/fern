//! Local, workspace-bound Settings commands. Provider data is never used as a path.
use crate::{chat::ensure_service, paths::find};
use serde_json::{Value, json};
use std::path::PathBuf;
use tokio::io::AsyncWriteExt;

const UNAVAILABLE: &str = "Could not reach the local history of this project. Check the running Heldout version and home.";

fn scoped(workspace: PathBuf, body: &mut Value) -> Result<(), String> {
    if !body.is_object() {
        return Err("Invalid local request.".into());
    }
    body["workspace_id"] = heldout::local::workspace_id(&workspace)
        .map_err(|_| "Choose an existing project first.")?
        .into();
    // Local profiles are scoped to this OS user and HELDOUT_HOME, never to a remote login.
    body["profile_id"] = "local".into();
    Ok(())
}

#[tauri::command]
pub async fn local_data(
    workspace: PathBuf,
    area: String,
    mut body: Value,
) -> Result<Value, String> {
    let op = body["op"].as_str().unwrap_or_default().to_owned();
    if !matches!(
        (area.as_str(), op.as_str()),
        ("ledger", "search" | "export" | "delete")
            | (
                "memory",
                "list"
                    | "recall"
                    | "impact"
                    | "impact_record"
                    | "feedback"
                    | "save"
                    | "forget"
                    | "confirm"
                    | "reject"
                    | "settings"
                    | "reset"
            )
    ) {
        return Err("Unsupported local operation.".into());
    }
    if area == "memory" {
        // The notes of a repository also count in its worktrees, which only the folder tells.
        body["folder"] = workspace.to_str().into();
    }
    scoped(workspace, &mut body)?;
    if !heldout::local::ready().await && !ensure_service(&find()?).await? {
        return Err("Wait for agents to finish before updating the Heldout engine.".into());
    }
    if area == "ledger" && op == "export" {
        return export(body).await;
    }
    heldout::local::request(&area, body)
        .await
        .map_err(|_| UNAVAILABLE.into())
}

/// Shows the files of the notes, also when there is none yet.
#[tauri::command]
pub async fn open_notes() -> Result<(), String> {
    let folder = tokio::task::spawn_blocking(heldout::notes_folder).await;
    let folder = folder
        .ok()
        .and_then(Result::ok)
        .ok_or("Could not open the folder with the notes.")?;
    crate::chat::reference::reveal(folder, true).await
}

async fn export(body: Value) -> Result<Value, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Export event log")
        .set_file_name("heldout-activity.jsonl")
        .save_file()
        .await
    else {
        return Ok(json!({"cancelled":true}));
    };
    write(file.path().to_owned(), body).await
}

async fn write(path: PathBuf, body: Value) -> Result<Value, String> {
    let stream = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .await
        .map_err(|_| "Choose a new filename in a writable directory.")?;
    let result = fill(stream, body).await;
    if result.is_err() {
        // Without the part of a file, the same name works for the next try.
        let _ = tokio::fs::remove_file(&path).await;
    }
    result
}

async fn fill(mut stream: tokio::fs::File, mut body: Value) -> Result<Value, String> {
    let mut count = 0_u64;
    let mut after = 0_i64;
    loop {
        body["after"] = after.into();
        body["limit"] = 100.into();
        let data = heldout::local::request("ledger", body.clone())
            .await
            .map_err(|_| UNAVAILABLE)?;
        let rows = data["items"]
            .as_array()
            .or_else(|| data.as_array())
            .ok_or("Unexpected export response.")?;
        if rows.is_empty() {
            break;
        }
        let prev = after;
        for row in rows {
            stream
                .write_all(format!("{row}\n").as_bytes())
                .await
                .map_err(|_| "Export incomplete. Check available space.")?;
            after = after.max(row["seq"].as_i64().unwrap_or(0));
            count += 1;
        }
        if after == prev {
            return Err("Export stopped because the cursor did not advance.".into());
        }
    }
    // A write ends in the background. Only a flush reports the error of the last one.
    stream
        .flush()
        .await
        .map_err(|_| "Export incomplete. Check available space.")?;
    stream
        .sync_all()
        .await
        .map_err(|_| "Export incomplete. Check available space.")?;
    Ok(json!({"count":count}))
}

#[tauri::command]
pub async fn discover_connections(workspace: PathBuf, harness: String) -> Result<Value, String> {
    if !workspace.is_absolute()
        || !workspace.is_dir()
        || !matches!(harness.as_str(), "claude" | "agy" | "codex")
    {
        return Err("Choose a project and a supported client.".into());
    }
    let root = workspace
        .canonicalize()
        .map_err(|_| "Cannot open this project.")?;
    let tools = find()?;
    if harness == "codex" {
        return heldout::lead::inventory::discover(&tools, &root).await;
    }
    heldout::connections::discover_in(&tools.path, &harness, &root, tools.exe(&harness))
        .await
        .map_err(|_| "Client inventory unavailable.".into())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use heldout::{local::workspace_id, store::Store};
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
        path::Path,
        process::Command,
        sync::{Arc, Mutex},
    };
    use tokio::{
        io::AsyncReadExt,
        net::{UnixListener, UnixStream},
    };

    const UNSUPPORTED: &str = "Unsupported local operation.";
    const NO_FOLDER: &str = "Choose an existing project first.";

    /// The folder of Heldout comes from the environment. So the test runs once more, in a process
    /// with a folder of its own, no program to find and ports that nobody may take.
    pub fn own_process(test: &str) -> Option<PathBuf> {
        if std::env::var_os("TEST_HELDOUT_HISTORY").is_some() {
            heldout::configure_ports().unwrap();
            return Some(heldout::state_dir());
        }
        let home = tempfile::tempdir().unwrap();
        let run = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test])
            .env("TEST_HELDOUT_HISTORY", "1")
            .envs(["HOME", "PATH", "HELDOUT_HOME"].map(|name| (name, home.path())))
            .envs([("HELDOUT_HTTP_PORT", "1"), ("HELDOUT_OTLP_PORT", "2")])
            .output()
            .unwrap();
        let said = [run.stdout, run.stderr].concat();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&said));
        None
    }

    async fn answer(
        mut io: UnixStream,
        reply: impl AsyncFnOnce(Value) -> Option<Value>,
    ) -> std::io::Result<()> {
        let mut bytes = vec![0; io.read_u32().await? as usize];
        io.read_exact(&mut bytes).await?;
        let request: Value = serde_json::from_slice(&bytes)?;
        let reply = match request["area"].as_str() {
            Some("health") => {
                let protocol = heldout::local::PROTOCOL;
                Some(json!({"ok":true,"data":{"heldout":heldout::VERSION,"protocol":protocol}}))
            }
            _ => reply(request).await,
        };
        // Without a reply the connection just ends, as when the daemon stops.
        if let Some(reply) = reply {
            let bytes = serde_json::to_vec(&reply)?;
            io.write_u32(bytes.len() as u32).await?;
            io.write_all(&bytes).await?;
        }
        Ok(())
    }

    fn listen(home: &Path) -> UnixListener {
        let dir = home.join("ipc");
        if !dir.exists() {
            fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        }
        let path = dir.join("desktop.sock");
        let _ = fs::remove_file(&path);
        let socket = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        socket
    }

    /// Answers as the daemon does, from this store. Returns the operations it was asked for.
    fn daemon(home: &Path, store: Arc<Store>) -> Arc<Mutex<Vec<String>>> {
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let (socket, seen) = (listen(home), asked.clone());
        tokio::spawn(async move {
            while let Ok((io, _)) = socket.accept().await {
                let reply = async |mut request: Value| {
                    let fields = request.as_object_mut().unwrap();
                    fields.remove("v");
                    let area = fields.remove("area").unwrap();
                    let area = area.as_str().unwrap();
                    let op = request["op"].as_str().unwrap_or_default();
                    seen.lock().unwrap().push(format!("{area} {op}"));
                    let result = match area {
                        "ledger" => store.ledger(request).await,
                        _ => store.memory(request).await,
                    };
                    Some(match result {
                        Ok(data) => json!({"ok":true,"data":data}),
                        Err(_) => json!({"ok":false}),
                    })
                };
                let _ = answer(io, reply).await;
            }
        });
        asked
    }

    /// Two folders with these numbers of events, and the store that holds them.
    async fn history(home: &Path, counts: [usize; 2]) -> ([PathBuf; 2], Arc<Store>) {
        let folders = ["here", "there"].map(|name| home.join(name));
        let store = Store::open(&home.join("heldout.db")).await.unwrap();
        for (folder, count) in folders.iter().zip(counts) {
            fs::create_dir(folder).unwrap();
            let id = workspace_id(folder).unwrap();
            for n in 0..count {
                let event = json!({"op":"append","workspace_id":id,"profile_id":"local",
                    "event_id":format!("e{n}"),"source":"desktop","kind":"session.opened"});
                store.ledger(event).await.unwrap();
            }
        }
        (folders, Arc::new(store))
    }

    #[tokio::test]
    async fn settings_reach_only_the_open_folder_and_the_operations_they_offer() {
        let Some(home) = own_process(
            "history::tests::settings_reach_only_the_open_folder_and_the_operations_they_offer",
        ) else {
            return;
        };
        let ([here, there], store) = history(&home, [2, 3]).await;
        let asked = daemon(&home, store);
        let file = home.join("heldout.db");
        let refused: &[(&str, &Path, &str, Value, &str)] = &[
            ("no operation", &here, "ledger", json!({}), UNSUPPORTED),
            (
                "writing events",
                &here,
                "ledger",
                json!({"op":"append"}),
                UNSUPPORTED,
            ),
            (
                "another area's operation",
                &here,
                "memory",
                json!({"op":"export"}),
                UNSUPPORTED,
            ),
            (
                "another area",
                &here,
                "tasks",
                json!({"op":"list"}),
                UNSUPPORTED,
            ),
            ("no object", &here, "ledger", json!("search"), UNSUPPORTED),
            (
                "a missing folder",
                &home.join("none"),
                "ledger",
                json!({"op":"delete"}),
                NO_FOLDER,
            ),
            (
                "a relative folder",
                Path::new("."),
                "ledger",
                json!({"op":"delete"}),
                NO_FOLDER,
            ),
            ("a file", &file, "ledger", json!({"op":"delete"}), NO_FOLDER),
        ];
        let mut failed = Vec::new();
        for (name, folder, area, body, wanted) in refused {
            let got = local_data(folder.into(), (*area).into(), body.clone()).await;
            if got != Err((*wanted).to_owned()) {
                failed.push(format!("{name}: expected {wanted:?}, got {got:?}"));
            }
        }
        if !asked.lock().unwrap().is_empty() {
            failed.push(format!("refused, but the daemon was asked: {asked:?}"));
        }
        // A page names its own folder and profile. Only the folder that is open counts.
        let forged = |op: &str| {
            let there = workspace_id(&there).unwrap();
            json!({"op":op,"workspace_id":there,"profile_id":"someone"})
        };
        let left = async |folder: &PathBuf| {
            let found = local_data(folder.clone(), "ledger".into(), forged("search")).await;
            found.unwrap()["items"].as_array().unwrap().len()
        };
        let mut check = |name: &str, wanted: Value, got: Value| {
            if got != wanted {
                failed.push(format!("{name}: expected {wanted}, got {got}"));
            }
        };
        check("a search", json!(2), left(&here).await.into());
        let erased = local_data(here.clone(), "ledger".into(), forged("delete")).await;
        check("erasing", json!({"deleted":2}), erased.unwrap());
        check("after erasing", json!(0), left(&here).await.into());
        check("the other folder", json!(3), left(&there).await.into());
        let mut note = forged("save");
        note["scope"] = "workspace".into();
        note["text"] = "Use pnpm.".into();
        local_data(here.clone(), "memory".into(), note)
            .await
            .unwrap();
        for (folder, wanted) in [(here.clone(), 1), (there.clone(), 0)] {
            let notes = local_data(folder, "memory".into(), forged("list")).await;
            let count = notes.unwrap()["items"].as_array().unwrap().len();
            check("notes", json!(wanted), count.into());
        }
        // The store refuses a field it does not know. The window learns no more than that.
        let mut unknown = forged("search");
        unknown["path"] = "/".into();
        let declined = local_data(here.clone(), "ledger".into(), unknown).await;
        check("declined", UNAVAILABLE.into(), declined.unwrap_err().into());
        asked.lock().unwrap().clear();
        let offered = [
            "list",
            "recall",
            "impact",
            "impact_record",
            "feedback",
            "save",
            "forget",
            "confirm",
            "reject",
            "settings",
            "reset",
        ];
        for op in offered {
            // Most of them need more than this. Here only their way to the daemon counts.
            let _ = local_data(here.clone(), "memory".into(), forged(op)).await;
        }
        let offered = offered.map(|op| format!("memory {op}"));
        check("offered", json!(offered), json!(*asked.lock().unwrap()));
        assert!(failed.is_empty(), "history.rs\n{}", failed.join("\n"));
    }

    #[tokio::test]
    async fn an_export_holds_every_event_of_the_folder_in_order() {
        let Some(home) =
            own_process("history::tests::an_export_holds_every_event_of_the_folder_in_order")
        else {
            return;
        };
        // Heldout asks for 100 events at a time.
        let ([here, there], store) = history(&home, [230, 1]).await;
        daemon(&home, store);
        for (folder, count) in [(here, 230), (there, 1), (home.clone(), 0)] {
            let path = home.join(format!("{count}.jsonl"));
            let mut body = json!({"op":"export"});
            scoped(folder, &mut body).unwrap();
            assert_eq!(write(path.clone(), body).await, Ok(json!({"count":count})));
            let text = fs::read_to_string(&path).unwrap();
            let events: Vec<Value> = text
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let ids: Vec<_> = events
                .iter()
                .map(|event| event["event_id"].clone())
                .collect();
            let wanted: Vec<_> = (0..count).map(|n| json!(format!("e{n}"))).collect();
            assert_eq!(ids, wanted, "history.rs, {count} events");
            assert!(text.is_empty() || text.ends_with('\n'));
            let mode = path.metadata().unwrap().mode() & 0o777;
            assert_eq!(mode, 0o600, "history.rs, {count} events: who may read them");
        }
    }

    /// What the daemon says to each request for a page. After the last one it is gone.
    async fn export_of(home: &Path, path: &Path, pages: Vec<Value>) -> Result<Value, String> {
        let socket = listen(home);
        let task = tokio::spawn(async move {
            for page in pages {
                let (io, _) = socket.accept().await.unwrap();
                let reply = async |_| Some(json!({"ok":true,"data":page}));
                answer(io, reply).await.unwrap();
            }
        });
        let result = write(path.to_owned(), json!({"op":"export"})).await;
        task.abort();
        result
    }

    #[tokio::test]
    async fn an_export_that_fails_says_so_and_harms_no_other_file() {
        let Some(home) =
            own_process("history::tests::an_export_that_fails_says_so_and_harms_no_other_file")
        else {
            return;
        };
        const NAME: &str = "Choose a new filename in a writable directory.";
        const SPACE: &str = "Export incomplete. Check available space.";
        const CURSOR: &str = "Export stopped because the cursor did not advance.";
        let page = |first: usize| -> Value {
            let rows = first..first + 100;
            rows.map(|seq| json!({"seq":seq,"event_id":format!("e{seq}")}))
                .collect()
        };
        let all: String = [page(1), page(101)]
            .iter()
            .flat_map(|page| page.as_array().unwrap())
            .map(|row| format!("{row}\n"))
            .collect();
        fs::write(home.join("mine.txt"), "mine").unwrap();
        fs::DirBuilder::new()
            .mode(0o500)
            .create(home.join("closed"))
            .unwrap();
        let cases = [
            ("an existing file", "mine.txt", vec![page(1)], NAME),
            ("a closed folder", "closed/new", vec![page(1)], NAME),
            ("a missing folder", "none/new", vec![page(1)], NAME),
            ("no daemon", "a", vec![], UNAVAILABLE),
            (
                "a daemon that stops halfway",
                "b",
                vec![page(1)],
                UNAVAILABLE,
            ),
            (
                "the same page again",
                "c",
                vec![page(1), page(1), json!([])],
                CURSOR,
            ),
            (
                "an answer without events",
                "d",
                vec![page(1), json!({})],
                "Unexpected export response.",
            ),
            (
                "a full disk",
                "full",
                vec![page(1), page(101), json!([])],
                SPACE,
            ),
            (
                "a disk full at the last event",
                "last",
                vec![page(1), page(101), json!([])],
                SPACE,
            ),
        ];
        let mut failed = Vec::new();
        for (name, file, pages, wanted) in cases {
            let path = home.join(file);
            // No file may grow further than this, which a program sees like a full disk.
            let room = match file {
                "full" => all.len() / 4,
                "last" => all.len() - 1,
                _ => all.len(),
            };
            let limit = FileLimit::new(room as u64);
            let got = export_of(&home, &path, pages).await;
            drop(limit);
            if got != Err(wanted.to_owned()) {
                failed.push(format!("{name}: expected {wanted:?}, got {got:?}"));
            }
            if file != "mine.txt" && path.exists() {
                failed.push(format!("{name}: left its file behind"));
            }
            let again = export_of(&home, &path, vec![page(1), json!([])]).await;
            if wanted != NAME && again != Ok(json!({"count":100})) {
                failed.push(format!("{name}: the same name again: {again:?}"));
            }
        }
        let mine = fs::read_to_string(home.join("mine.txt")).unwrap();
        if mine != "mine" {
            failed.push(format!(
                "the existing file: expected \"mine\", got {mine:?}"
            ));
        }
        assert!(failed.is_empty(), "history.rs\n{}", failed.join("\n"));
    }

    /// The largest size of a file in this process, until it is dropped.
    struct FileLimit(libc::rlimit);

    impl FileLimit {
        fn new(bytes: u64) -> Self {
            let mut old = std::mem::MaybeUninit::uninit();
            // SAFETY: getrlimit fills the value on success. Ignoring the signal turns a write
            // over the limit into an error. This process runs one test.
            let old = unsafe {
                libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
                assert_eq!(libc::getrlimit(libc::RLIMIT_FSIZE, old.as_mut_ptr()), 0);
                old.assume_init()
            };
            Self::set(&libc::rlimit {
                rlim_cur: bytes,
                ..old
            });
            Self(old)
        }

        fn set(limit: &libc::rlimit) {
            // SAFETY: setrlimit only reads the value.
            assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, limit) }, 0);
        }
    }

    impl Drop for FileLimit {
        fn drop(&mut self) {
            Self::set(&self.0);
        }
    }

    #[tokio::test]
    async fn connections_are_only_looked_up_in_a_folder_for_a_known_client() {
        let Some(home) = own_process(
            "history::tests::connections_are_only_looked_up_in_a_folder_for_a_known_client",
        ) else {
            return;
        };
        fs::write(home.join("file"), "").unwrap();
        for (folder, client) in [
            (home.join("none"), "claude"),
            (home.join("file"), "claude"),
            (PathBuf::from("."), "claude"),
            (home.clone(), "gemini"),
            (home.clone(), ""),
        ] {
            let result = discover_connections(folder.clone(), client.into()).await;
            assert_eq!(
                result,
                Err("Choose a project and a supported client.".into()),
                "history.rs, {client:?} in {folder:?}"
            );
        }
    }
}
