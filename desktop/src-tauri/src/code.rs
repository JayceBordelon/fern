//! What the window shows and opens of the folders of a session. The webview supplies a run, an author
//! and a path, never a working directory or a revision.
use crate::chat::CLOSED;
mod git;
#[cfg(test)]
mod tests;
pub mod zed;

use git::Checkout;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tauri::State;
use tokio::{sync::Mutex, time::timeout};

type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Default)]
pub struct Code {
    /// The run of the session in the window. The daemon knows its checkouts.
    session: Arc<Mutex<Option<String>>>,
}

impl Code {
    pub async fn show(&self, run: &str) {
        *self.session.lock().await = Some(run.into());
    }

    /// What the daemon says about the checkouts of a run.
    async fn places(&self, run: &str) -> Result<Value> {
        if self.session.lock().await.as_deref() != Some(run) {
            return Err(CLOSED);
        }
        heldout::local::request("worktrees", json!({"run":run}))
            .await
            .map_err(|_| "Cannot reach Heldout.")
    }
}

/// What the Orchestrator has changed in one file.
#[tauri::command]
pub async fn code_diff(code: State<'_, Code>, run: String, path: String) -> Result<String> {
    timeout(Duration::from_secs(4), async {
        let places = code.places(&run).await?;
        let tree = Checkout::open(places.get("lead").ok_or(CLOSED)?).await?;
        let path = tree.name(&path).ok_or(git::INVALID)?;
        tree.diff(&path).await
    })
    .await
    .map_err(|_| "Git took too long.")?
}
