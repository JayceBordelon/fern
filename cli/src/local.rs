//! Private local IPC. The loopback telemetry API never serves notes or chat history.
use crate::{
    VERSION,
    daemon::{Connection, Daemon},
    state_dir,
    store::tasks::Task,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::Semaphore,
    time::timeout,
};

pub const PROTOCOL: u64 = 1;
const MAX_REQUEST: usize = 64 * 1024;
const MAX_REPLY: usize = 4 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);
/// A session request can carry images, and an answer a long turn.
const MAX_SESSION: usize = 64 * 1024 * 1024;

pub fn workspace_id(path: &Path) -> Result<String> {
    ensure!(path.is_absolute() && path.is_dir(), "Choose a workspace.");
    let root = path.canonicalize()?;
    let stat = root.metadata()?;
    let mut hash = Sha256::new();
    hash.update(root.as_os_str().as_encoded_bytes());
    hash.update(stat.dev().to_be_bytes());
    hash.update(stat.ino().to_be_bytes());
    Ok(format!("ws-{:x}", hash.finalize()))
}

fn path_for(home: &Path) -> PathBuf {
    home.join("ipc").join("desktop.sock")
}

fn check_owner(path: &Path, socket: bool) -> Result<()> {
    let meta = path.symlink_metadata()?;
    // SAFETY: geteuid has no arguments and does not borrow process data.
    ensure!(
        meta.uid() == unsafe { libc::geteuid() }
            && meta.mode() & 0o077 == 0
            && if socket {
                meta.file_type().is_socket()
            } else {
                meta.is_dir()
            },
        "Heldout's local endpoint needs private owner-only permissions."
    );
    Ok(())
}

fn private_dir(home: &Path) -> Result<PathBuf> {
    let dir = home.join("ipc");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    check_owner(&dir, false)?;
    Ok(dir)
}

/// The telemetry exporter only speaks HTTP. Its key never authorizes a native request.
pub(crate) fn telemetry_key() -> Result<String> {
    use std::io::Write;
    let dir = private_dir(&state_dir())?;
    let path = dir.join("telemetry");
    if !path.try_exists()? {
        let mut file = tempfile::NamedTempFile::new_in(&dir)?;
        write!(file, "{}", uuid::Uuid::new_v4().simple())?;
        if let Err(error) = file.persist_noclobber(&path)
            && error.error.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(error.into());
        }
    }
    let meta = path.symlink_metadata()?;
    // SAFETY: geteuid reads the effective user ID.
    ensure!(
        meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0,
        "Heldout's telemetry key must be private."
    );
    Ok(uuid::Uuid::parse_str(&fs::read_to_string(path)?)?
        .simple()
        .to_string())
}

pub(crate) fn listen(home: &Path) -> Result<UnixListener> {
    private_dir(home)?;
    bind(path_for(home))
}

pub(crate) fn listen_api(home: &Path) -> Result<UnixListener> {
    bind(private_dir(home)?.join("api.sock"))
}

/// HTTP framing over the owner's socket. The URL supplies only the host header and route.
pub fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .unix_socket(state_dir().join("ipc/api.sock"))
        .build()
        .expect("Heldout local client")
}

fn bind(path: PathBuf) -> Result<UnixListener> {
    // The daemon holds the lock of this home, so whoever left this socket is gone.
    if path.symlink_metadata().is_ok() {
        check_owner(&path, true)?;
        fs::remove_file(&path)?;
    }
    let socket = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    Ok(socket)
}

async fn read(stream: &mut (impl AsyncRead + Unpin), limit: usize) -> Result<Value> {
    let len = stream.read_u32().await? as usize;
    ensure!(len <= limit, "Local message is too large.");
    let mut bytes = vec![0; len];
    stream.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}
