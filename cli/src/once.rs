//! One answer of a model that gets nothing but the given text: no tools, no files and no earlier
//! messages. Its client keeps no session. Antigravity 1.6.1 can do neither, so it is not offered here.
use crate::{harness, lead, process::Group, wire};
use futures_util::TryStreamExt;
use serde_json::Value;
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

/// What Codex could otherwise use although nobody asked for it.
const CODEX_TOOLS: [&str; 7] = [
    "shell_tool",
    "unified_exec",
    "apps",
    "plugins",
    "hooks",
    "view_image",
    "image_generation",
];

pub(crate) struct Once<'a> {
    pub client: &'a str,
    pub model: &'a str,
    pub effort: &'a str,
    /// What the model has to do, as its system prompt or developer instructions.
    pub rules: &'a str,
    /// Goes through the pipe, so it is on no command line.
    pub text: &'a str,
}

impl Once<'_> {
    fn args(&self) -> Vec<String> {
        let mut args: Vec<String> = Vec::new();
        if self.client == "codex" {
            args.extend(
                "exec --json --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check \
                 --no-subagents -s read-only"
                    .split(' ')
                    .map(str::to_owned),
            );
            let text = |value: &str| Value::from(value).to_string();
            let mut config = vec![
                format!("model_reasoning_effort={}", text(self.effort)),
                format!("developer_instructions={}", text(self.rules)),
                "web_search=\"disabled\"".to_owned(),
                "project_doc_max_bytes=0".to_owned(),
            ];
            config.extend(CODEX_TOOLS.map(|name| format!("features.{name}=false")));
            args.extend(config.into_iter().flat_map(|one| ["-c".to_owned(), one]));
            args.extend(["-m", self.model, "-"].map(str::to_owned));
        } else {
            // Safe mode leaves out hooks, plugins and CLAUDE.md, and keeps the user's sign-in.
            args.extend(
                "--print --output-format json --no-session-persistence --safe-mode --strict-mcp-config \
                 --disable-slash-commands --tools"
                    .split(' ')
                    .map(str::to_owned),
            );
            args.extend(
                ["", "--system-prompt", self.rules, "--model", self.model]
                    .into_iter()
                    .chain(["--effort", self.effort])
                    .map(str::to_owned),
            );
        }
        args
    }

    /// Dropping this future ends the client. The error is a sentence for the user.
    pub(crate) async fn answer(&self) -> Result<String, String> {
        // An empty folder, so there is no file to read either.
        let folder = tempfile::tempdir().map_err(|_| "Could not create a temporary folder.")?;
        let cwd = folder.path();
        let tools = lead::Tools::installed()?;
        let chosen = tools.harness(self.client, self.model, cwd).await?;
        let name = crate::commands::driver_name(self.client);
        let failed = || format!("{name} ended without an answer.");
        let mut command = Command::new(&chosen.exe);
        harness::clean_env(&mut command);
        harness::set_content_off(&mut command);
        for name in ["HELDOUT_RUN", "HELDOUT_AGENT"] {
            command.env_remove(name);
        }
        let mut child = command
            .args(self.args())
            .current_dir(cwd)
            .env("PATH", &chosen.path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| format!("Could not start {name}."))?;
        let _group = Group::of(&child).ok_or_else(failed)?;
        let mut input = child.stdin.take().ok_or_else(failed)?;
        let mut lines = wire::lines(child.stdout.take().ok_or_else(failed)?);
        let written = input.write_all(self.text.as_bytes()).await;
        written.map_err(|_| failed())?;
        drop(input);
        let mut said = None;
        while let Ok(Some(line)) = lines.try_next().await {
            let Ok(row) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match read(self.client, &row) {
                Step::Said(text) => said = Some(text),
                Step::Ended => break,
                Step::Failed(reason) => return Err(sentence(self.client, &reason)),
                Step::Strayed => return Err(format!("{name} tried to use a tool.")),
                Step::Other => {}
            }
        }
        let said = said.map(|text| text.trim().to_owned());
        said.filter(|text| !text.is_empty()).ok_or_else(failed)
    }
}

enum Step {
    Said(String),
    Ended,
    Failed(String),
    Strayed,
    Other,
}

fn read(client: &str, row: &Value) -> Step {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let kind = row["type"].as_str().unwrap_or_default();
    if client != "codex" {
        return match kind {
            "result" if row["subtype"] == "success" && row["is_error"] != true => {
                Step::Said(text(&row["result"]))
            }
            "result" => Step::Failed(text(&row["result"])),
            _ => Step::Other,
        };
    }
    let item = &row["item"];
    match (kind, item["type"].as_str().unwrap_or_default()) {
        ("item.completed", "agent_message") => Step::Said(text(&item["text"])),
        (_, "" | "agent_message" | "reasoning" | "error") => match kind {
            "turn.completed" => Step::Ended,
            "turn.failed" => Step::Failed(text(&row["error"]["message"])),
            _ => Step::Other,
        },
        _ => Step::Strayed,
    }
}

/// What the client said, short enough for one line of the window.
fn sentence(client: &str, reason: &str) -> String {
    let line = reason.lines().next().unwrap_or_default().trim();
    if line.is_empty() {
        let name = crate::commands::driver_name(client);
        return format!("{name} reported an error without a reason.");
    }
    if lead::signed_out(client, line, "") {
        let name = crate::commands::driver_name(client);
        return format!("{name} is not signed in.");
    }
    lead::sentence(&anyhow::anyhow!(line.chars().take(300).collect::<String>()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_model_gets_its_rules_and_no_tool() {
        let once = |client| Once {
            client,
            model: "m",
            effort: "low",
            rules: "Join \"these\".",
            text: "SECRET",
        };
        let claude = once("claude").args();
        let at = |args: &[String], flag: &str| args.iter().position(|arg| arg == flag).unwrap();
        assert_eq!(claude[at(&claude, "--tools") + 1], "");
        assert_eq!(
            claude[at(&claude, "--system-prompt") + 1],
            "Join \"these\"."
        );
        for flag in [
            "--safe-mode",
            "--strict-mcp-config",
            "--no-session-persistence",
        ] {
            at(&claude, flag);
        }
        let codex = once("codex").args();
        for part in [
            "--ephemeral",
            "--ignore-user-config",
            "features.shell_tool=false",
            "web_search=\"disabled\"",
            r#"developer_instructions="Join \"these\".""#,
        ] {
            at(&codex, part);
        }
        assert!(!format!("{claude:?}{codex:?}").contains("SECRET"));
    }

    #[test]
    fn a_tool_ends_it_and_a_warning_does_not() {
        let item = |kind: &str| json!({"type":"item.completed","item":{"type":kind,"text":"One","message":"m"}});
        assert!(matches!(read("codex", &item("agent_message")), Step::Said(text) if text == "One"));
        assert!(matches!(read("codex", &item("error")), Step::Other));
        assert!(matches!(
            read("codex", &item("command_execution")),
            Step::Strayed
        ));
        let failed = json!({"type":"result","subtype":"success","is_error":true,"result":"Limit"});
        assert!(matches!(read("claude", &failed), Step::Failed(why) if why == "Limit"));
    }
}
