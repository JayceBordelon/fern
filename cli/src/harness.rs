use anyhow::{Context, Result, anyhow, bail};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use std::env;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tempfile::{Builder, TempDir};
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};

mod guard;
mod versions;
pub(crate) use guard::leave as leave_guard;
pub use versions::{DesktopHarness, desktop as desktop_harness, search_dirs};
pub(crate) use versions::{command, installed, need};

fn otlp_url() -> &'static str {
    &crate::ports().otlp_url
}
const MILESTONES_TOOL: &str = "mcp__heldout__milestones";
const ORCHESTRATOR_PROMPT: &str = include_str!("../../prompts/driver.txt");
pub(crate) const DESKTOP_PROMPT: &str = include_str!("../../prompts/driver-desktop.txt");
const AGY_PROMPT: &str = include_str!("../../prompts/driver-agy.txt");
// A newly installed client can take several seconds to produce its first
// output under load. Keep the same process alive for the whole probe.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// The client is on no search path. `docs/index.md` links the same pages.
#[derive(Debug)]
pub(crate) struct NotInstalled(String);

impl std::fmt::Display for NotInstalled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let page = match self.0.as_str() {
            "claude" => "https://code.claude.com/docs/en/quickstart",
            "codex" => "https://learn.chatgpt.com/docs/codex/cli",
            _ => "https://antigravity.google/docs/getting-started/?tab=cli",
        };
        let name = crate::commands::driver_name(&self.0);
        write!(
            f,
            "heldout: {name} is not installed. See {page} to install it."
        )
    }
}

impl std::error::Error for NotInstalled {}

/// What a turn says when the client has no login. `docs/index.md` names the same commands.
pub(crate) fn signed_out(harness: &str) -> &'static str {
    match harness {
        "claude" => {
            "Claude Code is not signed in. Run claude auth login in a terminal, then send the message again."
        }
        "codex" => {
            "Codex is not signed in. Run codex login in a terminal, then send the message again."
        }
        _ => {
            "Antigravity is not signed in. Run agy login in a terminal, then send the message again."
        }
    }
}

const CREDENTIAL_VARS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_PROFILE",
];

const CONTENT_OFF: &[(&str, &str)] = &[
    ("OTEL_LOG_USER_PROMPTS", "0"),
    ("OTEL_LOG_ASSISTANT_RESPONSES", "0"),
    ("OTEL_LOG_TOOL_DETAILS", "0"),
    ("OTEL_LOG_TOOL_CONTENT", "0"),
    ("OTEL_LOG_RAW_API_BODIES", "0"),
];

pub struct Prepared {
    pub cmd: Command,
    pub workspace: Option<TempDir>,
    /// Initial stdin data. Codex reads to EOF. Streaming harnesses need the pipe until result.
    pub input: Option<String>,
}

pub async fn driver(
    harness: &str,
    run: &str,
    session: &str,
    model: &str,
    args: &[String],
    orchestrate: bool,
) -> Result<Prepared> {
    let exe = need(harness, model).await?;
    driver_at(&exe, harness, run, session, model, args, orchestrate).await
}

pub async fn desktop_codex(
    codex: Option<&Path>,
    heldout: &Path,
    cwd: &Path,
    run: &str,
    path: &OsStr,
    orchestrate: bool,
) -> Result<Command> {
    if !heldout.is_absolute() {
        return Err(anyhow!("heldout: the Heldout CLI path must be absolute"));
    }
    let heldout = heldout
        .to_str()
        .context("heldout: the Heldout CLI path must be UTF-8")?;
    let chosen = versions::desktop("codex", "", codex, path, cwd).await?;
    let codex = chosen.exe.as_path();
    let path = chosen.path.as_os_str();
    let mut command = codex_app_server(codex, cwd)?;
    let workspace = cwd
        .to_str()
        .context("heldout: the workspace must be UTF-8")?;
    command
        .env("PATH", path)
        .args(codex_config(heldout, &desktop_mcp_args(run, workspace))?);
    if orchestrate {
        let (prior, _) = codex_instructions(codex, cwd, &[], Some(path)).await?;
        let viewer = DESKTOP_PROMPT.trim();
        let prior = match prior {
            Some(prior) => format!("{prior}\n\n{viewer}"),
            None => viewer.to_owned(),
        };
        command.arg("-c").arg(codex_prompt(Some(&prior))?);
    }
    set_harness_env(&mut command, "codex", run, None, None)?;
    crate::workspace::environment(&mut command, &crate::workspace::run_dir(run)?);
    Ok(command)
}

/// Build one graphical chat turn using the harness's own saved conversation.
pub struct StreamTurn<'a> {
    pub exe: Option<&'a Path>,
    pub path: &'a OsStr,
    pub heldout: &'a Path,
    pub cwd: &'a Path,
    pub harness: &'a str,
    pub run: &'a str,
    pub model: &'a str,
    pub effort: &'a str,
    pub resume: Option<&'a str>,
    pub orchestrate: bool,
}

