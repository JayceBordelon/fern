use anyhow::{Context, Result, bail, ensure};
use fern::{
    VERSION, account, client, commands, daemon, daemon_url, ensure_daemon, harness, transport,
};
use serde_json::json;
use std::{
    env,
    ffi::OsString,
    io::{self, IsTerminal},
    os::unix::{
        fs::PermissionsExt,
        process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;

mod models;

const HELP: &str = include_str!(concat!(env!("OUT_DIR"), "/help.txt"));
// Flags that take no value. Other supported options take the next argument.
const BOOLEAN: [&str; 8] = [
    "claude-channel",
    "no-orchestrator",
    "new",
    "continue",
    "resume",
    "help",
    "version",
    "clear",
];
#[derive(Default)]
struct Args {
    positional: Vec<String>,
    rest: Vec<String>,
    flags: std::collections::HashMap<String, String>,
}
impl Args {
    fn has(&self, key: &str) -> bool {
        self.flags.contains_key(key)
    }
    fn get(&self, key: &str) -> Option<&str> {
        self.flags.get(key).map(String::as_str)
    }
    fn parse(args: impl IntoIterator<Item = String>) -> Result<Self> {
        let mut parsed = Self::default();
        let mut it = args.into_iter();
        while let Some(arg) = it.next() {
            if arg == "--" {
                parsed.rest = it.collect();
                break;
            }
            let key = match arg.as_str() {
                "-v" => "version",
                "-h" => "help",
                s if s.starts_with("--") => &s[2..],
                s if s.starts_with('-') && s != "-" => bail!("unknown option {s}."),
                _ => {
                    parsed.positional.push(arg);
                    continue;
                }
            };
            let value = if BOOLEAN.contains(&key) {
                String::new()
            } else if matches!(
                key,
                "attach"
                    | "driver"
                    | "model"
                    | "run"
                    | "agent"
                    | "worker-cwd"
                    | "after"
                    | "share-failures"
            ) {
                it.next()
                    .filter(|v| !v.starts_with('-'))
                    .with_context(|| format!("--{key} needs a value"))?
            } else {
                bail!("unknown option --{key}. Put harness flags after --.");
            };
            parsed.flags.insert(key.into(), value);
        }
        ensure!(
            !parsed.has("claude-channel") || parsed.positional.first().is_some_and(|s| s == "mcp"),
            "--claude-channel is only for fern mcp. Set FERN_CLAUDE_CHANNEL=1 for a terminal Claude Orchestrator."
        );
        Ok(parsed)
    }
}
struct Desktop<'a> {
    workspace: &'a Path,
    attach: Option<&'a str>,
    solo: bool,
}
fn desktop_command(mode: Desktop<'_>, bin: Option<OsString>, fern: Option<&Path>) -> Command {
    const APP: &str = "fern-desktop";
    let program = bin
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let sibling = fern?.with_file_name(APP);
            let meta = sibling.metadata().ok()?;
            (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(sibling)
        })
        .unwrap_or_else(|| APP.into());
    let mut command = Command::new(program);
    if mode.solo {
        command.arg("--no-orchestrator");
    }
    command.arg("--workspace").arg(mode.workspace);
    if let Some(run) = mode.attach {
        command.args(["--attach", run]);
    }
    command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}
fn launch_desktop(mode: Desktop<'_>) -> Result<()> {
    let mut command = desktop_command(
        mode,
        env::var_os("FERN_DESKTOP_BIN"),
        env::current_exe().ok().as_deref(),
    );
    if let Err(err) = command.spawn() {
        bail!(
            "could not open {}: {err}. Set FERN_DESKTOP_BIN to the app executable.",
            command.as_std().get_program().to_string_lossy()
        );
    }
    Ok(())
}
async fn pull() {
    let _ = client()
        .post(format!("{}/sync/pull", daemon_url()))
        .timeout(Duration::from_secs(5))
        .send()
        .await;
}
fn desktop_driver(args: &Args) -> Result<(String, String, String)> {
    let harness = args.get("driver").context("Missing harness")?;
    let model = args.get("model").context("Missing model")?;
    ensure!(
        fern::router::driver_model(harness, model),
        "Unavailable model for this harness"
    );
    let run = args.get("run").context("Missing run")?;
    ensure!(
        run.len() == 33 && run.starts_with('r') && run[1..].bytes().all(|v| v.is_ascii_hexdigit()),
        "Invalid run"
    );
    Ok((harness.to_owned(), model.to_owned(), run.to_owned()))
}

