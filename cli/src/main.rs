use anyhow::{Context, Result, bail, ensure};
use heldout::{
    VERSION, account, args::Args, commands, daemon, ensure_daemon, harness, println, transport,
};
use serde_json::json;
use std::{
    env,
    ffi::OsString,
    io::{self, IsTerminal, Write},
    os::unix::{
        fs::PermissionsExt,
        process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::process::Command;

mod models;

const HELP: &str = include_str!(concat!(env!("OUT_DIR"), "/help.txt"));
fn desktop_command(
    workspace: &Path,
    solo: bool,
    bin: Option<OsString>,
    heldout: Option<&Path>,
) -> Command {
    const APP: &str = "heldout-desktop";
    let program = bin
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let sibling = heldout?.with_file_name(APP);
            let meta = sibling.metadata().ok()?;
            (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(sibling)
        })
        .unwrap_or_else(|| APP.into());
    let mut command = Command::new(program);
    if solo {
        command.arg("--no-orchestrator");
    }
    command
        .arg("--workspace")
        .arg(workspace)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}
fn launch_desktop(workspace: &Path, solo: bool) -> Result<()> {
    let mut command = desktop_command(
        workspace,
        solo,
        env::var_os("HELDOUT_DESKTOP_BIN"),
        env::current_exe().ok().as_deref(),
    );
    if let Err(err) = command.spawn() {
        bail!(
            "could not open {}: {err}. Set HELDOUT_DESKTOP_BIN to the app executable.",
            command.as_std().get_program().to_string_lossy()
        );
    }
    Ok(())
}
async fn start(args: &Args) -> Result<i32> {
    let desktop = if args.positional.first().is_some_and(|s| s == "session") {
        Some(args.session()?)
    } else {
        None
    };
    let (_, fresh) = account::signed_in().await?;
    if fresh {
        commands::harness_logins().await?
    }
    let pref = account::load_pref().await?;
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
            "no default set. Run heldout in a terminal or heldout pref <harness> <model>."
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
            let next = json!({"version":2,"harness":choice.0,"model":choice.1});
            account::save_pref(&next).await?;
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
    if let Ok(workspace) = env::current_dir()
        .and_then(|dir| heldout::local::workspace_id(&dir).map_err(io::Error::other))
    {
        let data = json!({"op":"append","workspace_id":workspace,"profile_id":"local",
            "event_id":uuid::Uuid::new_v4().to_string(),"source":"cli","kind":"session.opened",
            "run_id":run,"agent_id":"driver","harness":driver,"model":model});
        if heldout::local::request("ledger", data).await.is_err() {
            eprintln!("heldout: Local session history is unavailable.");
        }
    }
    eprintln!(
        "heldout: {} · {} · run {run}",
        commands::driver_name(&driver),
        commands::model_name(&model)
    );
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
    heldout::configure_ports()?;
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
        Some("desktop") => launch_desktop(&env::current_dir()?, args.has("no-orchestrator"))?,
        Some("config") => match &args.positional[1..] {
            [set, key, value] if set == "set" && key == "workspace" => {
                println!(
                    "{}",
                    heldout::workspace::set_root(Path::new(value))?.display()
                );
            }
            [get, key] if get == "get" && key == "workspace" => {
                println!("{}", heldout::workspace::root()?.display());
            }
            _ => bail!("Use heldout config set workspace <path> or heldout config get workspace."),
        },
        Some("pref") => {
            commands::pref(
                &args.positional[1..],
                args.has("clear"),
                args.has("share-failures"),
            )
            .await?
        }
        Some("files") => {
            let run = args
                .get("run")
                .context("Use heldout files --run <run> [--agent <id>] [--after <seq>]")?;
            let mut after = args.get("after").unwrap_or("0").parse::<i64>()?;
            ensure!(after >= 0, "Choose a nonnegative sequence.");
            ensure_daemon().await?;
            loop {
                let page = heldout::local::request(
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
            let run = args.get("run").context("Use heldout tasks --run <run>")?;
            ensure_daemon().await?;
            let agent = std::env::var_os("HELDOUT_AGENT").is_some();
            let rows = heldout::local::request("tasks", json!({"run":run,"agent":agent})).await?;
            for row in rows.as_array().context("Invalid task list")? {
                println!("{row}");
            }
        }
        Some(name @ ("status" | "stop" | "logout"))
            if args.positional.len() > 1 || !args.flags.is_empty() || !args.rest.is_empty() =>
        {
            bail!("Use heldout {name}.")
        }
        Some("status") => commands::status().await?,
        Some("failures") => commands::failures().await?,
        Some("memory") if args.positional.get(1).is_some_and(|v| v == "impact") => {
            let workspace = if args.positional.get(2).is_some_and(|v| v == "all") {
                None
            } else {
                Some(heldout::local::workspace_id(&env::current_dir()?)?)
            };
            let totals = heldout::impact::inspect(
                &heldout::state_dir().join("heldout.db"),
                workspace.as_deref(),
            )?;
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
                "Use heldout history [search|export] or heldout memory [list|recall]."
            );
            let workspace = heldout::local::workspace_id(&env::current_dir()?)?;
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
                request["folder"] = env::current_dir()?.to_str().into();
            } else {
                request["limit"] = 100.into();
                request["after"] = args.get("after").unwrap_or("0").parse::<u64>()?.into();
            }
            loop {
                let data = heldout::local::request(area, request.clone()).await?;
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
            _ => bail!("heldout daemon [stop]"),
        },
        Some("models") => match &args.positional[1..] {
            [s] if s == "check" && args.flags.is_empty() && args.rest.is_empty() => {
                models::check().await?
            }
            _ => bail!(models::USAGE),
        },
        Some("login") => {
            let (session, _) = account::signed_in().await?;
            match session.shown() {
                Some(email) => println!("Signed in as {email}"),
                None => println!("Signed in."),
            }
            commands::harness_logins().await?
        }
        Some("logout") => println!(
            "{}",
            match account::logout().await? {
                true => "Signed out. Run heldout login to sign in again.",
                false => "Not signed in.",
            }
        ),
        Some("hook") => {
            let run = args.get("run").context("heldout hook --run <run>")?;
            transport::hook(run, args.get("agent")).await?
        }
        Some("statusline") => transport::statusline().await?,
        Some("mcp") => {
            transport::relay(
                args.get("run").context("heldout mcp --run <run>")?,
                args.get("agent"),
                args.get("worker-cwd"),
                args.has("claude-channel"),
            )
            .await?
        }
        Some(s) => bail!("no command {s}. Run heldout help."),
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
            // Nobody may read the errors either.
            let _ = writeln!(
                io::stderr(),
                "heldout: {}",
                message.strip_prefix("heldout: ").unwrap_or(&message)
            );
            std::process::ExitCode::FAILURE
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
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
    fn desktop_passes_the_workspace_and_whether_to_orchestrate() {
        for (solo, args) in [
            (false, &["--workspace", "/my project"][..]),
            (true, &["--no-orchestrator", "--workspace", "/my project"]),
        ] {
            let command = desktop_command(Path::new("/my project"), solo, None, None);
            assert_eq!(command.as_std().get_args().collect::<Vec<_>>(), args);
        }
    }
    #[test]
    fn desktop_prefers_override_then_executable_sibling_then_path() {
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let heldout = dir.path().join("heldout");
        let sibling = dir.path().join("heldout-desktop");
        let command = |bin| desktop_command(dir.path(), false, bin, Some(&heldout));
        fs::write(&sibling, "").unwrap();
        assert_eq!(command(None).as_std().get_program(), "heldout-desktop");
        fs::set_permissions(&sibling, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(command(None).as_std().get_program(), sibling.as_os_str());
        let custom = command(Some("/my build/desktop".into()));
        assert_eq!(custom.as_std().get_program(), "/my build/desktop");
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
        assert!(Args::parse(["--driver"].map(str::to_owned)).is_err());
        assert!(Args::parse(["--claude-channel"].map(str::to_owned)).is_err());
        assert!(Args::parse(["mcp", "--claude-channel"].map(str::to_owned)).is_ok());
        let words = HELP.split(|c: char| c != '-' && !c.is_ascii_alphanumeric());
        for flag in words.filter(|word| word.len() > 2 && word.starts_with("--")) {
            let known = Args::parse(["mcp", flag, "value"].map(str::to_owned));
            assert!(known.is_ok(), "heldout --help offers {flag}");
        }
    }
    #[test]
    fn short_flags_and_bare_dashes_preserve_positionals() {
        let args = Args::parse(["-v", "-h", "-", "--", "-v"].map(str::to_owned)).unwrap();
        assert!(args.has("version") && args.has("help"));
        assert_eq!(args.positional, ["-"]);
        assert_eq!(args.rest, ["-v"]);
    }
}