pub async fn desktop_stream(turn: StreamTurn<'_>) -> Result<Prepared> {
    let StreamTurn {
        exe,
        path,
        heldout,
        cwd,
        harness,
        run,
        model,
        effort,
        resume,
        orchestrate,
    } = turn;
    let chosen = versions::desktop(harness, model, exe, path, cwd).await?;
    let mut cmd = Command::new(chosen.exe);
    cmd.env("PATH", chosen.path);
    let mut workspace = None;
    // A client may start its MCP subprocess outside the chat directory.
    let root = cwd.to_str().context("the workspace must be UTF-8")?;
    cmd.current_dir(cwd);
    let config = stdio_mcp(
        harness,
        heldout.to_str().context("Invalid CLI path")?,
        &desktop_mcp_args(run, root),
    );
    match harness {
        "claude" => {
            cmd.args([
                "--print",
                "--verbose",
                "--include-partial-messages",
                "--replay-user-messages",
                "--permission-prompt-tool",
                "stdio",
                "--mcp-config",
                &config.to_string(),
                "--settings",
                &claude_settings(run, heldout).to_string(),
            ]);
            if orchestrate {
                let viewer = ["--append-system-prompt", DESKTOP_PROMPT.trim()].map(str::to_owned);
                cmd.args(claude_args(&viewer));
            }
            if let Some(id) = resume {
                cmd.args(["--resume", id]);
            }
        }
        "agy" => {
            let rules = if orchestrate {
                format!("{ORCHESTRATOR_PROMPT}\n\n{DESKTOP_PROMPT}\n\n{AGY_PROMPT}")
            } else {
                AGY_PROMPT.to_owned()
            };
            let (dir, _) = agy_workspace_at(&config, Some(&rules))?;
            cmd.args(["--no-server", "--add-dir"]).arg(dir.path());
            if orchestrate {
                let allow = agy_allowed(crate::prompts::Caller::DESKTOP);
                let settings = json!({"permissions":{"allow":allow}});
                cmd.args(["--settings", &settings.to_string()]);
            }
            workspace = Some(dir);
            if let Some(id) = resume {
                cmd.args(["--conversation", id]);
            }
        }
        _ => bail!("Unsupported streaming driver"),
    }
    cmd.args([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--effort",
        effort,
        "--model",
        model.strip_prefix("agy:").unwrap_or(model),
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    set_harness_env(&mut cmd, harness, run, None, workspace.as_ref())?;
    crate::workspace::environment(&mut cmd, &crate::workspace::run_dir(run)?);
    Ok(Prepared {
        cmd,
        workspace,
        input: None,
    })
}

#[expect(clippy::too_many_arguments)]
pub async fn worker(
    harness: &str,
    run: &str,
    id: &str,
    model: &str,
    effort: &str,
    prompt: &str,
    resume: Option<&str>,
    full: bool,
) -> Result<Prepared> {
    let exe = need(harness, model).await?;
    worker_at(&exe, harness, run, id, model, effort, prompt, resume, full)
}

pub fn clean_env(cmd: &mut Command) {
    let names = env::vars_os()
        .map(|(name, _)| name)
        .chain(cmd.as_std().get_envs().map(|(name, _)| name.to_os_string()))
        .collect::<Vec<_>>();
    for name in names {
        let name_text = name.to_string_lossy();
        if CREDENTIAL_VARS.contains(&name_text.as_ref())
            || name_text.starts_with("CLAUDE_CODE_USE_")
        {
            cmd.env_remove(name);
        }
    }
}

fn validate_harness(harness: &str) -> Result<()> {
    match harness {
        "claude" | "codex" | "agy" => Ok(()),
        _ => Err(anyhow!("heldout: unknown harness {harness}")),
    }
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path)
            .map(|metadata| metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub async fn interactive_driver(
    harness: &str,
    run: &str,
    session: &str,
    model: &str,
    args: &[String],
    orchestrate: bool,
) -> Result<Prepared> {
    let exe = need(harness, model).await?;
    prepare_driver(&exe, harness, run, session, model, args, orchestrate, true).await
}

async fn driver_at(
    exe: &Path,
    harness: &str,
    run: &str,
    session: &str,
    model: &str,
    args: &[String],
    orchestrate: bool,
) -> Result<Prepared> {
    prepare_driver(exe, harness, run, session, model, args, orchestrate, false).await
}

#[expect(clippy::too_many_arguments)]
async fn prepare_driver(
    exe: &Path,
    harness: &str,
    run: &str,
    session: &str,
    model: &str,
    args: &[String],
    orchestrate: bool,
    interactive_permissions: bool,
) -> Result<Prepared> {
    validate_session(session)?;
    let final_args = if orchestrate {
        match harness {
            "claude" => claude_args(args),
            "codex" => codex_args(exe, args, None).await?,
            "agy" => args.to_vec(),
            _ => return Err(anyhow!("heldout: unknown harness {harness}")),
        }
    } else {
        args.to_vec()
    };

    let (workspace, agy_dir) = if harness == "agy" {
        let (workspace, _) = agy_workspace(run, None, orchestrate)?;
        let path = workspace.path().to_path_buf();
        (Some(workspace), Some(path))
    } else {
        (None, None)
    };

    let mut command = command(exe)?;
    match harness {
        "claude" => {
            let self_exe =
                env::current_exe().context("heldout: could not locate its executable")?;
            command
                .arg("--model")
                .arg(model)
                .arg("--mcp-config")
                .arg(
                    claude_lead_mcp(
                        run,
                        &self_exe,
                        env::var("HELDOUT_CLAUDE_CHANNEL").as_deref() == Ok("1"),
                    )
                    .to_string(),
                )
                .arg("--settings")
                .arg(claude_settings(run, &self_exe).to_string());
            append_session(&mut command, session);
            command.args(final_args);
        }
        "codex" => {
            if session == "continue" {
                command.args(["resume", "--last"]);
            } else if session == "resume" {
                command.arg("resume");
            }
            command
                .arg("-m")
                .arg(model)
                .args(codex_config(&heldout_command()?, &mcp_args(run, None))?);
            command.args(final_args);
        }
        "agy" => {
            command.arg("--add-dir");
            command.arg(agy_dir.as_ref().expect("agy workspace"));
            command.arg("--no-server");
            if !interactive_permissions {
                command.arg("--dangerously-skip-permissions");
            }
            command.arg("--model");
            command.arg(model.strip_prefix("agy:").unwrap_or(model));
            if interactive_permissions {
                command.args(&final_args);
            }
            match session {
                "continue" => {
                    command.arg("--continue");
                }
                "resume" => {
                    command.arg("agentview");
                }
                _ => {}
            }
            if !interactive_permissions {
                command.args(final_args);
            }
        }
        _ => return Err(anyhow!("heldout: unknown harness {harness}")),
    }

    set_harness_env(&mut command, harness, run, None, workspace.as_ref())?;
    crate::workspace::environment(&mut command, &crate::workspace::run_dir(run)?);
    Ok(Prepared {
        cmd: command,
        workspace,
        input: None,
    })
}

fn append_session(command: &mut Command, session: &str) {
    match session {
        "continue" => {
            command.arg("--continue");
        }
        "resume" => {
            command.arg("--resume");
        }
        _ => {}
    }
}

fn validate_session(session: &str) -> Result<()> {
    match session {
        "new" | "continue" | "resume" => Ok(()),
        _ => Err(anyhow!("heldout: unknown session {session}")),
    }
}

fn claude_args(args: &[String]) -> Vec<String> {
    let mut out = args.to_vec();
    let end = out.iter().position(|arg| arg == "--").unwrap_or(out.len());
    let last = out[..end]
        .iter()
        .enumerate()
        .filter(|(_, arg)| {
            *arg == "--append-system-prompt" || arg.starts_with("--append-system-prompt=")
        })
        .map(|(index, _)| index)
        .next_back();

    match last {
        None => {
            out.splice(
                0..0,
                [
                    "--append-system-prompt".to_owned(),
                    ORCHESTRATOR_PROMPT.to_owned(),
                ],
            );
        }
        Some(index) if out[index] == "--append-system-prompt" => {
            let prior = out.get(index + 1).map(String::as_str).unwrap_or("");
            let appended = append_prompt(prior);
            if index + 1 < out.len() {
                out[index + 1] = appended;
            } else {
                out.push(appended);
            }
        }
        Some(index) => {
            let prior = out[index]["--append-system-prompt=".len()..].to_owned();
            out[index] = format!("--append-system-prompt={}", append_prompt(&prior));
        }
    }

    let mut result = vec!["--system-prompt-snapshot".to_owned(), "off".to_owned()];
    result.extend(out);
    result
}

fn append_prompt(prior: &str) -> String {
    if prior.contains(ORCHESTRATOR_PROMPT) {
        prior.to_owned()
    } else if prior.is_empty() {
        ORCHESTRATOR_PROMPT.to_owned()
    } else {
        format!("{prior}\n\n{ORCHESTRATOR_PROMPT}")
    }
}

async fn codex_args(exe: &Path, args: &[String], codex_home: Option<&Path>) -> Result<Vec<String>> {
    let launch_cwd = env::current_dir().context("heldout: could not read the current directory")?;
    let mut cwd = launch_cwd.clone();
    let mut profile = None;
    let mut overrides = Vec::new();
    let mut out = Vec::new();
    let mut index = 0;

    while index < args.len() {
        let arg = &args[index];
        if arg == "--" {
            out.extend_from_slice(&args[index..]);
            break;
        }

        let Some((key, attached)) = config_flag(arg) else {
            out.push(arg.clone());
            index += 1;
            continue;
        };
        index += 1;
        let value = if let Some(value) = attached {
            value
        } else {
            match args.get(index) {
                Some(value) => {
                    index += 1;
                    value.as_str()
                }
                None => {
                    out.push(arg.clone());
                    break;
                }
            }
        };

        if key == "-C" || key == "--cd" {
            cwd = resolve_from(&launch_cwd, value);
        } else if key == "-p" || key == "--profile" {
            profile = Some(value.to_owned());
        } else if (key == "-c" || key == "--config") && is_developer_instruction(value) {
            overrides.push("-c".to_owned());
            overrides.push(value.to_owned());
            continue;
        }
        out.push(arg.clone());
        if attached.is_none() {
            out.push(value.to_owned());
        }
    }

    let (mut prior, source) = codex_instructions(exe, &cwd, &overrides, None).await?;
    let home = codex_home
        .map(Path::to_path_buf)
        .or_else(codex_home_from_env);
    let source_allows_profile = source
        .as_deref()
        .is_none_or(|source| matches!(source, "user" | "system" | "packagedDefaults"));
    if overrides.is_empty()
        && source_allows_profile
        && let (Some(profile), Some(home)) = (profile.filter(|name| valid_profile(name)), home)
    {
        let profile_file = home.join(format!("{profile}.config.toml"));
        if tokio::fs::try_exists(&profile_file).await? {
            let text = tokio::fs::read_to_string(&profile_file).await?;
            let value: toml::Value = toml::from_str(&text)
                .with_context(|| format!("heldout: could not parse {}", profile_file.display()))?;
            prior = value
                .get("developer_instructions")
                .and_then(toml::Value::as_str)
                .map(str::to_owned)
                .or(prior);
        }
    }

    let mut result = vec!["-c".to_owned(), codex_prompt(prior.as_deref())?];
    result.extend(out);
    Ok(result)
}

fn codex_prompt(prior: Option<&str>) -> Result<String> {
    let instructions = append_prompt(prior.unwrap_or(""));
    Ok(format!(
        "developer_instructions={}",
        serde_json::to_string(&instructions)?
    ))
}

fn config_flag(arg: &str) -> Option<(&str, Option<&str>)> {
    for key in ["-C", "-c", "-p", "--cd", "--config", "--profile"] {
        if arg == key {
            return Some((key, None));
        }
        if let Some(value) = arg.strip_prefix(key) {
            if key.starts_with("--") {
                if let Some(value) = value.strip_prefix('=') {
                    return Some((key, Some(value)));
                }
            } else {
                return Some((key, Some(value)));
            }
        }
    }
    None
}

fn is_developer_instruction(value: &str) -> bool {
    let trimmed = value.trim_start();
    let trimmed = if trimmed.starts_with(['"', '\'']) {
        &trimmed[1..]
    } else {
        trimmed
    };
    let trimmed = trimmed.trim_start();
    let Some(tail) = trimmed.strip_prefix("developer_instructions") else {
        return false;
    };
    let tail = if tail.starts_with(['"', '\'']) {
        &tail[1..]
    } else {
        tail
    };
    tail.trim_start().starts_with('=')
}

fn resolve_from(cwd: &Path, value: &str) -> PathBuf {
    let path = Path::new(value);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    }
}

fn valid_profile(profile: &str) -> bool {
    !profile.is_empty()
        && profile
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "_.-".contains(character))
}

fn codex_home_from_env() -> Option<PathBuf> {
    env::var_os("CODEX_HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))
}

fn codex_app_server(exe: &Path, cwd: &Path) -> Result<Command> {
    let mut command = command(exe)?;
    command
        .arg("app-server")
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    Ok(command)
}

async fn codex_instructions(
    exe: &Path,
    cwd: &Path,
    overrides: &[String],
    path: Option<&OsStr>,
) -> Result<(Option<String>, Option<String>)> {
    let mut command = codex_app_server(exe, cwd)?;
    if let Some(path) = path {
        command.env("PATH", path);
    }
    let mut child = command.args(overrides).spawn().with_context(|| {
        format!(
            "heldout: could not start Codex app-server at {}",
            exe.display()
        )
    })?;
    let response = tokio::time::timeout(PROBE_TIMEOUT, read_codex_config(&mut child, cwd)).await;
    let _ = child.kill().await;
    let _ = child.wait().await;
    response
        .with_context(|| format!(
            "heldout: timed out after {} seconds reading Codex developer instructions from {}. Try again when Codex is ready.",
            PROBE_TIMEOUT.as_secs(), exe.display()
        ))?
        .map_err(|_| anyhow!(
            "heldout: could not read Codex developer instructions. Use --no-orchestrator to launch without the Heldout prompt."
        ))
}

async fn read_codex_config(
    child: &mut Child,
    cwd: &Path,
) -> Result<(Option<String>, Option<String>)> {
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("Codex app-server stdin was unavailable"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("Codex app-server stdout was unavailable"))?;
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "clientInfo": { "name": "heldout", "version": "1" } }
        }),
    )
    .await?;

    let mut lines = crate::wire::lines(stdout);
    while let Some(line) = lines.try_next().await? {
        if !line.trim_start().starts_with('{') {
            continue;
        }
        let message: Value = serde_json::from_str(&line)?;
        if message.get("error").is_some_and(|error| !error.is_null()) {
            break;
        }
        if message.get("id") == Some(&json!(1)) {
            send_json_line(
                &mut stdin,
                &json!({ "jsonrpc": "2.0", "method": "initialized" }),
            )
            .await?;
            send_json_line(
                &mut stdin,
                &json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "config/read",
                    "params": { "cwd": cwd.to_string_lossy(), "includeLayers": false }
                }),
            )
            .await?;
        }
        if message.get("id") == Some(&json!(2))
            && let Some(config) = message.pointer("/result/config")
        {
            let prior = config
                .get("developer_instructions")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let source = message
                .pointer("/result/origins/developer_instructions/name/type")
                .and_then(Value::as_str)
                .map(str::to_owned);
            return Ok((prior, source));
        }
    }
    Err(anyhow!(
        "Codex app-server closed before config/read completed"
    ))
}

