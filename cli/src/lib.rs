use std::{path::PathBuf, sync::OnceLock};

// First, so that every module prints through it.
#[macro_use]
pub mod output;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

struct Ports {
    http: u16,
    logs: u16,
    daemon_url: String,
    otlp_url: String,
}

static PORTS: OnceLock<Ports> = OnceLock::new();

fn ports() -> &'static Ports {
    PORTS.get_or_init(|| Ports::new(4319, 4318))
}

impl Ports {
    fn new(http: u16, logs: u16) -> Self {
        Self {
            http,
            logs,
            daemon_url: format!("http://127.0.0.1:{http}"),
            otlp_url: format!("http://127.0.0.1:{logs}"),
        }
    }
}

/// Override only the port numbers. A local client must never send data off loopback.
pub fn configure_ports() -> anyhow::Result<()> {
    let port = |name: &str, default| -> anyhow::Result<u16> {
        match std::env::var(name) {
            Ok(value) => value
                .parse::<std::num::NonZeroU16>()
                .map(u16::from)
                .map_err(|_| anyhow::anyhow!("Invalid port in {name}.")),
            Err(std::env::VarError::NotPresent) => Ok(default),
            Err(e) => Err(e.into()),
        }
    };
    let http = port("HELDOUT_HTTP_PORT", 4319)?;
    let logs = port("HELDOUT_OTLP_PORT", 4318)?;
    anyhow::ensure!(http != logs, "Heldout's HTTP and OTLP ports must differ.");
    anyhow::ensure!(
        PORTS.set(Ports::new(http, logs)).is_ok(),
        "Heldout ports already configured."
    );
    Ok(())
}

pub fn daemon_url() -> &'static str {
    &ports().daemon_url
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Locks a file that stays where it is, or gives up after `limit` because another process holds it.
/// The kernel unlocks it when the process that locked it ends, however it ends, and programs that this
/// one starts do not inherit it.
pub(crate) async fn lock_file(
    path: &std::path::Path,
    limit: std::time::Duration,
) -> std::io::Result<Option<std::fs::File>> {
    use std::{fs::TryLockError, os::unix::fs::OpenOptionsExt};
    let lock = std::fs::File::options()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    let free = async {
        loop {
            match lock.try_lock() {
                Ok(()) => return Ok(()),
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Error(error)) => return Err(error),
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    };
    match tokio::time::timeout(limit, free).await {
        Ok(locked) => locked.map(|()| Some(lock)),
        Err(_) => Ok(None),
    }
}

/// The number of something only the user can answer. None is ever given twice, also not after a
/// restart, so a late answer finds nothing. A page reads numbers this small exactly.
pub(crate) fn request_number() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
    static NEXT: OnceLock<AtomicU64> = OnceLock::new();
    let first = || AtomicU64::new(uuid::Uuid::new_v4().as_u64_pair().0 >> 12);
    NEXT.get_or_init(first).fetch_add(1, SeqCst)
}

/// The day a moment falls on where this computer is. Later days have higher numbers.
pub(crate) fn local_day(ms: i64) -> i32 {
    use chrono::{Datelike, TimeZone};
    chrono::Local
        .timestamp_millis_opt(ms)
        .single()
        .map_or(0, |time| time.num_days_from_ce())
}
pub fn config_dir() -> PathBuf {
    dir("XDG_CONFIG_HOME", ".config")
}
pub fn state_dir() -> PathBuf {
    dir("XDG_STATE_HOME", ".local/state")
}
/// Where the notes are that every model shares.
pub fn memory_dir() -> PathBuf {
    #[cfg(test)]
    return state_dir().join("memory");
    #[cfg(not(test))]
    env("HELDOUT_MEMORY")
        .or_else(|| Some(env("HELDOUT_HOME")?.join("memory")))
        .unwrap_or_else(|| home().join(".heldout/memory"))
}
/// The same folder, made when there is none yet.
pub fn notes_folder() -> anyhow::Result<PathBuf> {
    let dir = memory_dir();
    memory::folder(&dir)?;
    Ok(dir)
}
#[cfg(test)]
fn dir(_: &str, _: &str) -> PathBuf {
    // Every current-thread test gets a private home without mutating the process environment, and
    // somebody is signed in there.
    thread_local! {static HOME: tempfile::TempDir = {
        let home = tempfile::tempdir().unwrap();
        let session = r#"{"email":"person@example.invalid","refresh_token":"test"}"#;
        std::fs::write(home.path().join("session.json"), session).unwrap();
        home
    };}
    HOME.with(|h| h.path().to_owned())
}
#[cfg(not(test))]
fn env(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|s| !s.is_empty())
        .map(|dir| std::path::absolute(&dir).unwrap_or(dir.into()))
}
#[cfg(not(test))]
fn home() -> PathBuf {
    env("HOME").expect("heldout: HOME is not set")
}
#[cfg(not(test))]
fn dir(xdg: &str, default: &str) -> PathBuf {
    if let Some(dir) = env("HELDOUT_HOME") {
        return dir;
    }
    env(xdg)
        .filter(|_| !(cfg!(target_os = "macos") && xdg == "XDG_STATE_HOME"))
        .unwrap_or_else(|| {
            home().join(if cfg!(target_os = "macos") {
                "Library/Application Support"
            } else {
                default
            })
        })
        .join("heldout")
}
pub fn client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(5))
            .build()
            .expect("heldout: HTTP client")
    })
}

pub mod args;
pub mod chip;
pub mod connections;
pub mod impact;
pub mod ledger;
pub mod local;
pub mod memory;

pub mod transport;
pub use transport::ensure_daemon;
pub mod callback;

pub mod account;
mod awake;
pub mod commands;
pub mod daemon;
pub mod failures;
pub mod handoff;
pub mod harness;
pub mod ingest;
pub mod lead;
mod once;
mod process;
mod prompts;
pub mod router;
mod rubric;
mod session;
pub mod store;
mod tasks;
pub mod usage;
pub mod view;
mod wire;
mod workers;
pub mod workspace;