async fn write(stream: &mut (impl AsyncWrite + Unpin), value: &Value, limit: usize) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() <= limit, "Local message is too large.");
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn peer_pid(io: &UnixStream) -> Result<i32> {
    use std::os::fd::AsRawFd;
    // Ask for the connecting process, even if it has a delegated effective PID.
    let mut pid: libc::pid_t = 0;
    let mut len = size_of_val(&pid) as libc::socklen_t;
    // SAFETY: the socket remains open and the output buffer has the declared size.
    let rc = unsafe {
        libc::getsockopt(
            io.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&raw mut pid).cast(),
            &mut len,
        )
    };
    ensure!(rc == 0 && pid > 0, "Could not identify the local process.");
    Ok(pid)
}

#[cfg(target_os = "linux")]
fn peer_pid(io: &UnixStream) -> Result<i32> {
    // Tokio obtains SO_PEERCRED on Linux.
    io.peer_cred()?
        .pid()
        .ok_or_else(|| anyhow::anyhow!("Could not identify the local process."))
}

/// What stays of a connection after its first request.
enum Peer {
    Done,
    Lead {
        _connection: Arc<Connection>,
    },
    /// An agent asks for the session, so it gets an error in place of the conversation.
    Session {
        agent: bool,
        /// The process that asks.
        pid: Option<i32>,
    },
}

/// The app's own program. A command of the user is worth as much as a shell without a sandbox, so
/// nothing else may ask for one. Its place decides, because the builds have no signature of a
/// developer: beside this daemon, or where a Mac keeps its apps.
fn is_app(program: &Path) -> bool {
    const APP: &str = "heldout-desktop";
    let own = std::env::current_exe().and_then(|heldout| heldout.canonicalize());
    if own.is_ok_and(|heldout| program == heldout.with_file_name(APP)) {
        return true;
    }
    let home = std::env::home_dir().unwrap_or_default();
    cfg!(target_os = "macos")
        && program.ends_with(Path::new("Contents/MacOS").join(APP))
        && (program.starts_with("/Applications") || program.starts_with(home.join("Applications")))
}

/// Whether only the window of the app may make this request. That is a command, and also a draft that
/// Enter would turn into one.
fn starts_command(body: &Value) -> bool {
    let draft = body["text"]
        .as_str()
        .is_some_and(|text| text.starts_with('!'));
    body["op"] == "command" || body["op"] == "draft" && draft
}

/// The sandbox counts too, because an agent in one could start a copy of the app.
fn from_window(pid: Option<i32>) -> bool {
    use crate::process::{executable, sandboxed};
    pid.is_some_and(|pid| !sandboxed(pid) && executable(pid).is_some_and(|path| is_app(&path)))
}