async fn send_json_line(stdin: &mut tokio::process::ChildStdin, value: &Value) -> Result<()> {
    stdin
        .write_all(serde_json::to_string(value)?.as_bytes())
        .await?;
    stdin.write_all(b"\n").await?;
    stdin.flush().await?;
    Ok(())
}

fn codex_config(heldout: &str, args: &[String]) -> Result<Vec<String>> {
    let endpoint = serde_json::to_string(&format!("{}/v1/logs", otlp_url()))?;
    Ok(vec![
        "-c".to_owned(),
        format!("otel.exporter={{otlp-http={{endpoint={endpoint},protocol=\"binary\"}}}}"),
        "-c".to_owned(),
        "otel.log_user_prompt=false".to_owned(),
        "-c".to_owned(),
        format!("mcp_servers.heldout.command={}", serde_json::to_string(heldout)?),
        "-c".to_owned(),
        format!("mcp_servers.heldout.args={}", serde_json::to_string(args)?),
        "-c".to_owned(),
        r#"mcp_servers.heldout.env_vars=["HELDOUT_WORKER_TOKEN","HELDOUT_HTTP_PORT","HELDOUT_OTLP_PORT","HELDOUT_HOME","HELDOUT_MEMORY","XDG_STATE_HOME"]"#.to_owned(),
        "-c".to_owned(),
        "mcp_servers.heldout.default_tools_approval_mode=\"approve\"".to_owned(),
        // Keep Heldout in the initial tool list without disabling search for other servers.
        "-c".to_owned(),
        r#"mcp_servers.heldout.omit_tools_from=["deferred"]"#.to_owned(),
    ])
}

fn heldout_command() -> Result<String> {
    let exe = env::current_exe().context("heldout: could not locate its executable")?;
    Ok(exe.to_string_lossy().into_owned())
}

fn mcp_args(run: &str, agent: Option<&str>) -> Vec<String> {
    let mut args = vec!["mcp".to_owned(), "--run".to_owned(), run.to_owned()];
    if let Some(agent) = agent {
        args.extend(["--agent".to_owned(), agent.to_owned()]);
    }
    args
}

fn desktop_mcp_args(run: &str, cwd: &str) -> Vec<String> {
    let mut args = mcp_args(run, None);
    args.extend(["--worker-cwd".to_owned(), cwd.to_owned()]);
    args
}

fn stdio_mcp(harness: &str, command: &str, args: &[String]) -> Value {
    let mut server = json!({ "command": command, "args": args });
    if harness == "claude" {
        server["alwaysLoad"] = true.into();
    } else if harness == "agy" {
        // Antigravity loads individual schemas. The relay still decides which tools to offer.
        let agent = args.iter().any(|arg| arg == "--agent");
        let mut tools = crate::prompts::tools(!agent);
        if args.iter().any(|arg| arg == "--worker-cwd") {
            tools = crate::prompts::offered(crate::prompts::Caller::DESKTOP);
        }
        for tool in tools {
            server["tools"][tool["name"].as_str().unwrap()] = json!({"eager":true});
        }
    }
    json!({ "mcpServers": { "heldout": server } })
}

fn claude_lead_mcp(run: &str, exe: &Path, channel: bool) -> Value {
    let mut args = mcp_args(run, None);
    if channel {
        args.push("--claude-channel".into());
    }
    stdio_mcp("claude", &exe.to_string_lossy(), &args)
}

/// Hooks that report subagents and attribute their milestones. Workers name themselves.
fn claude_hooks(run: &str, agent: Option<&str>, exe: &str) -> Value {
    let mut args = vec!["hook", "--run", run];
    if let Some(agent) = agent {
        args.extend(["--agent", agent]);
    }
    let hook = json!({
        "type": "command",
        "command": exe,
        "args": args,
        "timeout": 2
    });
    json!({
        "PreToolUse": [{ "matcher": format!("Agent|Task|{MILESTONES_TOOL}"), "hooks": [hook.clone()] }],
        "SubagentStart": [{ "hooks": [hook.clone()] }],
        "SubagentStop": [{ "hooks": [hook] }]
    })
}

fn claude_settings(run: &str, exe: &Path) -> Value {
    let mut hooks = claude_hooks(run, None, &exe.to_string_lossy());
    hooks["SessionStart"] = json!([{ "hooks": hooks["SubagentStop"][0]["hooks"] }]);
    let exe_string = exe.to_string_lossy();
    let statusline = [exe_string.as_ref(), "statusline"]
        .iter()
        .map(|arg| shell_quote(arg))
        .collect::<Vec<_>>()
        .join(" ");
    json!({
        "statusLine": { "type": "command", "command": statusline },
        "hooks": hooks
    })
}

fn shell_quote(word: &str) -> String {
    format!("'{}'", word.replace('\'', "'\\''"))
}

fn agy_workspace(run: &str, agent: Option<&str>, orchestrate: bool) -> Result<(TempDir, PathBuf)> {
    let config = stdio_mcp("agy", &heldout_command()?, &mcp_args(run, agent));
    let lead = agent.is_none() && orchestrate;
    agy_workspace_at(&config, lead.then_some(ORCHESTRATOR_PROMPT))
}

fn private_tempdir(prefix: &str) -> std::io::Result<TempDir> {
    use std::os::unix::fs::PermissionsExt;
    Builder::new()
        .prefix(prefix)
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
}

fn agy_workspace_at(config: &Value, rules: Option<&str>) -> Result<(TempDir, PathBuf)> {
    let workspace = private_tempdir("heldout-agy-")?;
    let agents = workspace.path().join(".agents");
    fs::create_dir(&agents)?;
    if let Some(rules) = rules {
        write_private(&workspace.path().join("AGENTS.md"), rules.as_bytes())?;
    }
    write_private(
        &agents.join("mcp_config.json"),
        serde_json::to_string(config)?.as_bytes(),
    )?;
    Ok((workspace, agents))
}

fn write_private(path: &Path, contents: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(contents)?;
    Ok(())
}

