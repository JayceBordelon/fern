//! The settings that the daemon owns, because they also work without a window.
use crate::{chat::ensure_service, paths::find};
use serde_json::{Value, json};

async fn ask(area: &str, body: Value) -> Result<Value, String> {
    if !fern::local::ready().await && !ensure_service(&find()?).await? {
        return Err("Wait for the agents of the older daemon to finish.".into());
    }
    fern::local::request(area, body)
        .await
        .map_err(|_| "The daemon could not save or read this setting. See daemon.log.".into())
}

/// Reads what keeps the computer awake and its state. With a mode it changes the setting first.
#[tauri::command]
pub async fn awake(mode: Option<String>) -> Result<Value, String> {
    ask("awake", json!({"mode":mode})).await
}

/// Reads whether Fern keeps the results of tasks. With `on` it changes the setting first.
#[tauri::command]
pub async fn results(on: Option<bool>) -> Result<Value, String> {
    ask("results", json!({"on":on})).await
}
