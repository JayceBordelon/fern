//! Only Fern launches here. The interactive harness owns its terminal and permissions.
use crate::{paths::find, pty::Console};
use serde::Deserialize;
use std::{path::PathBuf, process::Command};
use tauri::{Emitter, State, WebviewWindow};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Launch {
    key: u64,
    workspace: PathBuf,
    cols: u16,
    rows: u16,
    mode: String,
    driver: String,
    model: String,
    effort: String,
}

impl Launch {
    fn arguments(&self) -> Result<Vec<String>, String> {
        match self.mode.as_str() {
            mode @ ("pref" | "failures" | "status" | "login" | "logout" | "stop" | "help") => {
                return Ok(vec![mode.to_owned()]);
            }
            "agents" if self.driver == "agy" => {}
            _ => return Err("Unknown Fern action.".into()),
        }
        if !fern::lead::models().iter().any(|m| {
            m["harness"] == "agy"
                && m["id"] == self.model
                && m["efforts"]
                    .as_array()
                    .is_some_and(|options| options.iter().any(|e| *e == self.effort))
        }) {
            return Err("Choose a model and effort for this harness.".into());
        }
        // Antigravity opens its Agent View in place of a list of sessions.
        let args = ["session", "--driver", "agy", "--model", &self.model];
        let rest = ["--resume", "--", "--effort", &self.effort];
        Ok([&args[..], &rest]
            .concat()
            .into_iter()
            .map(Into::into)
            .collect())
    }
}

#[tauri::command]
pub async fn console_open(
    window: WebviewWindow,
    state: State<'_, Console>,
    options: Launch,
) -> Result<(), String> {
    let tools = find()?;
    if !options.workspace.is_absolute() || !options.workspace.is_dir() {
        return Err("Choose an existing workspace folder.".into());
    }
    let args = options.arguments()?;
    let client = args[0] == "session";
    let path = if client {
        tools
            .harness(&options.driver, &options.model, &options.workspace)
            .await?
            .path
    } else {
        tools.path
    };
    let mut command = Command::new(tools.fern);
    command
        .args(args)
        .current_dir(options.workspace)
        .env_remove("FERN_AGENT")
        .env_remove("FERN_RUN")
        .env_remove("TMUX")
        .env_remove("GHOSTTY_RESOURCES_DIR")
        .env_remove("TERM_PROGRAM")
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("PATH", path);
    let driver = if client {
        options.driver
    } else {
        "fern".to_owned()
    };
    let app_driver = driver.clone();
    if let Err(reason) = state.open(
        options.key,
        command,
        options.cols,
        options.rows,
        move |row| {
            if row["type"] == "exit" && row["code"].as_i64().is_some_and(|c| c > 0 && c < 128) {
                let driver = app_driver.clone();
                tauri::async_runtime::spawn(async move {
                    crate::diagnostics::record(&driver, "console", "nonzero_exit").await;
                });
            }
            let _ = window.emit("console-event", row);
        },
    ) {
        crate::diagnostics::record(&driver, "console", "launch_failed").await;
        return Err(reason);
    }
    Ok(())
}
#[tauri::command]
pub async fn console_input(
    state: State<'_, Console>,
    key: u64,
    data: String,
) -> Result<(), String> {
    state.input(key, data)
}
#[tauri::command]
pub async fn console_resize(
    state: State<'_, Console>,
    key: u64,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.resize(key, cols, rows)
}
#[tauri::command]
pub async fn console_close(state: State<'_, Console>, key: u64) -> Result<(), String> {
    state.close(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_terminal_runs_only_known_actions_and_agent_view_on_a_known_route() {
        let launch = |mode: &str, driver: &str, effort: &str| {
            Launch {
                key: 42,
                workspace: "/".into(),
                cols: 80,
                rows: 24,
                mode: mode.into(),
                driver: driver.into(),
                model: "agy:claude-opus-5-5".into(),
                effort: effort.into(),
            }
            .arguments()
        };
        let view = "session --driver agy --model agy:claude-opus-5-5 --resume -- --effort high";
        assert_eq!(launch("agents", "agy", "high").unwrap().join(" "), view);
        assert_eq!(launch("status", "agy", "high").unwrap(), ["status"]);
        for (mode, driver, effort) in [
            ("agents", "agy", "xhigh"),
            ("agents", "codex", "high"),
            ("resume", "agy", "high"),
            ("sh", "agy", "high"),
        ] {
            assert!(
                launch(mode, driver, effort).is_err(),
                "{mode} {driver} {effort}"
            );
        }
    }
}
