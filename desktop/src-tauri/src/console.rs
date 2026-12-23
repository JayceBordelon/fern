//! Only Fern launches here. The interactive harness owns its terminal and permissions.
use crate::{paths::find, pty::Console};
use fern::args::TERMINAL;
use serde::Deserialize;
use std::{path::PathBuf, process::Command};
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
}

impl Launch {
    fn arguments(&self) -> Result<Vec<String>, String> {
        match self.mode.as_str() {
            mode if TERMINAL.contains(&mode) => return Ok(vec![mode.to_owned()]),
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
        // It has its own Orchestrator with its own run, beside the session of the window.
        let run = format!("r{}", Uuid::new_v4().simple());
        let args = ["session", "--driver", "agy", "--model", &self.model];
        let rest = ["--run", &run, "--resume", "--", "--effort", &self.effort];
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
    use fern::args::Args;
    use std::{sync::mpsc, time::Duration};
    use tauri::{Manager, async_runtime::block_on};

    #[test]
    fn the_page_types_into_its_terminal_resizes_it_and_closes_it() {
        let app = tauri::test::mock_app();
        app.manage(Console::default());
        let (tx, rows) = mpsc::channel();
        let mut shell = Command::new("/bin/sh");
        // The shell answers with its size, first the rows, and then waits for the end.
        let script = "read word; echo \"$word at $(stty size)\"; exec cat";
        shell.env_clear().args(["-c", script]);
        app.state::<Console>()
            .open(7, shell, 80, 24, move |row| {
                let _ = tx.send(row);
            })
            .unwrap();
        let next = || rows.recv_timeout(Duration::from_secs(5)).unwrap();

        block_on(console_resize(app.state(), 7, 100, 40)).unwrap();
        block_on(console_input(app.state(), 7, "typed\n".into())).unwrap();
        let mut output = Vec::new();
        while !String::from_utf8_lossy(&output).contains("typed at 40 100") {
            let mut row = next();
            assert_eq!(
                row["type"],
                "output",
                "{}",
                String::from_utf8_lossy(&output)
            );
            output.extend(serde_json::from_value::<Vec<u8>>(row["bytes"].take()).unwrap());
        }
        block_on(console_close(app.state(), 7)).unwrap();
        while next()["type"] != "exit" {}
    }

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
        // `fern session` reads them with the same parser.
        let view = || {
            let args = Args::parse(launch("agents", "agy", "high").unwrap()).unwrap();
            assert_eq!(args.positional, ["session"]);
            assert!(args.has("resume"));
            assert_eq!(args.rest, ["--effort", "high"]);
            args.session().unwrap()
        };
        let (driver, model, run) = view();
        assert_eq!([driver, model], ["agy", "agy:claude-opus-5-5"]);
        assert_ne!(view().2, run, "each view has a run of its own");
        // The list in Settings offers exactly the commands that Fern has.
        let page = include_str!("../../ui/index.html");
        let (_, list) = page.split_once(r#"<select id="mode">"#).unwrap();
        let (list, _) = list.split_once("</select>").unwrap();
        assert_eq!(list.matches("<option").count(), TERMINAL.len());
        for mode in TERMINAL {
            assert!(list.contains(&format!("value=\"{mode}\"")), "{mode}");
            assert_eq!(launch(mode, "agy", "high").unwrap(), [mode]);
        }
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
