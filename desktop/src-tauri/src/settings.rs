//! What belongs to the daemon rather than to one chat, because it also works without a window.
use crate::{
    chat::{Chat, ensure_service},
    paths::find,
};
use heldout::commands;
use serde_json::{Value, json};
use tauri::State;

async fn ready() -> Result<(), String> {
    if !heldout::local::ready().await && !ensure_service(&find()?).await? {
        return Err("Wait for the agents of the older daemon to finish.".into());
    }
    Ok(())
}

async fn ask(area: &str, body: Value) -> Result<Value, String> {
    ready().await?;
    heldout::local::request(area, body)
        .await
        .map_err(|_| "The daemon could not save or read this setting. See daemon.log.".into())
}

/// Reads what keeps the computer awake and its state. With a mode it changes the setting first.
#[tauri::command]
pub async fn awake(mode: Option<String>) -> Result<Value, String> {
    ask("awake", json!({"mode":mode})).await
}

/// Reads whether Heldout keeps the results of tasks. With `on` it changes the setting first.
#[tauri::command]
pub async fn results(on: Option<bool>) -> Result<Value, String> {
    ask("results", json!({"on":on})).await
}

/// How often each model failed, as an agent and with the briefs that it wrote as the Orchestrator.
#[tauri::command]
pub async fn agent_failures() -> Result<Value, String> {
    ready().await?;
    let counts = commands::failure_counts().await;
    let mut counts = counts.map_err(|_| "The daemon could not count the failures.")?;
    let (agents, briefs) = (counts["workers"].take(), counts["drivers"].take());
    let days = counts["days"].as_f64().unwrap_or_default().round() as u64;
    Ok(json!({"days":days,"agents":agents,"briefs":briefs}))
}

/// Who is signed in to a client and how much of its plan is used, as `heldout status` reads both.
#[tauri::command]
pub async fn client_status(chat: State<'_, Chat>, harness: String) -> Result<Value, String> {
    if !matches!(harness.as_str(), "claude" | "agy" | "codex") {
        return Err("Choose a supported client.".into());
    }
    // A program of the open project is no client.
    let shown = chat.shown.lock().await;
    let folder = shown.as_ref().and_then(|shown| shown.workspace.clone());
    drop(shown);
    let folder = folder.unwrap_or_else(|| "/".into());
    Ok(commands::client_status(&find()?, &harness, &folder).await)
}

/// Ends the daemon and every agent. It starts again once somebody opens the session.
#[tauri::command]
pub async fn stop_all() -> Result<(), String> {
    let stopped = heldout::transport::stop().await;
    stopped.map_err(|error| format!("Could not stop everything. {error}"))
}
