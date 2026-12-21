use std::path::PathBuf;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const GARDEN_URL: &str = "http://127.0.0.1:4319";
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
pub fn config_dir() -> PathBuf {
    dir("XDG_CONFIG_HOME", ".config")
}
pub fn state_dir() -> PathBuf {
    dir("XDG_STATE_HOME", ".local/state")
}
#[cfg(test)]
fn dir(_: &str, _: &str) -> PathBuf {
    // Every current-thread test gets a private home without mutating the process environment.
    thread_local! {static HOME: tempfile::TempDir = tempfile::tempdir().unwrap();}
    HOME.with(|h| h.path().to_owned())
}
#[cfg(not(test))]
fn dir(xdg: &str, default: &str) -> PathBuf {
    let env = |k: &str| {
        std::env::var_os(k)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    if let Some(dir) = env("FERN_HOME") {
        return dir;
    }
    let home = || env("HOME").expect("fern: HOME is not set");
    env(xdg)
        .filter(|_| !(cfg!(target_os = "macos") && xdg == "XDG_STATE_HOME"))
        .unwrap_or_else(|| {
            home().join(if cfg!(target_os = "macos") {
                "Library/Application Support"
            } else {
                default
            })
        })
        .join("fern")
}
pub fn client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(5))
            .build()
            .expect("fern: HTTP client")
    })
}

pub mod connections;
pub mod garden;
pub mod impact;
pub mod ledger;
pub mod local;
pub mod memory;

pub mod transport;
pub use transport::ensure_daemon;
pub mod callback;

pub mod account;
pub mod commands;
pub mod daemon;
pub mod failures;
pub mod handoff;
pub mod harness;
pub mod ingest;
pub mod router;
pub mod store;
pub mod sync;
pub mod usage;
mod wire;
mod workers;