async fn start(args: &Args) -> Result<i32> {
    let desktop = if args.positional.first().is_some_and(|s| s == "session") {
        Some(desktop_driver(args)?)
    } else {
        None
    };
    let (_, fresh) = account::signed_in().await?;
    if fresh {
        commands::harness_logins().await?
    }
    let pref = account::load_pref(true).await?;
    let default = pref.as_ref().and_then(|p| {
        Some((
            p["harness"].as_str()?.to_owned(),
            p["model"].as_str()?.to_owned(),
        ))
    });
    let tty = io::stdin().is_terminal();
    let mut picker = commands::Picker::default();
    let (driver, model) = if let Some((driver, model, _)) = &desktop {
        (driver.clone(), model.clone())
    } else if let Some(pair) = default {
        pair
    } else {
        ensure!(
            tty,
            "no default set. Run fern in a terminal or fern pref <harness> <model>."
        );
        let Some(choice) = picker.pick_default().await? else {
            return Ok(0);
        };
        let Some(save) = picker
            .select(
                "Save as your default?",
                &["No, this session only", "Yes, skip the picker next time"],
            )
            .await?
        else {
            return Ok(0);
        };
        if save == 1 {
            let share =
                account::SHARING && pref.as_ref().is_some_and(|p| p["share_failures"] == true);
            let next =
                json!({"version":2,"harness":choice.0,"model":choice.1,"share_failures":share});
            account::save_pref(&next).await?;
            account::sync_pref(&next).await?;
        }
        choice
    };
    let session = if args.has("continue") {
        "continue"
    } else if args.has("resume") {
        "resume"
    } else if args.has("new") || !tty {
        "new"
    } else {
        let Some(n) = picker
            .select(
                "Session",
                &["a new one", "continue the last one", "pick a recent one"],
            )
            .await?
        else {
            return Ok(0);
        };
        ["new", "continue", "resume"][n]
    };
    drop(picker);
    let run = desktop
        .as_ref()
        .map(|(_, _, run)| run.clone())
        .unwrap_or_else(|| format!("r{}", uuid::Uuid::new_v4().simple()));
    let mut prepared = if desktop.is_some() {
        harness::interactive_driver(
            &driver,
            &run,
            session,
            &model,
            &args.rest,
            !args.has("no-orchestrator"),
        )
        .await?
    } else {
        harness::driver(
            &driver,
            &run,
            session,
            &model,
            &args.rest,
            !args.has("no-orchestrator"),
        )
        .await?
    };
    ensure_daemon().await?;
    if let Ok(workspace) =
        env::current_dir().and_then(|dir| fern::local::workspace_id(&dir).map_err(io::Error::other))
    {
        let data = json!({"op":"append","workspace_id":workspace,"profile_id":"local",
            "event_id":uuid::Uuid::new_v4().to_string(),"source":"cli","kind":"session.opened",
            "run_id":run,"agent_id":"driver","harness":driver,"model":model});
        if fern::local::request("ledger", data).await.is_err() {
            eprintln!("fern: Local session history is unavailable.");
        }
    }
    let refresh = tokio::spawn(pull());
    eprintln!(
        "fern: {} · {} · run {run}",
        commands::driver_name(&driver),
        commands::model_name(&model)
    );
    // Let the daemon accept the request. The harness need not wait for a network round trip.
    let _ = tokio::time::timeout(Duration::from_millis(50), refresh).await;
    prepared
        .cmd
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if prepared.workspace.is_none() {
        // Replace the launcher so a Codex or Claude session has no idle parent runtime.
        return Err(prepared.cmd.as_std_mut().exec().into());
    }
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut child = prepared.cmd.kill_on_drop(true).spawn()?;
    let status = loop {
        tokio::select! {
            status=child.wait()=>break status?,
            _=interrupt.recv()=>{}, // the terminal sends Ctrl-C to the child too
            _=term.recv()=>{child.start_kill()?;}
        }
    };
    drop(prepared.workspace);
    Ok(status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(1)))
}
async fn run() -> Result<i32> {
    fern::configure_ports()?;
    let args = Args::parse(env::args().skip(1))?;
    let command = args.positional.first().map(String::as_str);
    if args.has("help") || command == Some("help") {
        let help = if command == Some("models") {
            models::USAGE
        } else {
            HELP
        };
        println!("{help}");
        return Ok(0);
    }
    if args.has("version") {
        println!("{VERSION}");
        return Ok(0);
    }
    match command {
        None | Some("session") => return start(&args).await,
        Some("desktop") => launch_desktop(Desktop {
            workspace: &env::current_dir()?,
            attach: args.get("attach"),
            solo: args.has("no-orchestrator"),
        })?,
        Some("config") => match &args.positional[1..] {
            [set, key, value] if set == "set" && key == "workspace" => {
                println!("{}", fern::workspace::set_root(Path::new(value))?.display());
            }
            [get, key] if get == "get" && key == "workspace" => {
                println!("{}", fern::workspace::root()?.display());
            }
            _ => bail!("Use fern config set workspace <path> or fern config get workspace."),
        },
        Some("pref") => {
            commands::pref(
                &args.positional[1..],
                args.has("clear"),
                args.get("share-failures"),
            )
            .await?
        }
        Some("files") => {
            let run = args
                .get("run")
                .context("Use fern files --run <run> [--agent <id>] [--after <seq>]")?;
            let mut after = args.get("after").unwrap_or("0").parse::<i64>()?;
            ensure!(after >= 0, "Choose a nonnegative sequence.");
            ensure_daemon().await?;
            loop {
                let page = fern::local::request(
                    "files",
                    json!({"run":run,"agent":args.get("agent"),"after":after}),
                )
                .await?;
                let rows = page.as_array().context("Invalid file list")?;
                for row in rows {
                    println!("{row}");
                    after = row["seq"].as_i64().context("Missing file sequence")?;
                }
                if rows.len() < 256 {
                    break;
                }
            }
        }
        Some("tasks") => {
            let run = args.get("run").context("Use fern tasks --run <run>")?;
            ensure_daemon().await?;
            let rows = fern::local::request("tasks", json!({"run":run})).await?;
            for row in rows.as_array().context("Invalid task list")? {
                println!("{row}");
            }
        }
        Some("status") => commands::status().await?,
        Some("failures") => commands::failures().await?,
        Some("memory") if args.positional.get(1).is_some_and(|v| v == "impact") => {
            let workspace = if args.positional.get(2).is_some_and(|v| v == "all") {
                None
            } else {
                Some(fern::local::workspace_id(&env::current_dir()?)?)
            };
            let totals =
                fern::impact::inspect(&fern::state_dir().join("fern.db"), workspace.as_deref())?;
            println!("{}", serde_json::to_string_pretty(&totals)?);
        }
        Some("history" | "memory") => {
            let area = if command == Some("memory") {
                "memory"
            } else {
                "ledger"
            };
            let op = args
                .positional
                .get(1)
                .map(String::as_str)
                .unwrap_or(if area == "memory" { "list" } else { "search" });
            ensure!(
                matches!(
                    (area, op),
                    ("ledger", "search" | "export") | ("memory", "list" | "recall")
                ),
                "Use fern history [search|export] or fern memory [list|recall]."
            );
            let workspace = fern::local::workspace_id(&env::current_dir()?)?;
            ensure_daemon().await?;
            let mut request = json!({"op":op,"profile_id":"local","workspace_id":workspace});
            if op != "list" {
                request["query"] = args
                    .positional
                    .get(2..)
                    .unwrap_or_default()
                    .join(" ")
                    .into();
            }
            if area == "memory" {
                request["stage"] = "chat".into();
            } else {
                request["limit"] = 100.into();
                request["after"] = args.get("after").unwrap_or("0").parse::<u64>()?.into();
            }
            loop {
                let data = fern::local::request(area, request.clone()).await?;
                if op != "export" {
                    println!("{}", serde_json::to_string_pretty(&data)?);
                    break;
                }
                let rows = data["items"].as_array().context("Invalid activity page")?;
                if rows.is_empty() {
                    break;
                }
                let cursor = rows.last().unwrap()["seq"]
                    .as_u64()
                    .context("Invalid activity sequence")?;
                ensure!(
                    cursor > request["after"].as_u64().unwrap_or_default(),
                    "Invalid activity cursor"
                );
                for row in rows {
                    println!("{row}");
                }
                request["after"] = cursor.into();
            }
        }
        Some("stop") => transport::stop().await?,
        Some("daemon") => match &args.positional[1..] {
            [] => daemon::run().await?,
            [s] if s == "stop" => transport::stop().await?,
            _ => bail!("fern daemon [stop]"),
        },
        Some("models") => match &args.positional[1..] {
            [s] if s == "check" && args.flags.is_empty() && args.rest.is_empty() => {
                models::check().await?
            }
            _ => bail!(models::USAGE),
        },
        Some("login") => {
            let (session, fresh) = account::signed_in().await?;
            if !fresh {
                println!(
                    "Signed in as {}",
                    session["email"].as_str().unwrap_or_default()
                )
            }
            pull().await;
            commands::harness_logins().await?
        }
        Some("logout") => account::logout().await?,
        Some("hook") => {
            let run = args.get("run").context("fern hook --run <run>")?;
            transport::hook(run, args.get("agent")).await?
        }
        Some("statusline") => transport::statusline().await?,
        Some("mcp") => {
            transport::relay(
                args.get("run").context("fern mcp --run <run>")?,
                args.get("agent"),
                args.get("worker-cwd"),
                args.has("claude-channel"),
            )
            .await?
        }
        Some(s) => bail!("no command {s}. Run fern help."),
    }
    Ok(0)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    exit_code(run().await)
}

