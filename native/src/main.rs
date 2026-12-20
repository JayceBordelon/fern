use anyhow::{Context, Result, bail, ensure};
use fern::{
    GARDEN_URL, VERSION, account, client, commands, daemon, ensure_daemon, garden, harness,
    transport,
};
use serde_json::json;
use std::{
    env,
    io::{self, IsTerminal},
    os::unix::process::{CommandExt, ExitStatusExt},
    process::Stdio,
    time::Duration,
};
use tokio::{
    process::Command,
    time::{Instant, sleep},
};

const HELP: &str = include_str!(concat!(env!("OUT_DIR"), "/help.txt"));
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
                _ => {
                    parsed.positional.push(arg);
                    continue;
                }
            };
            let value = match key {
                "new" | "continue" | "resume" | "help" | "version" | "clear" | "no-garden"
                | "no-orchestrator" | "full" => String::new(),
                "share-failures" | "run" | "agent" | "attach" | "replay" => it
                    .next()
                    .with_context(|| format!("--{key} needs a value"))?,
                _ => bail!("unknown option --{key}. Run fern help."),
            };
            parsed.flags.insert(key.into(), value);
        }
        Ok(parsed)
    }
}
fn columns(width: u16) -> Option<u16> {
    match width {
        0..=80 => None,
        81..=84 => Some(20),
        _ => Some(24),
    }
}
fn pane_target(value: Option<String>) -> Vec<String> {
    match value {
        Some(s)
            if s.strip_prefix('%')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) =>
        {
            vec!["-t".into(), s]
        }
        _ => Vec::new(),
    }
}
async fn split_tmux() -> Result<bool> {
    let target = pane_target(env::var("TMUX_PANE").ok());
    let out = Command::new("tmux")
        .args(["display-message", "-p"])
        .args(&target)
        .arg("#{pane_width}")
        .output()
        .await?;
    let width = String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .unwrap_or(0);
    let Some(size) = columns(width).filter(|_| out.status.success()) else {
        return Ok(false);
    };
    let out = Command::new("tmux")
        .args(["split-window", "-h", "-d"])
        .args(&target)
        .arg("-l")
        .arg(size.to_string())
        .arg(env::current_exe()?)
        .arg("garden")
        .output()
        .await?;
    ensure!(
        out.status.success(),
        "could not open the garden in tmux: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(r) = client()
            .get(format!("{GARDEN_URL}/health"))
            .timeout(Duration::from_millis(500))
            .send()
            .await
            && let Ok(v) = r.json::<serde_json::Value>().await
            && v["viewers"].as_u64().unwrap_or(0) > 0
        {
            return Ok(true);
        }
        sleep(Duration::from_millis(50)).await;
    }
    bail!("garden did not connect within 5000 ms. Pass --no-garden to launch without it.")
}
async fn pull() {
    let _ = client()
        .post(format!("{GARDEN_URL}/sync/pull"))
        .timeout(Duration::from_secs(5))
        .send()
        .await;
}
async fn start(args: &Args) -> Result<i32> {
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
    let (driver, model) = if let Some(pair) = default {
        pair
    } else {
        ensure!(
            tty,
            "no default set. Run fern in a terminal or fern pref <harness> <model>."
        );
        let Some(choice) = commands::pick_default().await? else {
            return Ok(0);
        };
        let Some(save) = commands::select(
            "Save as your default?",
            &["No, this session only", "Yes, skip the picker next time"],
        )
        .await?
        else {
            return Ok(0);
        };
        if save == 1 {
            let share = pref.as_ref().is_some_and(|p| p["share_failures"] == true);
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
        let Some(n) = commands::select(
            "Session",
            &["a new one", "continue the last one", "pick a recent one"],
        )
        .await?
        else {
            return Ok(0);
        };
        ["new", "continue", "resume"][n]
    };
    let run = format!("r{}", uuid::Uuid::new_v4().simple());
    let mut prepared = harness::driver(
        &driver,
        &run,
        session,
        &model,
        &args.rest,
        !args.has("no-orchestrator"),
    )
    .await?;
    let health = ensure_daemon().await?;
    let refresh = tokio::spawn(pull());
    if !args.has("no-garden")
        && health["viewers"] == 0
        && (env::var_os("TMUX").is_none_or(|v| v.is_empty()) || !split_tmux().await?)
    {
        eprintln!("Open the garden beside this: fern garden")
    }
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
    let args = Args::parse(env::args().skip(1))?;
    let command = args.positional.first().map(String::as_str);
    if args.has("help") || command == Some("help") {
        println!("{HELP}");
        return Ok(0);
    }
    if args.has("version") {
        println!("{VERSION}");
        return Ok(0);
    }
    ensure!(
        !args.has("full"),
        "this native build has the compact garden only. Use the TypeScript build for --full."
    );
    match command {
        None => return start(&args).await,
        Some("pref") => {
            commands::pref(
                &args.positional[1..],
                args.has("clear"),
                args.get("share-failures"),
            )
            .await?
        }
        Some("status") => commands::status().await?,
        Some("failures") => commands::failures().await?,
        Some("stop") => transport::stop().await?,
        Some("daemon") => match &args.positional[1..] {
            [] => daemon::run().await?,
            [s] if s == "stop" => transport::stop().await?,
            _ => bail!("fern daemon [stop]"),
        },
        Some("garden") => {
            let replay = args.get("replay").map(str::to_owned);
            let note = if replay.is_some() {
                String::new()
            } else {
                ensure_daemon().await?["note"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            };
            garden::garden(args.get("attach").map(str::to_owned), replay, note).await?
        }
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
        Some("hook") => transport::hook(args.get("run").context("fern hook --run <run>")?).await?,
        Some("statusline") => transport::statusline().await?,
        Some("mcp") => {
            transport::relay(
                args.get("run").context("fern mcp --run <run>")?,
                args.get("agent"),
            )
            .await?
        }
        Some(s) => bail!("no command {s}. Run fern help."),
    }
    Ok(0)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    match run().await {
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
    fn preserve_harness_flags_and_explicit_session() {
        let args =
            Args::parse(["--continue", "--no-garden", "--", "--version", "a b"].map(str::to_owned))
                .unwrap();
        assert!(args.has("continue") && args.has("no-garden") && !args.has("version"));
        assert_eq!(args.rest, ["--version", "a b"]);
    }
    #[test]
    fn always_leave_sixty_columns_for_chat() {
        assert_eq!(columns(80), None);
        assert_eq!(columns(81), Some(20));
        assert_eq!(columns(84), Some(20));
        assert_eq!(columns(85), Some(24));
        assert_eq!(pane_target(Some("%13".into())), ["-t", "%13"]);
        assert!(pane_target(Some("%3 ;".into())).is_empty());
    }
}
