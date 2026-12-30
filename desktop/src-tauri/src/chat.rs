//! What the session needs from the desktop: the workspace, the clients and the running daemon.
pub mod reference;
#[cfg(test)]
mod tests;
use crate::paths::find;
use heldout::lead::{Tools, models};
use serde_json::{Value, json};
use std::{env, path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time};

type Result<T> = std::result::Result<T, String>;
pub(crate) const CLOSED: &str = "This session is no longer open.";

#[tauri::command]
pub fn chat_info() -> Value {
    json!({"models":models(),"workspace":asked_workspace(),"problem":find().err(),
    "handoff":{
        "declined":include_str!("../../../prompts/handoff-report-declined.txt"),
        "reply":include_str!("../../../prompts/handoff-report-reply.txt")
    }})
}

pub(crate) fn solo() -> bool {
    env::args_os().any(|arg| arg == "--no-orchestrator")
}

/// The folder this window was started for.
pub(crate) fn asked_workspace() -> Option<PathBuf> {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    args.windows(2)
        .find(|w| w[0] == "--workspace")
        .map(|w| PathBuf::from(&w[1]))
        .filter(|p| p.is_absolute() && p.is_dir())?
        .canonicalize()
        .ok()
}

#[tauri::command]
pub async fn choose_workspace() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Choose a project")
        .pick_folder()
        .await?
        .path()
        .to_str()
        .map(str::to_owned)
}

#[derive(Default)]
pub struct Chat {
    pub(crate) shown: Arc<Mutex<Option<Shown>>>,
}

/// The session in the window.
pub(crate) struct Shown {
    pub(crate) run: String,
    pub(crate) workspace: Option<PathBuf>,
}

impl Shown {
    pub(crate) fn of(frame: &Value) -> Option<Self> {
        (frame["type"] == "session").then(|| Self {
            run: frame["run"].as_str().unwrap_or_default().into(),
            workspace: frame["workspace"].as_str().map(Into::into),
        })
    }
}

impl Chat {
    pub(crate) async fn workspace(&self, run: &str) -> Result<Option<PathBuf>> {
        let shown = self.shown.lock().await;
        let session = shown.as_ref().filter(|s| s.run == run);
        Ok(session.ok_or(CLOSED)?.workspace.clone())
    }
}

pub(crate) fn failure_code(reason: &str) -> (&'static str, &'static str) {
    let reason = reason.lines().next().unwrap_or_default();
    if reason.starts_with("Interrupt failed") {
        ("interrupt", "interrupt_failed")
    } else if reason.starts_with("Install ") {
        ("launch", "missing_dependency")
    } else if reason.starts_with("Could not start") || reason.starts_with("Could not configure") {
        ("launch", "harness_unavailable")
    } else if reason.contains("timed out") || reason.contains("Timed out") {
        ("transport", "timeout")
    } else if reason.contains("without returning") {
        ("stream", "unexpected_eof")
    } else if reason.contains("approval channel") {
        ("approval", "channel_closed")
    } else if reason.contains("Invalid")
        || reason.contains("malformed")
        || reason.contains("oversized")
    {
        ("stream", "invalid_response")
    } else {
        ("transport", "connection_closed")
    }
}

pub(crate) async fn ensure_service(tools: &Tools) -> Result<bool> {
    // Settings and the session can both need the engine at startup.
    static START: Mutex<()> = Mutex::const_new(());
    let _guard = START.lock().await;
    heldout::transport::ensure_desktop_daemon(&tools.heldout, &tools.path)
        .await
        .map_err(|error| {
            if error.to_string() == heldout::transport::OLDER_DAEMON {
                heldout::transport::OLDER_DAEMON.into()
            } else if heldout::transport::stopped() {
                "Heldout is stopped.".into()
            } else {
                "Could not start the matching Heldout engine. Check the daemon version and HELDOUT_HOME."
                    .into()
            }
        })
}

/// `waits` runs once if the daemon needs longer.
pub(crate) async fn wait_for_service(tools: &Tools, waits: &(impl Fn() + Sync)) -> Result<()> {
    let mut waiting = false;
    while !ensure_service(tools).await? {
        if !waiting {
            waits();
            waiting = true;
        }
        time::sleep(Duration::from_secs(1)).await;
    }
    Ok(())
}