async fn serve_one(app: &Arc<Daemon>, io: &mut UnixStream) -> Result<Peer> {
    let peer = io.peer_cred()?;
    // SAFETY: geteuid reads the effective process user without dereferencing pointers.
    ensure!(
        peer.uid() == unsafe { libc::geteuid() },
        "Wrong local user."
    );
    let mut request = read(io, MAX_REQUEST).await?;
    ensure!(request["v"] == PROTOCOL, "Invalid local protocol.");
    let fields = request
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("Invalid message."))?;
    fields.remove("v");
    let area = fields.remove("area").unwrap_or_default();
    if area != "health" {
        drop(app.restoring.read().await);
    }
    if area == "lead" {
        let run = request["run"].as_str().unwrap_or_default();
        let desktop = request["desktop"] == true;
        // The Orchestrator of a run that has tasks can come back, so that their results arrive.
        let signed_in = async {
            match desktop || !app.store.tasks(Some(run.into())).await?.is_empty() {
                true => Ok(()),
                false => crate::account::require().await,
            }
        };
        let lead = signed_in.await.and_then(|()| peer_pid(io));
        let lead = match lead.and_then(|pid| app.connect_lead(run, desktop, pid)) {
            Ok(lead) => lead,
            Err(error) => {
                write(io, &json!({"error":error.to_string()}), MAX_REPLY).await?;
                return Ok(Peer::Done);
            }
        };
        if let Some(cwd) = request["cwd"].as_str() {
            app.watch_lead(run, cwd, desktop).await;
        }
        write(
            io,
            &json!({"token":lead.secret,"instance":app.instance}),
            MAX_REPLY,
        )
        .await?;
        return Ok(Peer::Lead { _connection: lead });
    }
    // An agent can ask whether Heldout runs and which tasks there are, but not for their criteria.
    let open = area == "health" || area == "tasks" && request["agent"] == true;
    let agent = !open
        && peer_pid(io)
            .and_then(|pid| app.workers.runs(pid))
            .unwrap_or(true);
    if area == "session" {
        let pid = peer_pid(io).ok();
        return Ok(Peer::Session { agent, pid });
    }
    if agent {
        write(io, &json!({"ok":false}), MAX_REPLY).await?;
        return Ok(Peer::Done);
    }
    let result = match area.as_str() {
        Some("health") => Ok(json!({"heldout": VERSION, "protocol":PROTOCOL})),
        Some("files") => app.store.files(request).await,
        Some("tasks") => match request["run"].as_str() {
            Some(run) => {
                // One snapshot, one bounded frame per task. Only the final frame means success.
                let row = if request["agent"] == true {
                    Task::plain
                } else {
                    Task::wire
                };
                for task in app.store.tasks(Some(run.into())).await? {
                    write(io, &json!({"task":row(&task)}), MAX_REPLY).await?;
                }
                Ok(json!([]))
            }
            None => Err(anyhow::anyhow!("Name a run.")),
        },
        Some("worktrees") => Ok(app.worktrees(request["run"].as_str().unwrap_or_default())),
        Some("ledger") => app.store.ledger(request).await,
        Some("memory") => app.store.memory(request).await,
        Some("awake") => crate::awake::request(app, request).await,
        Some("results") => app.keep_results(request).await,
        _ => bail!("Unknown local request."),
    };
    // SQL errors and rejected payloads never cross into the webview.
    let reply = match result {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(_) => json!({"ok":false}),
    };
    write(io, &reply, MAX_REPLY).await?;
    Ok(Peer::Done)
}

/// Answers one request of the app, or sends it what happens until its window closes.
async fn serve_session(
    app: &Daemon,
    mut io: UnixStream,
    agent: bool,
    pid: Option<i32>,
) -> Result<()> {
    let body = timeout(TIMEOUT, read(&mut io, MAX_SESSION)).await??;
    if agent {
        let message = "An agent cannot open the conversation with the Orchestrator.";
        let reply = match body["op"] == "open" {
            true => json!({"type":"trouble","message":message,"offer":[]}),
            false => json!({"ok":false,"error":{"code":"agent","message":message}}),
        };
        return write(&mut io, &reply, MAX_SESSION).await;
    }
    if starts_command(&body) && !from_window(pid) {
        let message = "Only the window of the Heldout app can run a command, and this daemon belongs to another \
            copy of Heldout. Choose Stop Heldout in Settings, then Try again.";
        let reply = json!({"ok":false,"error":{"code":"window","message":message}});
        return write(&mut io, &reply, MAX_SESSION).await;
    }
    if body["op"] != "open" {
        let reply = match crate::session::call(app, body).await.context("stopping")? {
            Ok(data) => json!({"ok":true,"data":data}),
            Err(fault) => json!({"ok":false,"error":fault.wire()}),
        };
        return write(&mut io, &reply, MAX_SESSION).await;
    }
    let mut frames = app.session.open(body).await.context("stopping")?;
    let (mut closed, mut out) = io.into_split();
    loop {
        tokio::select! {
            frame = frames.recv() => match frame {
                Some(frame) => write(&mut out, &frame, MAX_SESSION).await?,
                None => return Ok(()),
            },
            _ = closed.read_u8() => return Ok(()),
        }
    }
}

pub(crate) async fn serve(listener: UnixListener, app: Arc<Daemon>) -> Result<()> {
    let slots = std::sync::Arc::new(Semaphore::new(24));
    loop {
        let permit = slots.clone().acquire_owned().await?;
        let Ok((mut io, _)) = listener.accept().await else {
            // Exhausted file descriptors can recover as pending clients disconnect.
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            continue;
        };
        let app = app.clone();
        tokio::spawn(async move {
            let connection = timeout(TIMEOUT, serve_one(&app, &mut io)).await;
            drop(permit);
            match connection {
                Ok(Ok(Peer::Lead { _connection })) => tokio::select! {
                    _ = io.read_u8() => {},
                    _ = app.stop.cancelled() => {},
                },
                Ok(Ok(Peer::Session { agent, pid })) => {
                    let _ = serve_session(&app, io, agent, pid).await;
                }
                _ => {}
            }
        });
    }
}

