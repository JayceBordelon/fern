//! The setting that keeps the computer awake. The daemon owns it and also works without a window.
use crate::{chat::ensure_service, paths::find};
use serde_json::{Value, json};

/// Reads the setting and its state. With a mode it changes the setting first.
#[tauri::command]
pub async fn awake(mode: Option<String>) -> Result<Value, String> {
    if !fern::local::ready().await && !ensure_service(&find()?).await? {
        return Err("Wait for the agents of the older daemon to finish.".into());
    }
    fern::local::request("awake", json!({"mode":mode}))
        .await
        .map_err(|_| "The daemon could not save or read this setting. See daemon.log.".into())
}
