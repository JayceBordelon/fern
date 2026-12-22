//! Local, workspace-bound Settings commands. Provider data is never used as a path.
use crate::{chat::ensure_service, paths::Tools};
use serde_json::{Value, json};
use std::path::PathBuf;
use tokio::io::AsyncWriteExt;

pub(crate) const FIXTURE: bool = false;
const UNAVAILABLE: &str =
    "Could not reach this workspace’s local history. Check the running Fern version and home.";

fn scoped(workspace: PathBuf, body: &mut Value) -> Result<(), String> {
    if !body.is_object() {
        return Err("Invalid local request.".into());
    }
    body["workspace_id"] = fern::local::workspace_id(&workspace)
        .map_err(|_| "Choose an existing workspace first.")?
        .into();
    // Local profiles are scoped to this OS user and FERN_HOME, never to a remote login.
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
    scoped(workspace, &mut body)?;
    if FIXTURE {
        static STORE: tokio::sync::OnceCell<fern::store::Store> =
            tokio::sync::OnceCell::const_new();
        let store = STORE
            .get_or_try_init(|| fern::store::Store::open(std::path::Path::new(":memory:")))
            .await
            .map_err(|_| UNAVAILABLE)?;
        let result = if area == "memory" {
            store.memory(body).await
        } else {
            store.ledger(body).await
        };
        return result.map_err(|_| UNAVAILABLE.into());
    }
    if !fern::local::ready().await && !ensure_service(&Tools::find()?).await? {
        return Err("Wait for workers to finish before updating the Fern engine.".into());
    }
    if area == "ledger" && op == "export" {
        return export(body).await;
    }
    fern::local::request(&area, body)
        .await
        .map_err(|_| UNAVAILABLE.into())
}

async fn export(mut body: Value) -> Result<Value, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Export local activity metadata")
        .set_file_name("fern-activity.jsonl")
        .save_file()
        .await
    else {
        return Ok(json!({"cancelled":true}));
    };
    let path = file.path().to_owned();
    let mut stream = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .await
        .map_err(|_| "Choose a new filename in a writable directory.")?;
    let mut count = 0_u64;
    let mut after = 0_i64;
    loop {
        body["after"] = after.into();
        body["limit"] = 100.into();
        let data = fern::local::request("ledger", body.clone())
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
    stream
        .sync_all()
        .await
        .map_err(|_| "Export incomplete. Check available space.")?;
    Ok(json!({"count":count}))
}

#[tauri::command]
pub async fn discover_connections(workspace: PathBuf, harness: String) -> Result<Value, String> {
    if FIXTURE {
        return Ok(json!({"servers":[]}));
    }
    if !workspace.is_absolute()
        || !workspace.is_dir()
        || !matches!(harness.as_str(), "claude" | "agy" | "codex")
    {
        return Err("Choose a workspace and a supported client.".into());
    }
    let root = workspace
        .canonicalize()
        .map_err(|_| "Cannot open this workspace.")?;
    let tools = Tools::find()?;
    if harness == "codex" {
        return crate::chat::inventory::discover(&tools, &root).await;
    }
    let path = if harness == "claude" && !tools.claude.is_empty() {
        tools.newest_claude().await?.path
    } else {
        tools.path
    };
    fern::connections::discover_in(&path, &harness, &root)
        .await
        .map_err(|_| "Client inventory unavailable.".into())
}