async fn connect(path: &Path) -> Result<UnixStream> {
    check_owner(path.parent().unwrap(), false)?;
    check_owner(path, true)?;
    Ok(UnixStream::connect(path).await?)
}

pub(crate) struct Registration {
    _connection: UnixStream,
    pub token: String,
    pub instance: String,
    pub desktop: bool,
}

pub(crate) async fn lead(run: &str, worker_cwd: Option<&str>) -> Result<Registration> {
    timeout(TIMEOUT, async {
        let cwd = match worker_cwd {
            Some(cwd) => PathBuf::from(cwd),
            None => std::env::current_dir()?,
        };
        let mut io = connect(&path_for(&state_dir())).await?;
        write(
            &mut io,
            &json!({"area":"lead","v":PROTOCOL,"run":run,"desktop":worker_cwd.is_some(),"cwd":cwd}),
            MAX_REQUEST,
        )
        .await?;
        let reply = read(&mut io, MAX_REPLY).await?;
        if let Some(reason) = reply["error"].as_str() {
            bail!("{reason}");
        }
        let token = reply["token"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Orchestrator registration failed."))?;
        let instance = reply["instance"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Missing daemon instance."))?;
        Ok(Registration {
            _connection: io,
            token: token.into(),
            instance: instance.into(),
            desktop: worker_cwd.is_some(),
        })
    })
    .await?
}

async fn exchange(path: &Path, value: &Value) -> Result<Value> {
    let mut io = connect(path).await?;
    write(&mut io, value, MAX_REQUEST).await?;
    let mut reply = read(&mut io, MAX_REPLY).await?;
    if value["area"] == "tasks" {
        let mut rows = Vec::new();
        while let Some(task) = reply.get_mut("task") {
            rows.push(task.take());
            reply = read(&mut io, MAX_REPLY).await?;
        }
        ensure!(reply["ok"] == true, "Heldout declined the task list.");
        return Ok(rows.into());
    }
    ensure!(
        reply["ok"] == true,
        "Heldout declined this local operation."
    );
    Ok(reply["data"].take())
}
pub async fn request(area: &str, mut body: Value) -> Result<Value> {
    ensure!(body.is_object(), "Invalid local operation.");
    body["area"] = area.into();
    body["v"] = PROTOCOL.into();
    timeout(TIMEOUT, exchange(&path_for(&state_dir()), &body)).await?
}
pub async fn ready() -> bool {
    request("health", json!({}))
        .await
        .is_ok_and(|v| v["protocol"] == PROTOCOL && v["heldout"] == VERSION)
}

/// The app's end of the session.
pub struct Session {
    socket: PathBuf,
}

/// What happens in the session, for one window. Dropping it closes the window.
pub struct Frames(UnixStream);

impl Frames {
    /// None once the daemon has gone away.
    pub async fn next(&mut self) -> Option<Value> {
        read(&mut self.0, MAX_SESSION).await.ok()
    }
}

impl Session {
    pub fn new(home: &Path) -> Self {
        Self {
            socket: path_for(home),
        }
    }

    async fn ask(&self, body: &Value) -> Result<UnixStream> {
        let mut io = connect(&self.socket).await?;
        let area = json!({"area":"session","v":PROTOCOL});
        write(&mut io, &area, MAX_REQUEST).await?;
        write(&mut io, body, MAX_SESSION).await?;
        Ok(io)
    }

    pub async fn open(&self, body: &Value) -> Result<Frames> {
        Ok(Frames(self.ask(body).await?))
    }

    /// Returns the daemon's answer. `offline` means that nobody gave one, so the request can be
    /// repeated. Every other code is a refusal.
    pub async fn call(&self, body: &Value) -> std::result::Result<Value, Value> {
        let answer = async { read(&mut self.ask(body).await?, MAX_SESSION).await };
        match timeout(Duration::from_secs(60), answer).await {
            Ok(Ok(mut reply)) if reply["ok"] == true => Ok(reply["data"].take()),
            Ok(Ok(mut reply)) => Err(reply["error"].take()),
            _ => Err(json!({"code":"offline","message":"The daemon did not answer."})),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    #[tokio::test]
    async fn tasks_span_multiple_local_replies() -> Result<()> {
        let home = tempfile::tempdir()?;
        let listener = listen(home.path())?;
        let store = Store::open(Path::new(":memory:")).await?;
        let tasks = (1..=300)
            .map(|position| Task {
                run: "r".into(),
                id: format!("t{position}"),
                position,
                brief: "x".repeat(15_000),
                ..Default::default()
            })
            .collect();
        store.write_with(vec![], tasks).await?;
        let server = tokio::spawn(serve(listener, fixture(store)));
        let request = json!({"area":"tasks","v":PROTOCOL,"run":"r","agent":true});
        let rows = exchange(&path_for(home.path()), &request).await?;
        assert_eq!(rows.as_array().unwrap().len(), 300);
        for i in 0..300 {
            assert_eq!(rows[i]["position"], i + 1);
            assert_eq!(rows[i]["brief"].as_str().unwrap().len(), 15000);
            assert!(rows[i].get("rubric").is_none());
        }
        server.abort();
        Ok(())
    }

    fn fixture(store: Store) -> Arc<Daemon> {
        Daemon::new(store, Default::default(), None)
    }
    #[tokio::test]
    async fn isolation_and_limits() -> Result<()> {
        let home = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        assert_ne!(workspace_id(home.path())?, workspace_id(other.path())?);
        let path = path_for(home.path());
        let listener = listen(home.path())?;
        let store = Store::open(Path::new(":memory:")).await?;
        let task = tokio::spawn(serve(listener, fixture(store)));
        let ping = json!({"area":"health","v":PROTOCOL});
        assert_eq!(exchange(&path, &ping).await?["heldout"], VERSION);
        assert!(exchange(&path_for(other.path()), &ping).await.is_err());
        assert!(
            exchange(&path, &json!({"area":"health","v":0}))
                .await
                .is_err()
        );
        assert!(
            exchange(&path, &json!({"bad":"x".repeat(MAX_REQUEST)}))
                .await
                .is_err()
        );
        task.abort();
        Ok(())
    }
    #[tokio::test]
    async fn watch_failure_reports_a_run_notice_and_keeps_registration() -> Result<()> {
        let home = tempfile::tempdir()?;
        let path = path_for(home.path());
        let store = Store::open(Path::new(":memory:")).await?;
        let app = fixture(store.clone());
        let task = tokio::spawn(serve(listen(home.path())?, app.clone()));
        let mut io = connect(&path).await?;
        // The watcher rejects the filesystem root before subscribing.
        let request = json!({"area":"lead","v":PROTOCOL,"run":"r","desktop":true,"cwd":"/"});
        write(&mut io, &request, MAX_REQUEST).await?;
        assert!(read(&mut io, MAX_REPLY).await?["token"].is_string());
        assert!(app.lead_connected("r"));
        let mut duplicate = connect(&path).await?;
        write(&mut duplicate, &request, MAX_REQUEST).await?;
        assert!(read(&mut duplicate, MAX_REPLY).await?["error"].is_string());
        let (notes, _) = store.pending_messages("r".into(), i64::MAX).await?;
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0]["kind"], "note");
        assert!(notes[0]["text"].as_str().unwrap().contains("File watching"));
        assert!(
            store
                .pending_messages("other".into(), i64::MAX)
                .await?
                .0
                .is_empty()
        );
        task.abort();
        store.close().await
    }

    #[tokio::test]
    async fn restart_replay_is_private_scoped_and_idempotent() -> Result<()> {
        let home = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let path = path_for(home.path());
        let db = home.path().join("heldout.db");
        let here = workspace_id(home.path())?;
        let there = workspace_id(other.path())?;
        let add = json!({"area":"ledger","v":PROTOCOL,"op":"append","workspace_id":here,
            "profile_id":"local","event_id":"fixture.1","source":"desktop","run_id":"r1",
            "agent_id":"driver","harness":"codex","model":"gpt-5.5","kind":"message.sent"});
        for first in [true, false] {
            let handle = Store::open(&db).await?;
            let task = tokio::spawn(serve(listen(home.path())?, fixture(handle.clone())));
            assert_eq!(exchange(&path, &add).await?["created"], first);
            let mut sensitive = add.clone();
            sensitive["prompt"] = "CANARY".into();
            assert!(exchange(&path, &sensitive).await.is_err());
            for (scope, n) in [(&here, 1), (&there, 0)] {
                let query = json!({"area":"ledger","v":PROTOCOL,"profile_id":"local",
                    "workspace_id":scope,"op":"search","query":"message"});
                let page = exchange(&path, &query).await?;
                assert_eq!(page["items"].as_array().unwrap().len(), n);
                assert!(!page.to_string().contains("CANARY"));
            }
            task.abort();
            let _ = task.await;
            handle.close().await?;
        }
        Ok(())
    }
    #[tokio::test]
    async fn explicit_notes_stay_local_across_restart_and_reset() -> Result<()> {
        let home = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let path = path_for(home.path());
        let db = home.path().join("heldout.db");
        let here = workspace_id(home.path())?;
        let there = workspace_id(other.path())?;
        let scope = |op: &str, workspace: &str| {
            json!({"area":"memory","v":PROTOCOL,
            "profile_id":"local","workspace_id":workspace,"op":op})
        };
        let handle = Store::open(&db).await?;
        let task = tokio::spawn(serve(listen(home.path())?, fixture(handle.clone())));
        let mut note = scope("save", &here);
        note["scope"] = "workspace".into();
        note["text"] = "Use pnpm for package installs.".into();
        note["always"] = true.into();
        assert!(exchange(&path, &note).await?["item"]["id"].is_string());
        assert_eq!(
            exchange(&path, &scope("list", &there)).await?["items"],
            json!([])
        );
        task.abort();
        let _ = task.await;
        handle.close().await?;
        let handle = Store::open(&db).await?;
        let task = tokio::spawn(serve(listen(home.path())?, fixture(handle.clone())));
        let mut lookup = scope("recall", &here);
        lookup["query"] = "install packages".into();
        lookup["stage"] = "chat".into();
        let notes = exchange(&path, &lookup).await?;
        assert_eq!(notes["items"][0]["text"], note["text"]);
        let mut history = scope("export", &here);
        history["area"] = "ledger".into();
        let events = exchange(&path, &history).await?;
        assert!(!events.to_string().contains("pnpm"));
        assert_eq!(events["items"][0]["kind"], "preference.save");
        let mut opt = scope("settings", &here);
        opt["learning"] = true.into();
        exchange(&path, &opt).await?;
        let mut vote = scope("impact_record", &here);
        vote["outcome"] = "used".into();
        vote["tokens"] = 18.into();
        let view = scope("impact", &here);
        exchange(&path, &vote).await?;
        assert_eq!(
            exchange(&path, &view).await?["weeks"][0]["estimated_added_tokens"],
            18
        );
        opt["learning"] = false.into();
        exchange(&path, &opt).await?;
        opt["learning"] = true.into();
        exchange(&path, &opt).await?;
        assert_eq!(exchange(&path, &view).await?["weeks"][0]["included"], 0);
        exchange(&path, &vote).await?;
        let mut reset = scope("reset", &here);
        reset["scope"] = "workspace".into();
        exchange(&path, &reset).await?;
        assert_eq!(exchange(&path, &view).await?["weeks"][0]["included"], 0);
        assert_eq!(exchange(&path, &lookup).await?["items"], json!([]));
        task.abort();
        let _ = task.await;
        handle.close().await
    }
    #[tokio::test]
    async fn refuse_symlinks() -> Result<()> {
        let home = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        std::os::unix::fs::symlink(other.path(), home.path().join("ipc"))?;
        assert!(listen(home.path()).is_err());
        Ok(())
    }
}
