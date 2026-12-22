//! Only Fern launches here. The interactive harness owns its terminal and permissions.
use crate::{paths::Tools, pty::Console};
use serde::Deserialize;
use std::{env, path::PathBuf, process::Command};
use tauri::{Emitter, State, WebviewWindow};
use uuid::Uuid;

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
    solo: bool,
    args: Vec<String>,
}

impl Launch {
    fn arguments(&self, run: &str) -> Result<Vec<String>, String> {
        let mode = self.mode.as_str();
        match mode {
            "pref" | "failures" | "status" | "login" | "logout" | "stop" | "help" => {
                return Ok(vec![mode.to_owned()]);
            }
            "new" | "continue" | "resume" => {}
            _ => return Err("Unknown Fern action.".into()),
        }
        let harness = self.driver.as_str();
        if !crate::chat::models().iter().any(|m| {
            m["harness"] == harness
                && m["id"] == self.model
                && m["efforts"]
                    .as_array()
                    .is_some_and(|options| options.iter().any(|e| *e == self.effort))
        }) {
            return Err("Choose a model and effort for this harness.".into());
        }
        if self.args.len() > 100 || self.args.iter().map(String::len).sum::<usize>() > 16384 {
            return Err("Too many harness arguments.".into());
        }
        let mut args: Vec<String> = [
            "session",
            "--driver",
            harness,
            "--model",
            &self.model,
            "--run",
            run,
        ]
        .map(str::to_owned)
        .into();
        args.push(format!("--{mode}"));
        if self.solo || env::args_os().any(|v| v == "--no-orchestrator") {
            args.push("--no-orchestrator".into());
        }
        args.push("--".into());
        if harness == "codex" {
            args.extend([
                "-c".into(),
                format!("model_reasoning_effort=\"{}\"", self.effort),
            ]);
        } else {
            args.extend(["--effort".into(), self.effort.clone()]);
        }
        args.extend(self.args.iter().cloned());
        Ok(args)
    }
}

#[tauri::command]
pub async fn console_open(
    window: WebviewWindow,
    state: State<'_, Console>,
    options: Launch,
) -> Result<Option<String>, String> {
    let tools = Tools::find()?;
    if !options.workspace.is_absolute() || !options.workspace.is_dir() {
        return Err("Choose an existing workspace folder.".into());
    }
    let run = format!("r{}", Uuid::new_v4().simple());
    let args = options.arguments(&run)?;
    let follow = args[0] == "session";
    let path = if follow && options.driver == "claude" {
        let claude = tools.newest_claude().await?;
        claude.check(&options.model)?;
        claude.path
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
    let driver = if follow {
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
    Ok(follow.then_some(run))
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
    fn console_preserves_session_flags_and_enforces_routes() {
        let mut session = Launch {
            key: 42,
            workspace: "/".into(),
            cols: 80,
            rows: 24,
            mode: "resume".into(),
            driver: "agy".into(),
            model: "agy:claude-opus-5-5".into(),
            effort: "high".into(),
            solo: true,
            args: vec!["two words".into()],
        };
        let args = session.arguments("run").unwrap();
        assert_eq!(args[0], "session");
        assert!(args.contains(&"--resume".into()) && args.contains(&"--no-orchestrator".into()));
        assert_eq!(
            &args[args.len() - 4..],
            ["--", "--effort", "high", "two words"]
        );
        session.effort = "xhigh".into();
        assert!(session.arguments("run").is_err());
        session.driver = "codex".into();
        session.model = "gpt-6.3-astra".into();
        assert!(
            session
                .arguments("run")
                .unwrap()
                .contains(&"model_reasoning_effort=\"xhigh\"".into())
        );
        session.mode = "status".into();
        assert_eq!(session.arguments("run").unwrap(), ["status"]);
        for mode in ["sh", "garden"] {
            session.mode = mode.into();
            assert!(session.arguments("run").is_err(), "{mode}");
        }
    }
}