fn set_harness_env(
    command: &mut Command,
    harness: &str,
    run: &str,
    agent: Option<&str>,
    workspace: Option<&TempDir>,
) -> Result<()> {
    let key = crate::local::telemetry_key()?;
    clean_env(command);
    guard::apply(command, workspace.map(TempDir::path))?;
    command.env("HELDOUT_RUN", run).env(
        "OTEL_RESOURCE_ATTRIBUTES",
        match agent {
            Some(agent) => format!("heldout.auth={key},heldout.run={run},heldout.agent={agent}"),
            None => format!("heldout.auth={key},heldout.run={run}"),
        },
    );
    if let Some(agent) = agent {
        command.env("HELDOUT_AGENT", agent);
    } else {
        command
            .env_remove("HELDOUT_AGENT")
            .env_remove("HELDOUT_WORKER_TOKEN");
    }

    match harness {
        "claude" => {
            set_content_off(command);
            command
                .env("CLAUDE_CODE_ENABLE_TELEMETRY", "1")
                .env("OTEL_LOGS_EXPORTER", "otlp")
                .env("OTEL_METRICS_EXPORTER", "none")
                .env("OTEL_TRACES_EXPORTER", "none")
                .env("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
                .env("OTEL_EXPORTER_OTLP_ENDPOINT", otlp_url())
                .env("OTEL_LOGS_EXPORT_INTERVAL", "2000");
        }
        "agy" => {
            set_content_off(command);
            command
                .env("ANTIGRAVITY_OTEL_ENABLED", "true")
                .env("ANTIGRAVITY_OTEL_LOGS_EXPORTER", "otlp")
                .env("ANTIGRAVITY_OTEL_TRACES_EXPORTER", "none")
                .env("ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
                .env("ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT", otlp_url());
        }
        _ => {}
    }
    Ok(())
}

pub(crate) fn set_content_off(command: &mut Command) {
    for (name, value) in CONTENT_OFF {
        command.env(name, value);
    }
}

// Cargo builds inside the worker's checkout. Claude already allows writes
// there and in the run's temporary directory.
fn claude_worker_settings(prompt: &str) -> Value {
    // Headless Claude cannot approve new shell destinations interactively.
    // Allow the HTTP endpoints in this task. Keep URL paths, userinfo and
    // queries off argv. WebFetch and WebSearch remain available for research.
    static URL: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"(?i)\bhttps?://[^\s<>"'`]+"#).unwrap());
    let domains: std::collections::BTreeSet<_> = URL
        .find_iter(prompt)
        .filter_map(|m| {
            let url = url::Url::parse(m.as_str().trim_end_matches([',', '.', ')', ']'])).ok()?;
            let host = url.domain()?;
            if host.len() > 253
                || !host.contains('.')
                || host.ends_with(".localhost")
                || host.ends_with(".local")
                || host.split('.').any(|label| {
                    label.is_empty()
                        || label.len() > 63
                        || label.starts_with('-')
                        || label.ends_with('-')
                        || !label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            {
                return None;
            }
            Some(format!("{host}:{}", url.port_or_known_default()?))
        })
        // Keep settings under 36 KiB even for a prompt full of links.
        .take(128)
        .collect();
    json!({
        "sandbox": {
            "enabled": true,
            "failIfUnavailable": true,
            "autoAllowBashIfSandboxed": true,
            "allowUnsandboxedCommands": false,
            "network": {"allowedDomains": domains, "allowLocalBinding": true}
        }
    })
}

/// Rules for the tools that Heldout offers. Headless Antigravity can't ask for permission.
fn agy_allowed(caller: crate::prompts::Caller) -> Vec<String> {
    crate::prompts::offered(caller)
        .iter()
        .map(|tool| format!("mcp(heldout/{})", tool["name"].as_str().unwrap()))
        .collect()
}

fn agy_worker_settings(home: Option<&Path>, get: impl Fn(&str) -> Option<PathBuf>) -> Value {
    // agy 1.6.1 restricts reads outside the workspace, including toolchains.
    // Grant the Cargo binaries and cache separately to leave credentials out.
    let root = |key: &str, default: &str| {
        get(key)
            .filter(|p| p.is_absolute() && p.parent().is_some() && Some(p.as_path()) != home)
            .or_else(|| home.map(|h| h.join(default)))
    };
    let mut allow = agy_allowed(crate::prompts::Caller::AGENT);
    allow.extend(["read_url(*)", "download_url(*)"].map(str::to_owned));
    let cargo = root("CARGO_HOME", ".cargo");
    let paths = ["bin", "registry", "git"].map(|name| cargo.as_ref().map(|dir| dir.join(name)));
    for path in paths
        .into_iter()
        .chain([
            root("RUSTUP_HOME", ".rustup"),
            root("NVM_DIR", ".nvm"),
            root("VOLTA_HOME", ".volta"),
        ])
        .flatten()
    {
        if let Some(path) = path.to_str()
            && !path.contains(['*', '(', ')', '\n', '\r'])
        {
            allow.push(format!("read_file({path})"));
        }
    }
    json!({"allowNonWorkspaceAccess": false, "permissions": {"allow": allow}})
}

#[expect(clippy::too_many_arguments)]
fn worker_at(
    exe: &Path,
    harness: &str,
    run: &str,
    id: &str,
    model: &str,
    effort: &str,
    prompt: &str,
    resume: Option<&str>,
    full: bool,
) -> Result<Prepared> {
    let mut command = command(exe)?;
    let workspace = match harness {
        "agy" => Some(agy_workspace(run, Some(id), false)?.0),
        _ => None,
    };
    match harness {
        "claude" => {
            command.args([
                "-p",
                "--input-format",
                "stream-json",
                "--replay-user-messages",
                "--output-format",
                "stream-json",
                "--verbose",
                "--model",
                model,
                "--effort",
                effort,
            ]);
            let hooks = claude_hooks(run, Some(id), &heldout_command()?);
            if full {
                command.arg("--dangerously-skip-permissions");
                command.args(["--settings", &json!({"hooks":hooks}).to_string()]);
            } else {
                let mut settings = claude_worker_settings(prompt);
                settings["hooks"] = hooks;
                // --permission-prompts none rejects any command that still needs
                // approval. Cover both Cargo invocations without excluding either
                // from the sandbox or granting every Bash command.
                command.args([
                    "--permission-mode",
                    "acceptEdits",
                    "--permission-prompts",
                    "none",
                    "--setting-sources",
                    "project,local",
                    "--settings",
                    &settings.to_string(),
                    "--strict-mcp-config",
                    "--allowedTools",
                    concat!(
                        "Edit,Write,NotebookEdit,mcp__heldout__*,WebSearch,WebFetch,",
                        "Bash(cargo *),Bash(curl *)"
                    ),
                ]);
            }
            command
                .arg("--mcp-config")
                .arg(stdio_mcp(harness, &heldout_command()?, &mcp_args(run, Some(id))).to_string());
            if let Some(resume) = resume {
                command.args(["--resume", resume]);
            }
        }
        "codex" => {
            command.arg("exec");
            if resume.is_some() {
                command.arg("resume");
            }
            command.args([
                "--json",
                "--skip-git-repo-check",
                "--ignore-user-config",
                "--disable",
                "apps",
                "--disable",
                "plugins",
                // --search is a top-level flag, not an exec or resume option.
                "-c",
                "web_search=\"live\"",
                "-m",
                model,
                "-c",
            ]);
            command.arg(format!(
                "model_reasoning_effort={}",
                serde_json::to_string(effort)?
            ));
            if full {
                command.arg("--dangerously-bypass-approvals-and-sandbox");
            } else {
                if resume.is_some() {
                    command.args(["-c", "sandbox_mode=\"workspace-write\""]);
                } else {
                    command.args(["-s", "workspace-write"]);
                }
                command.args([
                    "-c",
                    "sandbox_workspace_write.network_access=true",
                    "-c",
                    "sandbox_workspace_write.exclude_slash_tmp=true",
                    "-c",
                    "sandbox_workspace_write.exclude_tmpdir_env_var=false",
                ]);
            }
            command.args(codex_config(&heldout_command()?, &mcp_args(run, Some(id)))?);
            if let Some(resume) = resume {
                command.arg(resume);
            }
            command.arg("-");
        }
        "agy" => {
            command.args(["--no-server", "--add-dir"]);
            command.arg(workspace.as_ref().expect("agy workspace").path());
            command.args([
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--model",
                model,
                "--effort",
                effort,
            ]);
            if full {
                command.arg("--dangerously-skip-permissions");
            } else {
                let settings = agy_worker_settings(env::home_dir().as_deref(), |key| {
                    env::var_os(key).map(PathBuf::from)
                });
                command.args(["--sandbox", "--settings", &settings.to_string()]);
            }
            if let Some(resume) = resume {
                command.args(["--conversation", resume]);
            }
        }
        _ => return Err(anyhow!("heldout: unknown harness {harness}")),
    };
    set_harness_env(&mut command, harness, run, Some(id), workspace.as_ref())?;
    Ok(Prepared {
        cmd: command,
        workspace,
        input: Some(worker_input(harness, id, prompt)),
    })
}

pub(crate) fn worker_input(harness: &str, id: &str, prompt: &str) -> String {
    let text = format!("{prompt}{}", worker_note(id, harness));
    match harness {
        "claude" => claude_input(&text),
        "codex" => text,
        "agy" => format!("{}\n", json!({"event":"user","message":{"content":text}})),
        _ => unreachable!(),
    }
}

pub(crate) fn claude_input(text: &str) -> String {
    let record =
        json!({"type":"user","message":{"role":"user","content":text},"parent_tool_use_id":null});
    format!("{record}\n")
}

fn worker_note(id: &str, harness: &str) -> String {
    let answer = if harness == "claude" {
        include_str!("../../prompts/worker-answer-claude.txt")
    } else {
        include_str!("../../prompts/worker-answer-resume.txt")
    };
    crate::prompts::fill(
        include_str!("../../prompts/worker.txt"),
        &[("HELDOUT_AGENT_ID", id), ("HELDOUT_ANSWER", answer)],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn strings(command: &Command) -> Vec<String> {
        command
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    fn env_value(command: &Command, key: &str) -> Option<String> {
        command
            .as_std()
            .get_envs()
            .find(|(name, _)| *name == OsStr::new(key))
            .and_then(|(_, value)| value.map(|value| value.to_string_lossy().into_owned()))
    }

    fn executable(path: &Path, contents: &str) {
        fs::write(path, contents).unwrap();
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(path, permissions).unwrap();
    }

    // Hold back the first reply while advancing only Tokio's clock.
    fn gated_client(exe: &Path, body: &str) -> fs::File {
        let gate = exe.with_extension("gate");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&gate)
                .status()
                .unwrap()
                .success()
        );
        executable(
            exe,
            &format!("#!/bin/sh\nread -r _ < \"$0.gate\" || exit 1\n{body}\n"),
        );
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(gate)
            .unwrap()
    }

    #[tokio::test]
    async fn a_slow_upgrade_wins_without_falling_back_or_caching_a_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        let new = dir.path().join("new");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&new).unwrap();
        executable(&old.join("claude"), "#!/bin/sh\necho 2.1.353\n");
        let latest = new.join("claude");
        let mut gate = gated_client(&latest, "echo 2.1.354");
        let path = env::join_paths([&old, &new]).unwrap();
        let cwd = dir.path().join("project");
        fs::create_dir(&cwd).unwrap();
        let choose = |model| desktop_harness("claude", model, None, &path, &cwd);

        // Get a known result for the original installation before pausing time.
        let original = old.join("claude");
        let error = desktop_harness("claude", "claude-opus-5-6", Some(&original), &path, &cwd)
            .await
            .err()
            .unwrap();
        assert!(error.to_string().contains("2.1.353"));
        tokio::time::pause();
        // The older copy is usable for this model. A timeout must still
        // prevent Heldout from picking it without a comparison.
        let error = choose("claude-opus-5-5").await.err().unwrap();
        assert!(error.is::<tokio::time::error::Elapsed>());
        let detail = error.to_string();
        assert!(detail.contains("unknown version") && detail.contains("timed out"));
        assert!(detail.contains(latest.to_str().unwrap()), "{detail}");
        assert!(!detail.contains("Update Claude"));

        let choice = choose("claude-opus-5-6");
        tokio::pin!(choice);
        assert!(futures_util::poll!(&mut choice).is_pending());
        tokio::time::advance(Duration::from_secs(6)).await;
        assert!(futures_util::poll!(&mut choice).is_pending());
        tokio::time::resume();
        writeln!(gate, "ready").unwrap();
        assert_eq!(choice.await.unwrap().exe, latest);
    }

    #[test]
    fn clean_env_removes_credentials_and_claude_switches_but_keeps_other_values() {
        let mut command = Command::new("stub");
        command
            .env("ANTHROPIC_API_KEY", "secret")
            .env("CLAUDE_CODE_USE_BEDROCK", "1")
            .env("CLAUDE_CONFIG_DIR", "kept")
            .env("OTEL_LOG_USER_PROMPTS", "1");
        clean_env(&mut command);
        assert_eq!(env_value(&command, "ANTHROPIC_API_KEY"), None);
        assert_eq!(env_value(&command, "CLAUDE_CODE_USE_BEDROCK"), None);
        assert_eq!(
            env_value(&command, "CLAUDE_CONFIG_DIR").as_deref(),
            Some("kept")
        );
        assert_eq!(
            env_value(&command, "OTEL_LOG_USER_PROMPTS").as_deref(),
            Some("1")
        );

        set_harness_env(&mut command, "claude", "r7", Some("w2"), None).unwrap();
        assert_eq!(env_value(&command, "HELDOUT_RUN").as_deref(), Some("r7"));
        assert_eq!(env_value(&command, "HELDOUT_AGENT").as_deref(), Some("w2"));
        assert_eq!(
            env_value(&command, "OTEL_RESOURCE_ATTRIBUTES").as_deref(),
            Some(
                format!(
                    "heldout.auth={},heldout.run=r7,heldout.agent=w2",
                    crate::local::telemetry_key().unwrap()
                )
                .as_str()
            )
        );
        assert_eq!(
            env_value(&command, "OTEL_EXPORTER_OTLP_ENDPOINT").as_deref(),
            Some(otlp_url())
        );
        for (name, _) in CONTENT_OFF {
            assert_eq!(env_value(&command, name).as_deref(), Some("0"));
        }
    }

    #[test]
    fn claude_channel_is_an_explicit_terminal_lead_option() {
        let exe = Path::new("/bin/heldout");
        let default = claude_lead_mcp("r1", exe, false);
        assert_eq!(default["mcpServers"]["heldout"]["alwaysLoad"], true);
        assert_eq!(
            default["mcpServers"]["heldout"]["args"],
            json!(["mcp", "--run", "r1"])
        );
        let enabled = claude_lead_mcp("r1", exe, true);
        assert_eq!(enabled["mcpServers"]["heldout"]["alwaysLoad"], true);
        assert_eq!(
            enabled["mcpServers"]["heldout"]["args"],
            json!(["mcp", "--run", "r1", "--claude-channel"])
        );
    }

    #[test]
    fn claude_settings_quote_hook_paths_and_keep_run_arguments_structured() {
        let exe = Path::new("/tmp/a path/it's heldout");
        let settings = claude_settings("run '7", exe);
        assert_eq!(
            settings["statusLine"]["command"],
            "'/tmp/a path/it'\\''s heldout' 'statusline'"
        );
        assert_eq!(
            settings["hooks"]["PreToolUse"][0]["matcher"],
            "Agent|Task|mcp__heldout__milestones"
        );
        assert_eq!(
            settings["hooks"]["SessionStart"][0]["hooks"][0]["args"],
            json!(["hook", "--run", "run '7"])
        );
    }

    #[test]
    fn claude_prompt_appending_stops_at_double_dash_and_only_uses_last_flag() {
        let args = vec![
            "--append-system-prompt".to_owned(),
            "first".to_owned(),
            "--append-system-prompt=last".to_owned(),
            "--".to_owned(),
            "--append-system-prompt=literal".to_owned(),
        ];
        let output = claude_args(&args);
        assert_eq!(output[0..2], ["--system-prompt-snapshot", "off"]);
        assert_eq!(
            output[4],
            "--append-system-prompt=last\n\n".to_owned() + ORCHESTRATOR_PROMPT
        );
        assert_eq!(output[5..], ["--", "--append-system-prompt=literal"]);
        assert_eq!(claude_args(&[])[2], "--append-system-prompt");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn drivers_build_native_commands_and_temporary_antigravity_prompt() {
        let claude = driver_at(
            Path::new("/stub/claude"),
            "claude",
            "r1",
            "continue",
            "claude-opus",
            &["--verbose".to_owned()],
            false,
        )
        .await
        .unwrap();
        let args = strings(&claude.cmd);
        assert_eq!(args[0], "--model");
        assert_eq!(args[1], "claude-opus");
        assert_eq!(args[2], "--mcp-config");
        assert_eq!(
            serde_json::from_str::<Value>(&args[3]).unwrap()["mcpServers"]["heldout"]["args"],
            json!(["mcp", "--run", "r1"])
        );
        assert_eq!(args[4], "--settings");
        let settings: Value = serde_json::from_str(&args[5]).unwrap();
        assert_eq!(
            settings["hooks"]["SessionStart"][0]["hooks"][0]["command"],
            env::current_exe().unwrap().to_string_lossy().as_ref()
        );
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--continue", "--verbose"])
        );
        assert_eq!(env_value(&claude.cmd, "HELDOUT_RUN").as_deref(), Some("r1"));
        assert_eq!(env_value(&claude.cmd, "HELDOUT_AGENT"), None);

        let codex = driver_at(
            Path::new("/stub/codex"),
            "codex",
            "r2",
            "continue",
            "gpt-model",
            &[],
            false,
        )
        .await
        .unwrap();
        let args = strings(&codex.cmd);
        assert_eq!(&args[0..4], ["resume", "--last", "-m", "gpt-model"]);
        assert!(!args.iter().any(|arg| arg.contains("--worker-cwd")));

        let agy = driver_at(
            Path::new("/stub/agy"),
            "agy",
            "r3",
            "resume",
            "agy:gemini-4-neon",
            &[],
            true,
        )
        .await
        .unwrap();
        let args = strings(&agy.cmd);
        assert_eq!(args[0], "--add-dir");
        assert_eq!(args[2], "--no-server");
        assert_eq!(args[3], "--dangerously-skip-permissions");
        let interactive = prepare_driver(
            Path::new("/stub/agy"),
            "agy",
            "r3",
            "resume",
            "gemini-4-neon",
            &["--effort".into(), "high".into()],
            true,
            true,
        )
        .await
        .unwrap();
        let safe = strings(&interactive.cmd);
        assert!(safe.ends_with(&["--effort".into(), "high".into(), "agentview".into()]));
        assert!(!safe.contains(&"--dangerously-skip-permissions".to_owned()));
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--model", "gemini-4-neon"])
        );
        assert!(args.contains(&"agentview".to_owned()));
        let root = agy.workspace.as_ref().unwrap().path();
        assert_eq!(
            fs::read_to_string(root.join("AGENTS.md")).unwrap(),
            ORCHESTRATOR_PROMPT
        );
        let config: Value =
            serde_json::from_slice(&fs::read(root.join(".agents/mcp_config.json")).unwrap())
                .unwrap();
        assert_eq!(
            config["mcpServers"]["heldout"]["args"],
            json!(["mcp", "--run", "r3"])
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn public_preparers_reject_unknown_harnesses_without_path_or_process_access() {
        assert!(
            driver("missing", "r", "new", "m", &[], false)
                .await
                .is_err()
        );
        assert!(
            worker("missing", "r", "w", "m", "low", "p", None, false)
                .await
                .is_err()
        );
    }

    #[test]
    fn workers_load_heldout_tools_on_start_and_resume() {
        for (resume, full) in [(None, false), (Some("saved"), true)] {
            let worker = |harness: &str| {
                let exe = Path::new("/stub").join(harness);
                worker_at(&exe, harness, "r", "w1", "m", "low", "task", resume, full).unwrap()
            };
            let claude = worker("claude");
            let args = strings(&claude.cmd);
            let at = args.iter().position(|a| a == "--mcp-config").unwrap();
            let config: Value = serde_json::from_str(&args[at + 1]).unwrap();
            assert_eq!(config["mcpServers"]["heldout"]["alwaysLoad"], true);
            assert!(env_value(&claude.cmd, "ENABLE_TOOL_SEARCH").is_none());

            let codex = strings(&worker("codex").cmd);
            assert!(codex.windows(2).any(|pair| {
                pair == ["-c", r#"mcp_servers.heldout.omit_tools_from=["deferred"]"#]
            }));
        }
    }

    #[test]
    fn worker_commands_keep_sandbox_full_access_and_resume_rules() {
        let exe = Path::new("/stub/claude");
        let ordinary = worker_at(
            exe, "claude", "r1", "w1", "opus", "high", "say 'hi'", None, false,
        )
        .unwrap();
        let args = strings(&ordinary.cmd);
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--permission-mode", "acceptEdits"])
        );
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--strict-mcp-config", "--allowedTools"])
        );
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--input-format", "stream-json"])
        );
        assert!(args.contains(&"--replay-user-messages".into()));
        assert!(!args.iter().any(|arg| arg.contains("say 'hi'")));
        let input: Value = serde_json::from_str(ordinary.input.as_deref().unwrap()).unwrap();
        assert_eq!(input["type"], "user");
        assert_eq!(input["message"]["role"], "user");
        assert!(
            input["message"]["content"]
                .as_str()
                .unwrap()
                .starts_with("say 'hi'\n\nDo your task yourself, even when it is a lot of work:",)
        );
        assert!(!args.contains(&"--resume".to_owned()));

        let resumed = worker_at(
            exe,
            "claude",
            "r1",
            "w1",
            "opus",
            "high",
            "again",
            Some("native id"),
            true,
        )
        .unwrap();
        let args = strings(&resumed.cmd);
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--resume", "native id"])
        );
        assert!(args.contains(&"--dangerously-skip-permissions".to_owned()));
        assert!(!args.contains(&"--strict-mcp-config".to_owned()));

        let codex = worker_at(
            Path::new("/stub/codex"),
            "codex",
            "r1",
            "w1",
            "gpt",
            "low",
            "task",
            None,
            false,
        )
        .unwrap();
        let args = strings(&codex.cmd);
        assert!(
            args.windows(2)
                .any(|pair| pair == ["-s", "workspace-write"])
        );
        assert!(args.contains(&"--ignore-user-config".to_owned()));
        assert!(
            args.contains(
                &"mcp_servers.heldout.default_tools_approval_mode=\"approve\"".to_owned()
            )
        );

        let resumed = worker_at(
            Path::new("/stub/codex"),
            "codex",
            "r1",
            "w1",
            "gpt",
            "low",
            "task",
            Some("thread 3"),
            false,
        )
        .unwrap();
        let args = strings(&resumed.cmd);
        assert!(
            args.windows(2)
                .any(|pair| pair == ["-c", "sandbox_mode=\"workspace-write\""])
        );
        assert!(args.windows(2).any(|pair| pair == ["resume", "--json"]));
        assert_eq!(args.last().unwrap(), "-");
        assert!(resumed.input.unwrap().starts_with("task\n"));
        assert!(args.contains(&"thread 3".to_owned()));

        let full = worker_at(
            Path::new("/stub/codex"),
            "codex",
            "r1",
            "w1",
            "gpt",
            "low",
            "task",
            None,
            true,
        )
        .unwrap();
        assert!(
            strings(&full.cmd).contains(&"--dangerously-bypass-approvals-and-sandbox".to_owned())
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn signal_tools_need_no_permission_beyond_the_heldout_ones() {
        let flag = |args: &[String], name: &str| {
            let at = args.iter().position(|arg| arg == name)?;
            args.get(at + 1).cloned()
        };
        let claude = |full| {
            let exe = Path::new("/stub/claude");
            let worker = worker_at(
                exe, "claude", "r1", "w1", "opus", "high", "task", None, full,
            );
            strings(&worker.unwrap().cmd)
        };
        // The wildcard already lets a sandboxed worker call every tool of the Heldout server.
        let sandboxed = claude(false);
        assert!(
            flag(&sandboxed, "--allowedTools")
                .unwrap()
                .split(',')
                .any(|name| name == "mcp__heldout__*")
        );
        let full = claude(true);
        assert!(full.contains(&"--dangerously-skip-permissions".to_owned()));
        assert!(flag(&full, "--allowedTools").is_none());
        // The driver is given no permission flags, and its tool list never shows the signal tools.
        let driver = driver_at(
            Path::new("/stub/claude"),
            "claude",
            "r1",
            "new",
            "opus",
            &[],
            false,
        )
        .await
        .unwrap();
        let driver = strings(&driver.cmd);
        for name in [
            "--allowedTools",
            "--permission-mode",
            "--dangerously-skip-permissions",
        ] {
            assert!(!driver.contains(&name.to_owned()), "{name}");
        }
        let other = |harness: &str| {
            let exe = Path::new("/stub").join(harness);
            let worker = worker_at(&exe, harness, "r1", "w1", "m", "low", "task", None, false);
            strings(&worker.unwrap().cmd)
        };
        // Codex approves the whole Heldout server. Antigravity asks its own policy about it.
        let codex = other("codex");
        assert!(
            codex.contains(
                &"mcp_servers.heldout.default_tools_approval_mode=\"approve\"".to_owned()
            )
        );
        let agy = other("agy");
        assert!(!agy.contains(&"--dangerously-skip-permissions".to_owned()));
        // No harness names either tool, so none was given more than it had.
        for args in [&sandboxed, &full, &driver, &codex, &agy] {
            assert!(
                !args.iter().any(
                    |arg| arg.contains("heldout__say") || arg.contains("heldout__worker_state")
                )
            );
        }
    }

    #[test]
    fn the_worker_note_keeps_its_start_and_names_the_signal_tools_without_a_worker_argument() {
        let note = worker_note("w7", "claude");
        assert!(note.contains("Stay available"));
        for harness in ["agy", "codex"] {
            let note = worker_note("w7", harness);
            assert!(note.contains("end your turn") && !note.contains("Stay available"));
        }
        assert!(note.starts_with("\n\nDo your task yourself, even when it is a lot of work:"));
        for text in [note.as_str(), ORCHESTRATOR_PROMPT] {
            assert!(text.contains("by exact PID. Never use pkill, killall or kill with a pattern"));
        }
        assert!(note.contains("with agent \"w7\"") && !note.contains("HELDOUT_AGENT_ID"));
        let signals: Vec<_> = note
            .lines()
            .filter(|line| line.contains("\"say\"") || line.contains("\"worker_state\""))
            .collect();
        assert_eq!(signals.len(), 2, "{note}");
        // Heldout knows which worker is calling, so the note never tells it to pass an agent.
        assert!(signals.iter().all(|line| !line.contains("agent")));
    }

    #[test]
    fn a_worker_bypasses_its_harness_policy_only_with_full_access() {
        for (harness, bypass) in [
            ("claude", "--dangerously-skip-permissions"),
            ("codex", "--dangerously-bypass-approvals-and-sandbox"),
            ("agy", "--dangerously-skip-permissions"),
        ] {
            for (resume, full) in [
                (None, false),
                (Some("saved"), false),
                (None, true),
                (Some("saved"), true),
            ] {
                let case = format!("{harness} resume={resume:?} full={full}");
                let exe = Path::new("/stub").join(harness);
                let worker =
                    worker_at(&exe, harness, "r1", "w1", "m", "low", "task", resume, full).unwrap();
                let args = strings(&worker.cmd);
                let after = |name: &str| {
                    let at = args.iter().position(|arg| arg == name)?;
                    Some(args[at + 1].as_str())
                };
                let bypasses: Vec<_> = args
                    .iter()
                    .filter(|arg| arg.starts_with("--dangerously"))
                    .collect();
                assert_eq!(bypasses, if full { vec![bypass] } else { vec![] }, "{case}");
                let (limit, expected) = match harness {
                    "claude" => (after("--permission-mode"), Some("acceptEdits")),
                    "codex" if resume.is_some() => (
                        args.iter()
                            .map(String::as_str)
                            .find(|arg| arg.starts_with("sandbox_mode")),
                        Some("sandbox_mode=\"workspace-write\""),
                    ),
                    "codex" => (after("-s"), Some("workspace-write")),
                    "agy" => (
                        args.iter().find(|a| *a == "--sandbox").map(String::as_str),
                        Some("--sandbox"),
                    ),
                    _ => unreachable!(),
                };
                assert_eq!(limit, expected.filter(|_| !full), "{case}");
                // Claude workers always carry the hooks that report their subagents.
                if full && harness == "claude" {
                    let settings: Value =
                        serde_json::from_str(after("--settings").unwrap()).unwrap();
                    let keys: Vec<_> = settings.as_object().unwrap().keys().collect();
                    assert_eq!(keys, ["hooks"], "{case}");
                    let hook = &settings["hooks"]["SubagentStart"][0]["hooks"][0];
                    assert_eq!(
                        hook["args"],
                        json!(["hook", "--run", "r1", "--agent", "w1"])
                    );
                }
                if full {
                    assert!(
                        harness == "claude" || after("--settings").is_none(),
                        "{case}"
                    );
                    assert!(env_value(&worker.cmd, "TMPDIR").is_none(), "{case}");
                }
                if harness == "claude" && !full {
                    let mut settings: Value =
                        serde_json::from_str(after("--settings").unwrap()).unwrap();
                    assert!(settings.as_object_mut().unwrap().remove("hooks").is_some());
                    assert_eq!(
                        settings,
                        json!({"sandbox": {"enabled": true, "autoAllowBashIfSandboxed": true,
                            "allowUnsandboxedCommands": false, "failIfUnavailable": true,
                            "network": {"allowedDomains": [], "allowLocalBinding": true}}})
                    );
                    assert_eq!(after("--permission-prompts"), Some("none"));
                    assert_eq!(after("--setting-sources"), Some("project,local"));
                }
            }
        }
    }

    fn sandboxed_worker(harness: &str, resume: Option<&str>) -> Prepared {
        let exe = Path::new("/stub").join(harness);
        worker_at(&exe, harness, "r1", "w1", "m", "low", "task", resume, false).unwrap()
    }

    #[test]
    fn claude_sandbox_preapproves_only_web_endpoints_from_the_task() {
        let prompt = "Fetch [doc](https://Docs.Example.org/file?key=secret) then https://docs.example.org.
            Also http://example.org:8080/ and https://*.example.org/ and http://127.0.0.1/ and http://dev.local/";
        for resume in [None, Some("saved")] {
            let worker = worker_at(
                Path::new("/stub/claude"),
                "claude",
                "r",
                "w1",
                "m",
                "low",
                prompt,
                resume,
                false,
            )
            .unwrap();
            let args = strings(&worker.cmd);
            let settings = args.windows(2).find(|p| p[0] == "--settings").unwrap();
            let settings: Value = serde_json::from_str(&settings[1]).unwrap();
            assert_eq!(
                settings["sandbox"]["network"]["allowedDomains"],
                json!(["docs.example.org:443", "example.org:8080"])
            );
            assert!(!args.iter().any(|a| a.contains("secret")));
        }
    }

    #[test]
    fn claude_approves_web_and_build_tools_inside_the_sandbox() {
        for resume in [None, Some("saved")] {
            let worker = sandboxed_worker("claude", resume);
            let args = strings(&worker.cmd);
            let tools = args.windows(2).find(|a| a[0] == "--allowedTools").unwrap();
            assert_eq!(
                tools[1].split(',').collect::<Vec<_>>(),
                [
                    "Edit",
                    "Write",
                    "NotebookEdit",
                    "mcp__heldout__*",
                    "WebSearch",
                    "WebFetch",
                    "Bash(cargo *)",
                    "Bash(curl *)",
                ]
            );
            assert!(!args.iter().any(|a| a == "--add-dir"));
        }
    }

    #[test]
    fn codex_uses_live_search_and_workspace_network_even_without_user_config() {
        for resume in [None, Some("saved")] {
            let worker = sandboxed_worker("codex", resume);
            let args = strings(&worker.cmd);
            assert!(args.iter().any(|a| a == "--ignore-user-config"));
            for setting in [
                "web_search=\"live\"",
                "sandbox_workspace_write.network_access=true",
                "sandbox_workspace_write.exclude_slash_tmp=true",
                "sandbox_workspace_write.exclude_tmpdir_env_var=false",
            ] {
                assert!(args.windows(2).any(|a| a == ["-c", setting]), "{setting}");
            }
            assert!(
                !args
                    .iter()
                    .any(|a| a == "--add-dir" || a.contains("writable_roots"))
            );
        }
    }

    #[test]
    fn agy_grants_url_access_and_read_only_toolchains_per_session() {
        for resume in [None, Some("saved")] {
            let worker = sandboxed_worker("agy", resume);
            let args = strings(&worker.cmd);
            let flag = |name| &args.windows(2).find(|a| a[0] == name).unwrap()[1];
            let path = Path::new(flag("--add-dir")).join(".agents/mcp_config.json");
            let config: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            let settings: Value = serde_json::from_str(flag("--settings")).unwrap();
            assert_eq!(settings["allowNonWorkspaceAccess"], false);
            let grants = settings["permissions"]["allow"].as_array().unwrap();
            assert!(grants.contains(&json!("read_url(*)")));
            assert!(grants.contains(&json!("download_url(*)")));
            for name in [
                "milestones",
                "tell_parent",
                "tell_worker",
                "worker_state",
                "say",
                "commit",
                "task_queue",
            ] {
                assert!(
                    grants.contains(&json!(format!("mcp(heldout/{name})"))),
                    "{name}"
                );
                assert_eq!(
                    config["mcpServers"]["heldout"]["tools"][name]["eager"],
                    true
                );
            }
            assert!(config["mcpServers"]["heldout"]["tools"]["task_grade"].is_null());
            for name in [
                "worker_send",
                "worker_stop",
                "task_grade",
                "queue_extend",
                "show",
            ] {
                assert!(
                    !grants.contains(&json!(format!("mcp(heldout/{name})"))),
                    "{name}"
                );
            }
            for rule in grants {
                let rule = rule.as_str().unwrap();
                assert!(
                    matches!(rule, "read_url(*)" | "download_url(*)")
                        || (rule.starts_with("mcp(heldout/") && !rule.contains('*'))
                        || (rule.starts_with("read_file(/") && !rule.contains('*')),
                    "{rule}"
                );
            }
            assert_eq!(
                Path::new(flag("--add-dir")),
                worker.workspace.as_ref().unwrap().path()
            );
        }
    }

    #[test]
    fn agy_toolchain_grants_cover_defaults_and_custom_roots_without_opening_home() {
        let home = Path::new("/fixture/local builder");
        let settings = agy_worker_settings(Some(home), |key| match key {
            "CARGO_HOME" => Some("/tools/cargo".into()),
            "VOLTA_HOME" => Some(home.into()),
            "NVM_DIR" => Some("/".into()),
            _ => None,
        });
        let rules = settings["permissions"]["allow"].as_array().unwrap();
        let others = rules.iter().filter(|rule| {
            let rule = rule.as_str().unwrap();
            !rule.starts_with("mcp(heldout/")
        });
        assert_eq!(
            json!(others.collect::<Vec<_>>()),
            json!([
                "read_url(*)",
                "download_url(*)",
                "read_file(/tools/cargo/bin)",
                "read_file(/tools/cargo/registry)",
                "read_file(/tools/cargo/git)",
                "read_file(/fixture/local builder/.rustup)",
                "read_file(/fixture/local builder/.nvm)",
                "read_file(/fixture/local builder/.volta)"
            ])
        );
    }

    #[test]
    fn attempts_share_run_tmp_and_build_in_their_own_checkout() {
        let dir = crate::workspace::run_dir("r1").unwrap();
        assert!(!dir.join("target").exists());
        for harness in ["claude", "codex", "agy"] {
            for full in [true, false] {
                for resume in [None, Some("s")] {
                    let mut worker = worker_at(
                        Path::new(harness),
                        harness,
                        "r1",
                        "w1",
                        "m",
                        "low",
                        "task",
                        resume,
                        full,
                    )
                    .unwrap();
                    worker.cmd.env("CARGO_TARGET_DIR", "/shared");
                    crate::workspace::environment(&mut worker.cmd, &dir);
                    assert_eq!(env_value(&worker.cmd, "CARGO_TARGET_DIR"), None);
                    for name in ["TMPDIR", "CLAUDE_CODE_TMPDIR"] {
                        assert_eq!(
                            env_value(&worker.cmd, name).unwrap(),
                            dir.join("tmp").to_str().unwrap()
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn agy_workspace_is_private_and_the_prompt_stays_out_of_the_arguments() {
        let prepared = worker_at(
            Path::new("/stub/agy"),
            "agy",
            "r1",
            "w3",
            "gemini-4-neon",
            "xhigh",
            "prompt with spaces",
            Some("conversation 1"),
            false,
        )
        .unwrap();
        let args = strings(&prepared.cmd);
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--conversation", "conversation 1"])
        );
        assert!(args.contains(&"gemini-4-neon".to_owned()));
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--input-format", "stream-json"])
        );
        assert!(!args.iter().any(|arg| arg.contains("prompt with spaces")));
        // One record on one line, in the shape the desktop chat sends.
        let input = prepared.input.as_deref().unwrap();
        assert_eq!(input.find('\n'), Some(input.len() - 1));
        let message: Value = serde_json::from_str(input).unwrap();
        assert_eq!(message["event"], "user");
        assert!(
            message["message"]["content"]
                .as_str()
                .unwrap()
                .starts_with("prompt with spaces\n\nDo your task yourself")
        );
        let root = prepared.workspace.as_ref().unwrap().path().to_path_buf();
        assert!(root.join(".agents/mcp_config.json").is_file());
        assert!(!root.join("AGENTS.md").exists());
        let config: Value =
            serde_json::from_slice(&fs::read(root.join(".agents/mcp_config.json")).unwrap())
                .unwrap();
        assert_eq!(config["mcpServers"]["heldout"]["args"][3], "--agent");
        assert_eq!(config["mcpServers"]["heldout"]["args"][4], "w3");
        drop(prepared);
        assert!(!root.exists());
    }

    fn codex_stub(exe: &Path) {
        // Reuse the executable so cold script launches do not consume the
        // config/read deadline when other tests are spawning processes.
        let script = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/codex-config.sh"
        );
        std::os::unix::fs::symlink(script, exe).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn slow_codex_startup_preserves_instructions_and_reports_a_stalled_server() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("codex");
        codex_stub(&exe.with_extension("server"));
        let mut gate = gated_client(&exe, r#"exec "$0.server" "$@""#);
        let read = || codex_instructions(&exe, dir.path(), &[], None);
        let error = read().await.unwrap_err();
        assert!(error.is::<tokio::time::error::Elapsed>());
        let reason = error.to_string();
        assert!(reason.contains("timed out") && reason.contains("developer instructions"));
        assert!(reason.contains(exe.to_str().unwrap()));

        let config = read();
        tokio::pin!(config);
        assert!(futures_util::poll!(&mut config).is_pending());
        tokio::time::advance(Duration::from_secs(6)).await;
        tokio::time::resume();
        writeln!(gate, "ready").unwrap();
        let (instructions, source) = config.await.unwrap();
        assert_eq!(instructions.as_deref(), Some("user"));
        assert_eq!(source.as_deref(), Some("user"));
    }

    #[tokio::test]
    async fn desktop_streams_use_the_relay_in_the_chat_directory() {
        let heldout = Path::new("/opt/My Apps/heldout");
        let cwd = Path::new("/work/selected project 文");
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("driver");
        executable(&stub, "#!/bin/sh\nexit 1\n");
        for harness in ["claude", "agy"] {
            let prepared = desktop_stream(StreamTurn {
                exe: Some(&stub),
                path: dir.path().as_os_str(),
                heldout,
                cwd,
                harness,
                run: "r7",
                model: "model",
                effort: "high",
                resume: Some("saved"),
                orchestrate: true,
            })
            .await
            .unwrap();
            let args = strings(&prepared.cmd);
            let config: Value = if harness == "claude" {
                let at = args.iter().position(|s| s == "--mcp-config").unwrap();
                serde_json::from_str(&args[at + 1]).unwrap()
            } else {
                let at = args.iter().position(|s| s == "--add-dir").unwrap();
                let path = Path::new(&args[at + 1]).join(".agents/mcp_config.json");
                serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
            };
            assert_eq!(prepared.cmd.as_std().get_current_dir(), Some(cwd));
            let mut expected =
                json!({"command":heldout,"args":["mcp","--run","r7","--worker-cwd",cwd]});
            if harness == "claude" {
                expected["alwaysLoad"] = true.into();
                assert!(env_value(&prepared.cmd, "ENABLE_TOOL_SEARCH").is_none());
            } else {
                let tools = &config["mcpServers"]["heldout"]["tools"];
                for name in ["task_queue", "worker_send", "task_grade", "rubric_guide"] {
                    assert_eq!(tools[name]["eager"], true);
                }
                expected["tools"] = tools.clone();
            }
            assert_eq!(config, json!({"mcpServers":{"heldout":expected}}));
        }
    }

    #[tokio::test]
    async fn desktop_agy_grants_only_heldout_orchestration_in_headless_mode() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("agy");
        executable(&stub, "#!/bin/sh\nexit 1\n");
        for orchestrate in [true, false] {
            let prepared = desktop_stream(StreamTurn {
                exe: Some(&stub),
                path: dir.path().as_os_str(),
                heldout: Path::new("/opt/My Apps/heldout"),
                cwd: Path::new("/work/chat"),
                harness: "agy",
                run: "r7",
                model: "gemini-4-neon",
                effort: "medium",
                resume: Some("saved"),
                orchestrate,
            })
            .await
            .unwrap();
            let args = strings(&prepared.cmd);
            assert!(!args.iter().any(|a| a == "--dangerously-skip-permissions"));
            let settings = args.windows(2).find(|a| a[0] == "--settings");
            assert_eq!(settings.is_some(), orchestrate);
            // Its own question tool reaches nobody here, whether it leads or not.
            let root = prepared.workspace.as_ref().unwrap().path();
            let rules = fs::read_to_string(root.join("AGENTS.md")).unwrap();
            assert_eq!(rules.contains(ORCHESTRATOR_PROMPT), orchestrate);
            assert_eq!(rules.contains(DESKTOP_PROMPT), orchestrate);
            assert!(rules.ends_with(AGY_PROMPT));
            if let Some(pair) = settings {
                let config: Value = serde_json::from_str(&pair[1]).unwrap();
                let rules = config["permissions"]["allow"].as_array().unwrap();
                for tool in [
                    "task_queue",
                    "worker_stop",
                    "report_failure",
                    "show",
                    "handoff",
                ] {
                    assert!(
                        rules.contains(&json!(format!("mcp(heldout/{tool})"))),
                        "{tool}"
                    );
                }
                assert!(rules.iter().all(|r| {
                    let rule = r.as_str().unwrap();
                    rule.starts_with("mcp(heldout/") && !rule.contains('*')
                }));
            }
        }
    }

    #[tokio::test]
    async fn desktop_codex_uses_the_cli_and_inherits_project_instructions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().as_os_str();
        let codex = dir.path().join("codex stub");
        let heldout = dir.path().join("heldout \"cli\"");
        let cwd = dir.path().join("project");
        std::os::unix::fs::symlink("/bin/sh", dir.path().join("sh")).unwrap();
        codex_stub(&codex);
        let probe_path = codex.with_extension("path");
        fs::write(&probe_path, "").unwrap();
        executable(&heldout, "#!/bin/sh\nexit 1\n");
        fs::create_dir(&cwd).unwrap();

        let mut command = desktop_codex(Some(&codex), &heldout, &cwd, "r7", path, true)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(probe_path).unwrap(),
            path.to_str().unwrap()
        );
        assert_eq!(command.as_std().get_program(), codex.as_os_str());
        assert_eq!(command.as_std().get_current_dir(), Some(cwd.as_path()));
        assert_eq!(env_value(&command, "PATH").as_deref(), path.to_str());
        assert_eq!(env_value(&command, "HELDOUT_RUN").as_deref(), Some("r7"));
        assert_eq!(env_value(&command, "HELDOUT_AGENT"), None);
        assert_eq!(
            env_value(&command, "OTEL_RESOURCE_ATTRIBUTES").as_deref(),
            Some(
                format!(
                    "heldout.auth={},heldout.run=r7",
                    crate::local::telemetry_key().unwrap()
                )
                .as_str()
            )
        );

        let args = strings(&command);
        assert_eq!(args[0], "app-server");
        let overrides = args[1..]
            .chunks(2)
            .map(|pair| {
                assert_eq!(pair[0], "-c");
                pair[1].as_str()
            })
            .collect::<Vec<_>>()
            .join("\n");
        let config: Value = toml::from_str(&overrides).unwrap();
        let server = &config["mcp_servers"]["heldout"];
        assert_eq!(server["command"], json!(heldout));
        assert_eq!(
            server["args"],
            json!(["mcp", "--run", "r7", "--worker-cwd", cwd])
        );
        assert_eq!(server["default_tools_approval_mode"], "approve");
        assert_eq!(server["omit_tools_from"], json!(["deferred"]));
        for key in ["HELDOUT_HOME", "HELDOUT_HTTP_PORT", "HELDOUT_OTLP_PORT"] {
            assert!(server["env_vars"].as_array().unwrap().contains(&json!(key)));
        }
        assert_eq!(config["otel"]["log_user_prompt"], false);
        assert_eq!(
            config["otel"]["exporter"]["otlp-http"],
            json!({"endpoint": format!("{}/v1/logs",otlp_url()), "protocol": "binary"})
        );
        assert_eq!(
            config["developer_instructions"],
            format!(
                "project\n\n{}\n\n{ORCHESTRATOR_PROMPT}",
                DESKTOP_PROMPT.trim()
            )
        );

        let mut child = command.spawn().unwrap();
        assert!(child.stdin.is_some() && child.stdout.is_some());
        assert!(child.stderr.is_none());
        child.kill().await.unwrap();
    }

    #[tokio::test]
    async fn desktop_codex_without_orchestration_skips_the_probe_and_prompt() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path();
        let codex = cwd.join("codex");
        let heldout = cwd.join("heldout");
        executable(&codex, "#!/bin/sh\n: > \"$0.probed\"\nexit 1\n");

        let command = desktop_codex(Some(&codex), &heldout, cwd, "r7", cwd.as_os_str(), false)
            .await
            .unwrap();
        assert!(!cwd.join("codex.probed").exists());
        assert_eq!(env_value(&command, "PATH").as_deref(), cwd.to_str());
        assert_eq!(env_value(&command, "HELDOUT_RUN").as_deref(), Some("r7"));
        let args = strings(&command);
        assert_eq!(args[0], "app-server");
        assert_eq!(
            &args[1..],
            codex_config(
                heldout.to_str().unwrap(),
                &desktop_mcp_args("r7", cwd.to_str().unwrap())
            )
            .unwrap()
        );
    }

    #[tokio::test]
    async fn desktop_codex_rejects_relative_heldout_and_failed_config_reads() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path();
        let path = cwd.as_os_str();
        let codex = cwd.join("codex");
        executable(&codex, "#!/bin/sh\nexit 1\n");
        let error = desktop_codex(Some(&codex), Path::new("heldout"), cwd, "r7", path, true)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("absolute"));

        let heldout = cwd.join("heldout");
        let error = desktop_codex(Some(&codex), &heldout, cwd, "r7", path, true)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("developer instructions"));
    }

    #[tokio::test]
    async fn ownership_and_independent_review_reach_each_driver_once_unless_disabled() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("harness");
        codex_stub(&exe);
        for harness in ["claude", "codex", "agy"] {
            for session in ["new", "continue", "resume"] {
                for enabled in [true, false] {
                    let prepared =
                        driver_at(&exe, harness, "fixture", session, "model", &[], enabled)
                            .await
                            .unwrap();
                    let mut context = strings(&prepared.cmd).join("\n");
                    if let Some(workspace) = &prepared.workspace {
                        let instructions = workspace.path().join("AGENTS.md");
                        assert_eq!(instructions.exists(), enabled);
                        if enabled {
                            context.push_str(&fs::read_to_string(instructions).unwrap());
                        }
                    }
                    for rule in [
                        "Keep connected work with one agent",
                        "When a task fails, read why, then task_retry or task_cancel",
                        "You choose the model of every task",
                        "Effort is a separate choice",
                        "collect findings before sharing reviewers' conclusions",
                    ] {
                        assert_eq!(
                            context.matches(rule).count(),
                            usize::from(enabled),
                            "{harness} {session} enabled={enabled} {rule}"
                        );
                    }
                }
            }
        }
        assert_eq!(append_prompt(ORCHESTRATOR_PROMPT), ORCHESTRATOR_PROMPT);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn codex_resolves_cli_overrides_profiles_and_end_of_options_through_stub() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("codex");
        codex_stub(&exe);
        let codex_home = dir.path().join("codex-home");
        fs::create_dir_all(&codex_home).unwrap();
        fs::write(
            codex_home.join("test.config.toml"),
            "developer_instructions = 'profile instructions'",
        )
        .unwrap();
        let target = dir.path().join("project");
        fs::create_dir(&target).unwrap();

        let cli = codex_args(
            &exe,
            &[
                "-c".to_owned(),
                "developer_instructions=first".to_owned(),
                "--config=developer_instructions=last".to_owned(),
                "--profile".to_owned(),
                "test".to_owned(),
                "--cd".to_owned(),
                target.to_string_lossy().into_owned(),
                "--".to_owned(),
                "-c".to_owned(),
                "literal".to_owned(),
            ],
            Some(&codex_home),
        )
        .await
        .unwrap();
        assert_eq!(cli[0], "-c");
        assert_eq!(
            cli[1],
            format!(
                "developer_instructions={}",
                serde_json::to_string(&("last\n\n".to_owned() + ORCHESTRATOR_PROMPT)).unwrap()
            )
        );
        assert_eq!(
            &cli[2..],
            [
                "--profile".to_owned(),
                "test".to_owned(),
                "--cd".to_owned(),
                target.to_string_lossy().into_owned(),
                "--".to_owned(),
                "-c".to_owned(),
                "literal".to_owned(),
            ]
        );

        let project = codex_args(
            &exe,
            &[
                "--profile".into(),
                "test".into(),
                "--cd".into(),
                target.to_string_lossy().into_owned(),
            ],
            Some(&codex_home),
        )
        .await
        .unwrap();
        assert_eq!(
            project[1],
            format!(
                "developer_instructions={}",
                serde_json::to_string(&append_prompt("project")).unwrap()
            )
        );

        let profile = codex_args(
            &exe,
            &["--profile".to_owned(), "test".to_owned()],
            Some(&codex_home),
        )
        .await
        .unwrap();
        assert_eq!(
            profile[1],
            format!(
                "developer_instructions={}",
                serde_json::to_string(
                    &("profile instructions\n\n".to_owned() + ORCHESTRATOR_PROMPT)
                )
                .unwrap()
            )
        );
        assert_eq!(&profile[2..], ["--profile", "test"]);
    }

    #[test]
    fn executable_lookup_uses_only_executable_path_stubs() {
        let dir = tempfile::tempdir().unwrap();
        let stub = dir.path().join("claude");
        executable(&stub, "#!/bin/sh\nexit 0\n");
        let dirs = vec![dir.path().to_owned()];
        assert_eq!(versions::candidates("claude", dirs.clone()), vec![stub]);
        assert!(versions::candidates("codex", dirs).is_empty());
    }
}