fn exit_code(result: Result<i32>) -> std::process::ExitCode {
    match result {
        Ok(code) => std::process::ExitCode::from(code as u8),
        Err(err) => {
            let message = format!("{err:#}");
            eprintln!(
                "fern: {}",
                message.strip_prefix("fern: ").unwrap_or(&message)
            );
            std::process::ExitCode::FAILURE
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_routes_are_catalog_scoped() {
        for (driver, model, ok) in [
            ("codex", "gpt-6.3-astra", true),
            ("claude", "claude-opus-5-5", true),
            ("agy", "agy:claude-opus-5-5", true),
            ("claude", "gpt-6.3-astra", false),
            ("agy", "gemini-4-argon", false),
        ] {
            let args = Args::parse(
                [
                    "session",
                    "--driver",
                    driver,
                    "--model",
                    model,
                    "--run",
                    "r00000000000000000000000000000000",
                ]
                .map(str::to_owned),
            )
            .unwrap();
            assert_eq!(desktop_driver(&args).is_ok(), ok);
        }
    }
    #[test]
    fn preserve_harness_flags_and_explicit_session() {
        let args = Args::parse(
            [
                "--continue",
                "--no-orchestrator",
                "--",
                "--version",
                "--full",
                "a b",
            ]
            .map(str::to_owned),
        )
        .unwrap();
        assert!(args.has("continue") && args.has("no-orchestrator") && !args.has("version"));
        assert_eq!(args.rest, ["--version", "--full", "a b"]);
    }
    #[test]
    fn desktop_chat_passes_workspace_and_optional_run() {
        let command = |attach| {
            desktop_command(
                Desktop {
                    workspace: Path::new("/my project"),
                    solo: false,
                    attach,
                },
                None,
                None,
            )
        };
        assert_eq!(
            command(None).as_std().get_args().collect::<Vec<_>>(),
            ["--workspace", "/my project"]
        );
        let solo = desktop_command(
            Desktop {
                workspace: Path::new("/project"),
                attach: None,
                solo: true,
            },
            None,
            None,
        );
        assert_eq!(
            solo.as_std().get_args().collect::<Vec<_>>(),
            ["--no-orchestrator", "--workspace", "/project"]
        );
        let attached = command(Some("r123"));
        assert_eq!(
            attached.as_std().get_args().collect::<Vec<_>>(),
            ["--workspace", "/my project", "--attach", "r123"]
        );
    }
    #[test]
    fn desktop_prefers_override_then_executable_sibling_then_path() {
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let fern = dir.path().join("fern");
        let sibling = dir.path().join("fern-desktop");
        let command = |bin| {
            desktop_command(
                Desktop {
                    workspace: dir.path(),
                    attach: Some("r123"),
                    solo: false,
                },
                bin,
                Some(&fern),
            )
        };
        fs::write(&sibling, "").unwrap();
        assert_eq!(command(None).as_std().get_program(), "fern-desktop");
        fs::set_permissions(&sibling, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(command(None).as_std().get_program(), sibling.as_os_str());
        let custom = command(Some("/my build/desktop".into()));
        assert_eq!(custom.as_std().get_program(), "/my build/desktop");
        assert_eq!(
            custom.as_std().get_args().collect::<Vec<_>>(),
            [
                "--workspace",
                dir.path().to_str().unwrap(),
                "--attach",
                "r123"
            ]
        );
    }
    #[test]
    fn unknown_flags_fail_before_consuming_a_command() {
        for flag in ["--widget", "--no-garden", "-x"] {
            let error = Args::parse([flag, "desktop"].map(str::to_owned))
                .err()
                .unwrap();
            assert!(
                error
                    .to_string()
                    .contains(&format!("unknown option {flag}"))
            );
        }
        assert!(Args::parse(["--attach"].map(str::to_owned)).is_err());
        assert!(Args::parse(["--claude-channel"].map(str::to_owned)).is_err());
        assert!(Args::parse(["mcp", "--claude-channel"].map(str::to_owned)).is_ok());
    }
    #[test]
    fn short_flags_and_bare_dashes_preserve_positionals() {
        let args = Args::parse(["-v", "-h", "-", "--", "-v"].map(str::to_owned)).unwrap();
        assert!(args.has("version") && args.has("help"));
        assert_eq!(args.positional, ["-"]);
        assert_eq!(args.rest, ["-v"]);
    }
}
