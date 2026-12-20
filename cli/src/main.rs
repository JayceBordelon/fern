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
// Flags that take no value. Every other --name takes the next argument.
const BOOLEAN: [&str; 9] = [
    "no-garden",
    "no-orchestrator",
    "new",
    "continue",
    "resume",
    "full",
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
                _ => {
                    parsed.positional.push(arg);
                    continue;
                }
            };
            let value = if BOOLEAN.contains(&key) {
                String::new()
            } else {
                it.next()
                    .with_context(|| format!("--{key} needs a value"))?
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
#[derive(Debug, PartialEq)]
enum GardenAction {
    Skip,
    Hint,
    Tmux,
    Ghostty,
}
// Only a --full Ghostty launch splits on its own. A compact
// Ghostty split would leave a half window pane, so compact Ghostty only hints.
fn garden_action(
    ghostty: bool,
    tmux: bool,
    viewers: Option<u64>,
    no_garden: bool,
    full: bool,
    pane_width: Option<u16>,
) -> GardenAction {
    if no_garden || viewers != Some(0) {
        GardenAction::Skip
    } else if tmux {
        if full || pane_width.and_then(columns).is_some() {
            GardenAction::Tmux
        } else {
            GardenAction::Hint
        }
    } else if ghostty && full {
        GardenAction::Ghostty
    } else {
        GardenAction::Hint
    }
}
async fn pane_width() -> Option<u16> {
    let out = Command::new("tmux")
        .args(["display-message", "-p"])
        .args(pane_target(env::var("TMUX_PANE").ok()))
        .arg("#{pane_width}")
        .output()
        .await
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().parse().ok())
        .flatten()
}
// Ghostty runs the command in a fresh login shell whose PATH may not reach fern, so the arguments are absolute paths.
fn ghostty_script(command: &[String]) -> String {
    let shell = command
        .iter()
        .map(|arg| format!("'{}'", arg.replace('\'', r"'\''")))
        .collect::<Vec<_>>()
        .join(" ")
        .replace('\\', r"\\")
        .replace('"', r#"\""#);
    format!(
        r#"tell application "Ghostty"
  set chatTerminal to focused terminal of selected tab of front window
  set cfg to new surface configuration
  set command of cfg to "{shell}"
  split chatTerminal direction right with configuration cfg
  focus chatTerminal
end tell"#
    )
}
// The new pane runs this binary's garden command. Without cols, tmux makes its default half split.
async fn split_garden(
    action: &GardenAction,
    full: bool,
    cols: Option<u16>,
) -> Result<&'static str> {
    let mut garden = vec![env::current_exe()?.display().to_string(), "garden".into()];
    if full {
        garden.push("--full".into());
    }
    let out = if *action == GardenAction::Ghostty {
        let script = ghostty_script(&garden);
        Command::new("osascript")
            .args(["-e", &script])
            .output()
            .await?
    } else {
        let mut cmd = Command::new("tmux");
        cmd.args(["split-window", "-h", "-d"])
            .args(pane_target(env::var("TMUX_PANE").ok()));
        if let Some(cols) = cols {
            cmd.args(["-l", &cols.to_string()]);
        }
        cmd.args(&garden).output().await?
    };
    let terminal = if *action == GardenAction::Ghostty {
        "ghostty"
    } else {
        "tmux"
    };
    ensure!(
        out.status.success(),
        "could not open the garden in {terminal}: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(terminal)
}
async fn wait_for_garden(terminal: &str) -> Result<()> {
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
            return Ok(());
        }
        sleep(Duration::from_millis(50)).await;
    }
    let cause = if terminal == "ghostty" {
        "Ghostty may need Automation permission or its new shell may not have reached fern"
    } else {
        "the new tmux pane may have exited before fern garden connected"
    };
    bail!("garden did not connect within 5000 ms ({cause}). Pass --no-garden to launch without it.")
}
// Opens the garden beside a launch when the daemon shows no viewer. Otherwise it prints the manual hint.
async fn garden_beside(full: bool, no_garden: bool, viewers: Option<u64>) -> Result<()> {
    let tmux = env::var_os("TMUX").is_some_and(|v| !v.is_empty());
    let ghostty =
        cfg!(target_os = "macos") && env::var_os("TERM_PROGRAM").is_some_and(|v| v == "ghostty");
    let width = if tmux && !full && !no_garden && viewers == Some(0) {
        pane_width().await
    } else {
        None
    };
    let action = garden_action(ghostty, tmux, viewers, no_garden, full, width);
    match action {
        GardenAction::Skip => {}
        GardenAction::Hint => eprintln!("Open the garden beside this: fern garden"),
        GardenAction::Tmux | GardenAction::Ghostty => {
            let terminal = split_garden(&action, full, width.and_then(columns)).await?;
            wait_for_garden(terminal).await?;
        }
    }
    Ok(())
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
    let mut picker = commands::Picker::default();
    let (driver, model) = if let Some(pair) = default {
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
    garden_beside(
        args.has("full"),
        args.has("no-garden"),
        health["viewers"].as_u64(),
    )
    .await?;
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
            let attach = args.get("attach").map(str::to_owned);
            if args.has("full") {
                garden::full_garden(attach, replay, note).await?
            } else {
                garden::garden(attach, replay, note).await?
            }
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
    #[test]
    fn split_only_when_no_viewer_and_the_pane_fits() {
        use GardenAction::*;
        assert_eq!(
            garden_action(false, true, Some(0), false, false, Some(120)),
            Tmux
        );
        assert_eq!(
            garden_action(false, true, Some(0), false, false, Some(80)),
            Hint
        );
        assert_eq!(
            garden_action(false, true, Some(0), false, true, Some(80)),
            Tmux
        );
        assert_eq!(garden_action(false, true, Some(0), false, true, None), Tmux);
        assert_eq!(
            garden_action(false, true, Some(0), true, true, Some(120)),
            Skip
        );
        assert_eq!(garden_action(false, true, Some(1), false, true, None), Skip);
        assert_eq!(
            garden_action(false, true, None, false, false, Some(120)),
            Skip
        );
        assert_eq!(
            garden_action(true, false, Some(0), false, false, None),
            Hint
        );
        assert_eq!(
            garden_action(true, false, Some(0), false, true, None),
            Ghostty
        );
        assert_eq!(garden_action(true, false, Some(0), true, true, None), Skip);
        assert_eq!(
            garden_action(false, false, Some(0), false, true, None),
            Hint
        );
    }
    #[test]
    fn ghostty_script_quotes_each_argument_as_text() {
        let script = ghostty_script(&[
            "/opt/tools/it's fern".into(),
            "garden".into(),
            "--full".into(),
        ]);
        assert!(script.starts_with("tell application \"Ghostty\""));
        assert!(
            script.contains(
                r#"set command of cfg to "'/opt/tools/it'\\''s fern' 'garden' '--full'""#
            )
        );
        assert!(script.contains("split chatTerminal direction right with configuration cfg"));
        assert!(script.ends_with("end tell"));
        let quoted = ghostty_script(&["a\"b".into()]);
        assert!(quoted.contains(r#"set command of cfg to "'a\"b'""#));
    }
    #[test]
    fn unknown_flags_take_a_value() {
        let args =
            Args::parse(["--widget", "x", "garden", "--full", "--attach", "s1"].map(str::to_owned))
                .unwrap();
        assert_eq!(args.get("widget"), Some("x"));
        assert!(args.has("full"));
        assert_eq!(args.get("attach"), Some("s1"));
        assert_eq!(args.positional, ["garden"]);
        assert!(Args::parse(["--widget"].map(str::to_owned)).is_err());
        assert!(Args::parse(["--attach"].map(str::to_owned)).is_err());
    }
    #[test]
    fn short_flags_and_bare_dashes_preserve_positionals() {
        let args = Args::parse(["-v", "-h", "-", "-x", "--", "-v"].map(str::to_owned)).unwrap();
        assert!(args.has("version") && args.has("help"));
        assert_eq!(args.positional, ["-", "-x"]);
        assert_eq!(args.rest, ["-v"]);
    }
}
