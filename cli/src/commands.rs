//! Plain command screens, preference editing, and terminal pickers.
use anyhow::{Context, Result, bail};
use chrono::{Datelike, Local, TimeZone};
use crossterm::event::{Event, EventStream, KeyCode, KeyEventKind, KeyModifiers};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Write},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

const HARNESS_NAMES: [&str; 3] = ["claude", "codex", "agy"];
const PREF_VERSION: u64 = 2;
const LABEL_WIDTH: usize = 9;
const FIGURE_WIDTH: usize = 4;
const MIN_BAR: usize = 3;
const DAY_MS: i64 = 86_400_000;
const PREF_USAGE: [&str; 3] = [
    "fern pref <harness> <model>",
    "fern pref --clear",
    "fern pref --share-failures off",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tone {
    Frond,
    Secondary,
    Dim,
    Ember,
    Crozier,
    Moss,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Run {
    text: String,
    tone: Tone,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Window {
    used: u8,
    reset: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Plan {
    five_hour: Option<Window>,
    week: Option<Window>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Tier {
    bars: bool,
    resets: bool,
    gap: &'static str,
    heads: [&'static str; 2],
    right: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Account {
    who: String,
    plan: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum HarnessState {
    Account(Account),
    Out,
    Missing,
    TimedOut(String),
}

#[derive(Clone, Debug)]
struct HarnessEntry {
    name: &'static str,
    state: HarnessState,
}

type Loaded = std::result::Result<Option<Value>, String>;

const MODELS: &[(&str, &str, bool)] = include!(concat!(env!("OUT_DIR"), "/models.rs"));

const INSTALL: [(&str, &str); 3] = [
    ("claude", "npm install -g @anthropic-ai/claude-code"),
    ("codex", "npm install -g @openai/codex"),
    ("agy", "brew install --cask antigravity-cli"),
];

const STATUS_ARGS: [(&str, &[&str]); 3] = [
    ("claude", &["auth", "status", "--json"]),
    ("codex", &["login", "status"]),
    ("agy", &["login", "--status"]),
];

const LOGIN_ARGS: [(&str, &[&str]); 3] = [
    ("claude", &["auth", "login"]),
    ("codex", &["login"]),
    ("agy", &["login"]),
];

const TIERS: [Tier; 3] = [
    Tier {
        bars: true,
        resets: true,
        gap: "   ",
        heads: ["5h used", "Week used"],
        right: false,
    },
    Tier {
        bars: false,
        resets: true,
        gap: "  ",
        heads: ["5h used", "Week used"],
        right: false,
    },
    Tier {
        bars: false,
        resets: false,
        gap: "  ",
        heads: ["5h", "Week"],
        right: true,
    },
];

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// Print or update the saved default harness and model, or failure sharing preference.
pub async fn pref(args: &[String], clear: bool, share: Option<&str>) -> Result<()> {
    let modes = usize::from(!args.is_empty()) + usize::from(clear) + usize::from(share.is_some());
    if modes > 1 {
        bail!("fern: use {}", PREF_USAGE.join(", "));
    }

    let current = crate::account::load_pref(share.is_none())
        .await
        .map_err(|error| error.to_string());
    if modes == 1 {
        return set_pref(args, clear, share, current).await;
    }

    let session = crate::account::load_session()
        .await
        .map_err(|error| error.to_string());
    println!("{}", format_pref(&current, &session));
    if !io::stdin().is_terminal() {
        println!(
            "  {}\n",
            dim(&format!(
                "Set it without a terminal with {}.",
                PREF_USAGE.join(", ")
            ))
        );
        return Ok(());
    }

    let saved = current.as_ref().ok().and_then(Option::as_ref);
    let has_default = saved.is_some_and(|value| {
        value.get("harness").is_some_and(|v| !v.is_null())
            && value.get("model").is_some_and(|v| !v.is_null())
    });
    let share_failures = saved
        .and_then(|value| value.get("share_failures"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut picker = Picker::default();
    if has_default {
        match picker
            .select(
                "Default",
                &["Keep current default", "Change default", "Clear default"],
            )
            .await?
        {
            Some(1) => {
                if let Some((harness, model)) = picker.pick_default().await? {
                    let next = preference(Some(&harness), Some(&model), share_failures);
                    save_pref_and_sync(&next).await?;
                    println!(
                        "  {} Default set to {} · {}.\n",
                        ok(),
                        bold(&driver_name(&harness)),
                        model_name(&model)
                    );
                }
            }
            Some(2) => {
                let next = preference(None, None, share_failures);
                save_pref_and_sync(&next).await?;
                println!("  {} Default cleared.\n", ok());
            }
            _ => {}
        }
    } else if picker
        .select("Default", &["Set a default", "Leave unset"])
        .await?
        == Some(0)
        && let Some((harness, model)) = picker.pick_default().await?
    {
        let next = preference(Some(&harness), Some(&model), share_failures);
        save_pref_and_sync(&next).await?;
        println!(
            "  {} Default set to {} · {}.\n",
            ok(),
            bold(&driver_name(&harness)),
            model_name(&model)
        );
    }
    Ok(())
}

async fn set_pref(
    args: &[String],
    clear: bool,
    share: Option<&str>,
    current: Loaded,
) -> Result<()> {
    if let Some(value) = share {
        let current = current.map_err(anyhow::Error::msg)?;
        if value != "on" && value != "off" {
            bail!("fern: --share-failures takes on or off");
        }
        if value == "on" {
            bail!("fern: sharing failure reports is not available in this version.");
        }
        let harness = current
            .as_ref()
            .and_then(|pref| pref.get("harness"))
            .and_then(Value::as_str);
        let model = current
            .as_ref()
            .and_then(|pref| pref.get("model"))
            .and_then(Value::as_str);
        save_pref_and_sync(&preference(harness, model, false)).await?;
        println!("  {} Failure sharing off.\n", ok());
        return Ok(());
    }

    let share_failures = current
        .as_ref()
        .ok()
        .and_then(Option::as_ref)
        .and_then(|pref| pref.get("share_failures"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if clear {
        let next = preference(None, None, share_failures);
        save_pref_and_sync(&next).await?;
        println!("  {} Default cleared.\n", ok());
        return Ok(());
    }
    if args.len() != 2 {
        bail!("fern: use {}", PREF_USAGE.join(", "));
    }

    let harness = args[0].as_str();
    let model = args[1].as_str();
    if !HARNESS_NAMES.contains(&harness) {
        bail!("fern: harness must be one of {}", HARNESS_NAMES.join(", "));
    }
    let models = models_for(harness);
    if !models.iter().any(|(id, _)| *id == model) {
        bail!(
            "fern: {} has no model {}. Choose one of: {}",
            harness,
            model,
            models
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    let next = preference(Some(harness), Some(model), share_failures);
    save_pref_and_sync(&next).await?;
    println!(
        "  {} Default set to {} · {}.\n",
        ok(),
        bold(&driver_name(harness)),
        model_name(model)
    );
    Ok(())
}

async fn save_pref_and_sync(pref: &Value) -> Result<()> {
    crate::account::save_pref(pref).await?;
    let _ = crate::account::sync_pref(pref).await;
    Ok(())
}

fn preference(harness: Option<&str>, model: Option<&str>, share_failures: bool) -> Value {
    json!({
        "version": PREF_VERSION,
        "harness": harness,
        "model": model,
        "share_failures": share_failures && crate::account::SHARING
    })
}

/// Print daemon, account, quota, sync, and provider harness status.
pub async fn status() -> Result<()> {
    let (pref, session, health, daemon, usage, sync) = tokio::join!(
        crate::account::load_pref(true),
        crate::account::load_session(),
        fetch_json(format!("{}/health", crate::daemon_url())),
        fetch_json(format!("{}/status", crate::daemon_url())),
        fetch_usage(),
        fetch_json(format!("{}/sync", crate::daemon_url())),
    );
    let pref = pref.map_err(|error| error.to_string());
    let session = session.map_err(|error| error.to_string());
    let harnesses =
        futures_util::future::join_all(HARNESS_NAMES.iter().copied().map(check_harness)).await;
    let columns = crossterm::terminal::size()
        .map(|(columns, _)| usize::from(columns))
        .unwrap_or(80);
    let data = StatusData {
        pref,
        session,
        health,
        daemon,
        usage,
        sync,
        harnesses,
    };
    println!("{}", format_status(&data, crate::now_ms(), columns));
    Ok(())
}

#[derive(Debug)]
struct StatusData {
    pref: Loaded,
    session: Loaded,
    health: Option<Value>,
    daemon: Option<Value>,
    usage: Option<Value>,
    sync: Option<Value>,
    harnesses: Vec<HarnessEntry>,
}

async fn fetch_json(url: String) -> Option<Value> {
    crate::local::http()
        .get(url)
        .timeout(Duration::from_millis(1500))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .await
        .ok()
}

async fn fetch_usage() -> Option<Value> {
    let refreshed = crate::local::http()
        .post(format!("{}/usage/refresh", crate::daemon_url()))
        .header("x-fern-refresh", "1")
        .timeout(Duration::from_secs(4))
        .send()
        .await;
    match refreshed {
        Ok(response) if response.status() == reqwest::StatusCode::NOT_FOUND => {
            fetch_json(format!("{}/usage", crate::daemon_url())).await
        }
        Ok(response) => response.error_for_status().ok()?.json().await.ok(),
        Err(_) => None,
    }
}

fn format_pref(pref: &Loaded, session: &Loaded) -> String {
    let mut lines = vec![
        format!("\n  {} {}", bold(&accent("fern")), dim("preferences")),
        format!("\n  {}", bold("Default")),
    ];
    lines.extend(pref_rows(pref));
    lines.push(format!("\n  {}", bold("Account")));
    lines.extend(account_rows(session, pref));
    lines.push(String::new());
    lines.join("\n")
}

fn pref_rows(pref: &Loaded) -> Vec<String> {
    match pref {
        Err(_) => vec![format!(
            "  {} {}  {}",
            warn(),
            alert("invalid preferences"),
            dim(&format!("run {}", PREF_USAGE[0]))
        )],
        Ok(None) => vec![format!(
            "  {} Not set  {}",
            off(),
            dim("run fern or fern pref <harness> <model>")
        )],
        Ok(Some(value)) => {
            let Some(harness) = value.get("harness").and_then(Value::as_str) else {
                return vec![format!(
                    "  {} Not set  {}",
                    off(),
                    dim("run fern or fern pref <harness> <model>")
                )];
            };
            let Some(model) = value.get("model").and_then(Value::as_str) else {
                return vec![format!(
                    "  {} Not set  {}",
                    off(),
                    dim("run fern or fern pref <harness> <model>")
                )];
            };
            vec![
                format!("  {}{}", label("harness"), bold(&driver_name(harness))),
                format!("  {}{}  {}", label("model"), model_name(model), dim(model)),
            ]
        }
    }
}

fn account_rows(session: &Loaded, pref: &Loaded) -> Vec<String> {
    match session {
        Ok(None) => vec![format!(
            "  {} Not signed in  {}",
            off(),
            dim("run fern login")
        )],
        Err(_) => vec![format!(
            "  {} {}  {}",
            warn(),
            alert("invalid session"),
            dim("run fern logout, then fern login")
        )],
        Ok(Some(value)) => {
            let email = value
                .get("email")
                .and_then(Value::as_str)
                .filter(|email| !email.is_empty())
                .unwrap_or("signed in");
            let on = pref
                .as_ref()
                .ok()
                .and_then(Option::as_ref)
                .and_then(|value| value.get("share_failures"))
                .and_then(Value::as_bool);
            vec![
                format!("  {} {}", ok(), bold(email)),
                format!("  {}", share_line(on, false)),
            ]
        }
    }
}

fn share_line(on: Option<bool>, paused: bool) -> String {
    let name = "Share failures";
    if !crate::account::SHARING {
        return format!("{} {} {}", off(), name, dim("not in this version"));
    }
    match on {
        None => format!("{} {} {}", off(), name, dim("unset")),
        Some(enabled) => format!(
            "{} {} {}",
            if enabled { ok() } else { off() },
            name,
            if enabled {
                if paused {
                    alert("paused")
                } else {
                    "on".to_string()
                }
            } else {
                "off".to_string()
            }
        ),
    }
}

fn format_status(data: &StatusData, now: i64, columns: usize) -> String {
    let mut lines = vec![
        format!("\n  {} {}", bold(&accent("fern")), dim(crate::VERSION)),
        format!("\n  {}", bold("Account")),
    ];
    lines.extend(account_rows(&data.session, &data.pref));
    lines.push(format!("\n  {}", bold("Default")));
    lines.extend(pref_rows(&data.pref));
    lines.push(format!("\n  {}", bold("Daemon")));

    let health = data
        .health
        .as_ref()
        .filter(|value| value.get("fern").and_then(Value::as_str).is_some());
    if let Some(health) = health {
        let daemon_version = health["fern"].as_str().unwrap_or_default();
        if daemon_version == crate::VERSION {
            lines.push(format!(
                "  {} {}  {}",
                ok(),
                bold("running"),
                dim(&format!("v{daemon_version}"))
            ));
        } else {
            lines.push(format!(
                "  {} {}  {}  {}",
                warn(),
                bold("running"),
                alert(&format!("v{daemon_version} (CLI is v{})", crate::VERSION)),
                dim("run fern stop")
            ));
        }
        lines.push(format!(
            "  {}{}",
            label("viewers"),
            health.get("viewers").and_then(Value::as_u64).unwrap_or(0)
        ));
        if let Some(daemon) = &data.daemon {
            let runs = daemon
                .get("runs")
                .and_then(Value::as_array)
                .map(|runs| {
                    runs.iter()
                        .map(|run| {
                            let run_id = run.get("run").and_then(Value::as_str).unwrap_or("?");
                            let harness = run.get("harness").and_then(Value::as_str).unwrap_or("?");
                            let model = run.get("model").and_then(Value::as_str);
                            let status =
                                run.get("status").and_then(Value::as_str).unwrap_or("idle");
                            let model = model
                                .map(|id| format!(" · {}", model_name(id)))
                                .unwrap_or_default();
                            let alone = status == "active" && run["orchestrator"] == false;
                            format!(
                                "{run_id}  {harness}{model}  {}{}",
                                if status == "active" {
                                    accent(status)
                                } else {
                                    dim(status)
                                },
                                if alone { ", no Orchestrator" } else { "" }
                            )
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            lines.extend(labeled("runs", &runs));
            let workers = daemon
                .get("workers")
                .and_then(Value::as_array)
                .map(|workers| {
                    workers
                        .iter()
                        .map(|worker| {
                            let id = worker.get("id").and_then(Value::as_str).unwrap_or("?");
                            let harness =
                                worker.get("harness").and_then(Value::as_str).unwrap_or("?");
                            let model = worker.get("model").and_then(Value::as_str).unwrap_or("?");
                            let status = worker
                                .get("status")
                                .and_then(Value::as_str)
                                .unwrap_or("stopped");
                            let status = match status {
                                "working" => accent(status),
                                "failed" => alert(status),
                                _ => dim(status),
                            };
                            format!("{id}  {harness} · {}  {status}", model_name(model))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            lines.extend(labeled("workers", &workers));
        } else {
            lines.push(format!(
                "  {}{}",
                label("runs"),
                dim("not reported by running daemon")
            ));
        }

        lines.push(format!("\n  {}", bold("Quota")));
        let table = quota_rows(
            read_quotas(data.usage.as_ref()),
            columns.saturating_sub(2),
            now,
        );
        if table.is_empty() {
            lines.push(format!("  {}", dim("none reported")));
        }
        for row in table {
            lines.push(format!("  {}", render_runs(&row)));
        }
    } else {
        lines.push(format!("  {} stopped", off()));
    }

    lines.push(format!("\n  {}", bold("Sync")));
    lines.extend(sync_rows(data, now));
    lines.push(format!("\n  {}", bold("Harnesses")));
    lines.extend(data.harnesses.iter().map(harness_row));
    lines.push(String::new());
    lines.join("\n")
}

fn sync_rows(data: &StatusData, now: i64) -> Vec<String> {
    let running = data
        .health
        .as_ref()
        .is_some_and(|value| value.get("fern").and_then(Value::as_str).is_some());
    if !running {
        let mut rows = Vec::new();
        if let Some(share) = data
            .pref
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .and_then(|value| value.get("share_failures"))
            .and_then(Value::as_bool)
        {
            rows.push(format!("  {}", share_line(Some(share), false)));
        }
        rows.push(format!("  {} {}", off(), dim("daemon stopped")));
        return rows;
    }
    let Some(sync) = &data.sync else {
        return vec![format!("  {}", dim("not reported by running daemon"))];
    };
    let share = sync.get("share_failures").and_then(Value::as_bool);
    let blocked = sync
        .get("blocked")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let last_upload = sync.get("last_upload_ms").and_then(Value::as_i64);
    let waiting = sync.get("waiting").and_then(Value::as_u64).unwrap_or(0);
    let db_bytes = sync.get("db_bytes").and_then(Value::as_u64).unwrap_or(0);
    let last_error = sync.get("last_error").and_then(Value::as_str);
    vec![
        format!("  {}", share_line(share, blocked)),
        format!(
            "  {}{}",
            label("uploaded"),
            last_upload
                .map(|ms| format_ago(ms, now))
                .unwrap_or_else(|| dim("never"))
        ),
        format!("  {}{}", label("waiting"), waiting),
        format!("  {}{}", label("local db"), format_bytes(db_bytes)),
        format!(
            "  {}{}",
            label("error"),
            last_error.map(alert).unwrap_or_else(|| dim("none"))
        ),
    ]
}

fn labeled(label_name: &str, rows: &[String]) -> Vec<String> {
    if rows.is_empty() {
        return vec![format!("  {}{}", label(label_name), dim("none"))];
    }
    rows.iter()
        .enumerate()
        .map(|(index, row)| {
            let lead = if index == 0 {
                label(label_name)
            } else {
                " ".repeat(LABEL_WIDTH)
            };
            format!("  {lead}{row}")
        })
        .collect()
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn format_ago(ms: i64, now: i64) -> String {
    let seconds = now.saturating_sub(ms).max(0) / 1000;
    if seconds < 60 {
        "just now".to_string()
    } else if seconds < 3600 {
        format!("{}m ago", seconds / 60)
    } else if seconds < 86_400 {
        format!("{}h ago", seconds / 3600)
    } else {
        format!("{}d ago", seconds / 86_400)
    }
}

/// Print the local failure counts reported by the daemon.
pub async fn failures() -> Result<()> {
    crate::ensure_daemon().await?;
    let response = crate::local::http()
        .get(format!("{}/failures", crate::daemon_url()))
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .context("fern: could not read failures.")?;
    if !response.status().is_success() {
        bail!(
            "fern: could not read failures ({}).",
            response.status().as_u16()
        );
    }
    let counts: Value = response
        .json()
        .await
        .context("fern: daemon returned invalid failure counts.")?;
    println!("{}", format_failures(&counts));
    Ok(())
}

fn format_failures(counts: &Value) -> String {
    fn group(label: &str, counts: Option<&Value>) -> Vec<String> {
        let mut rows = counts
            .and_then(Value::as_object)
            .map(|values| {
                values
                    .iter()
                    .filter_map(|(model, count)| count.as_u64().map(|count| (model, count)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        rows.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(right.0)));
        let mut lines = vec![format!("\n  {}", bold(label))];
        if rows.is_empty() {
            lines.push(format!("  {}", dim("none")));
        } else {
            lines.extend(
                rows.into_iter()
                    .map(|(model, count)| format!("  {count}  {model}")),
            );
        }
        lines
    }
    let days = counts.get("days").and_then(Value::as_f64).unwrap_or(0.0);
    let unit = if days == 1.0 { "day" } else { "days" };
    let mut lines = vec![format!(
        "\n  {} failures  {}",
        bold(&accent("fern")),
        dim(&format!("past {days} {unit}"))
    )];
    lines.extend(group("Worker models", counts.get("workers")));
    lines.extend(group(
        "Driver models with bad briefs",
        counts.get("drivers"),
    ));
    lines.push(String::new());
    lines.join("\n")
}

/// Share a single terminal reader across an interactive command. Each
/// EventStream starts a polling thread and all readers share the input queue.
/// Headless commands and launches with a saved choice never start it.
#[derive(Default)]
pub struct Picker {
    events: Option<EventStream>,
}

impl Picker {
    /// Choose a harness and then one of its supported models.
    pub async fn pick_default(&mut self) -> Result<Option<(String, String)>> {
        let Some(harness_index) = self
            .select("Harness", &["Claude Code", "Codex", "Antigravity"])
            .await?
        else {
            return Ok(None);
        };
        let harness = HARNESS_NAMES[harness_index];
        let models = models_for(harness);
        let labels = models
            .iter()
            .map(|(id, recommended)| {
                if *recommended {
                    format!("{}  {} · recommended", model_name(id), id)
                } else {
                    format!("{}  {}", model_name(id), id)
                }
            })
            .collect::<Vec<_>>();
        let choices = labels.iter().map(String::as_str).collect::<Vec<_>>();
        let Some(index) = self.select("Model", &choices).await? else {
            return Ok(None);
        };
        Ok(models
            .get(index)
            .map(|(model, _)| (harness.to_string(), (*model).to_string())))
    }

    /// Show a safe raw-mode selector. Escape and Ctrl-C cancel with `None`.
    pub async fn select(&mut self, title: &str, choices: &[&str]) -> Result<Option<usize>> {
        if !io::stdin().is_terminal() {
            bail!("fern: interactive terminal required.");
        }
        if choices.is_empty() {
            bail!("fern: no selectable choices.");
        }
        let width = choices
            .iter()
            .map(|choice| UnicodeWidthStr::width(*choice))
            .max()
            .unwrap_or(0);
        let mut selected = 0;
        let mut guard = PickerGuard::default();
        crossterm::terminal::enable_raw_mode().context("fern: could not enable terminal input.")?;
        guard.raw = true;
        {
            let mut stdout = io::stdout().lock();
            stdout.write_all(b"\x1b[?25l")?;
            stdout.flush()?;
        }
        let events = self.events.get_or_insert_with(EventStream::new);
        render_picker(title, choices, width, selected, &mut guard)?;
        let picked = loop {
            let Some(event) = events.next().await else {
                break None;
            };
            let event = event.context("fern: could not read terminal input.")?;
            let Event::Key(key) = event else {
                continue;
            };
            if key.kind != KeyEventKind::Press {
                continue;
            }
            if key.code == KeyCode::Esc
                || (key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL))
            {
                break None;
            }
            match key.code {
                KeyCode::Enter => break Some(selected),
                KeyCode::Up | KeyCode::Char('k') => {
                    selected = (selected + choices.len() - 1) % choices.len();
                    render_picker(title, choices, width, selected, &mut guard)?;
                }
                KeyCode::Down | KeyCode::Char('j') => {
                    selected = (selected + 1) % choices.len();
                    render_picker(title, choices, width, selected, &mut guard)?;
                }
                _ => {}
            }
        };
        guard.finish()?;
        if let Some(index) = picked {
            println!("  {} {}  {}", ok(), dim(title), choices[index]);
        }
        Ok(picked)
    }
}

#[derive(Default)]
struct PickerGuard {
    raw: bool,
    drawn: usize,
}

impl PickerGuard {
    fn finish(&mut self) -> io::Result<()> {
        let mut stdout = io::stdout().lock();
        if self.drawn > 0 {
            write!(stdout, "\x1b[{}A\x1b[J", self.drawn)?;
            self.drawn = 0;
        }
        stdout.write_all(b"\x1b[?25h")?;
        stdout.flush()?;
        if self.raw {
            crossterm::terminal::disable_raw_mode()?;
            self.raw = false;
        }
        Ok(())
    }
}

impl Drop for PickerGuard {
    fn drop(&mut self) {
        if self.drawn > 0 || self.raw {
            let mut stdout = io::stdout().lock();
            if self.drawn > 0 {
                let _ = write!(stdout, "\x1b[{}A\x1b[J", self.drawn);
            }
            let _ = stdout.write_all(b"\x1b[?25h");
            let _ = stdout.flush();
            if self.raw {
                let _ = crossterm::terminal::disable_raw_mode();
            }
            self.drawn = 0;
            self.raw = false;
        }
    }
}

fn render_picker(
    title: &str,
    choices: &[&str],
    width: usize,
    selected: usize,
    guard: &mut PickerGuard,
) -> io::Result<()> {
    let mut lines = vec![format!("  {}  {}", bold(title), dim("↑↓ · enter · esc"))];
    lines.extend(choices.iter().enumerate().map(|(index, choice)| {
        let label = pad_to_width(choice, width);
        if index == selected {
            format!("  {} {}", accent("›"), accent(&bold(&label)))
        } else {
            format!("    {label}")
        }
    }));
    let mut stdout = io::stdout().lock();
    if guard.drawn > 0 {
        write!(stdout, "\x1b[{}A", guard.drawn)?;
    }
    for line in &lines {
        write!(stdout, "\r\x1b[2K{line}\n")?;
    }
    stdout.flush()?;
    guard.drawn = lines.len();
    Ok(())
}

/// Check installed provider login states and offer an explicit login action in a terminal.
pub async fn harness_logins() -> Result<()> {
    let entries =
        futures_util::future::join_all(HARNESS_NAMES.iter().copied().map(check_harness)).await;
    let interactive = io::stdin().is_terminal();
    let mut picker = Picker::default();
    println!("\n  {}", bold("Harnesses"));
    for entry in entries {
        println!("{}", harness_row(&entry));
        if entry.state != HarnessState::Out {
            continue;
        }
        if !interactive {
            let args = LOGIN_ARGS
                .iter()
                .find(|(name, _)| *name == entry.name)
                .map(|(_, args)| args.join(" "))
                .unwrap_or_default();
            println!("  Run {} {} in a terminal to sign in.", entry.name, args);
            continue;
        }
        let prompt = format!("Sign in to {}?", entry.name);
        if picker.select(&prompt, &["Yes", "No"]).await? != Some(0) {
            continue;
        }
        let Ok(mut command) = login_command(entry.name).await else {
            continue;
        };
        let args = LOGIN_ARGS
            .iter()
            .find(|(name, _)| *name == entry.name)
            .map(|(_, args)| *args)
            .unwrap_or(&[]);
        let status = command
            .args(args)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status()
            .await
            .with_context(|| format!("fern: could not start {} login.", entry.name))?;
        if !status.success() {
            bail!(
                "fern: {} login exited with {}.",
                entry.name,
                status.code().unwrap_or(1)
            );
        }
        println!("{}", harness_row(&check_harness(entry.name).await));
    }
    println!();
    Ok(())
}

fn harness_row(entry: &HarnessEntry) -> String {
    let name_width = HARNESS_NAMES
        .iter()
        .map(|name| UnicodeWidthStr::width(*name))
        .max()
        .unwrap_or(0);
    let name = pad_to_width(entry.name, name_width);
    match &entry.state {
        HarnessState::Missing => {
            let install = INSTALL
                .iter()
                .find(|(name, _)| *name == entry.name)
                .map(|(_, command)| *command)
                .unwrap_or("");
            format!(
                "  {} {}  {}",
                dim("–"),
                dim(&name),
                dim(&format!("not installed · {install}"))
            )
        }
        HarnessState::TimedOut(reason) => format!("  {} {}  {reason}", warn(), bold(&name)),
        HarnessState::Out => format!("  {} {}  not signed in", warn(), bold(&name)),
        HarnessState::Account(account) => format!(
            "  {} {}  {}{}",
            ok(),
            bold(&name),
            account.who,
            account
                .plan
                .as_ref()
                .map(|plan| format!(" {}", dim(&format!("· {plan}"))))
                .unwrap_or_default()
        ),
    }
}

async fn check_harness(name: &'static str) -> HarnessEntry {
    let mut command = match login_command(name).await {
        Ok(command) => command,
        Err(error) => {
            let state = if error.is::<tokio::time::error::Elapsed>() {
                HarnessState::TimedOut(error.to_string())
            } else {
                HarnessState::Missing
            };
            return HarnessEntry { name, state };
        }
    };
    let args = STATUS_ARGS
        .iter()
        .find(|(harness, _)| *harness == name)
        .map(|(_, args)| *args)
        .unwrap_or(&[]);
    let result = timeout(
        Duration::from_secs(3),
        command.args(args).stdin(Stdio::null()).output(),
    )
    .await;
    let state = match result {
        Ok(Ok(output)) if output.status.success() => {
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            parse_account(name, &text)
                .map(HarnessState::Account)
                .unwrap_or(HarnessState::Out)
        }
        _ => HarnessState::Out,
    };
    HarnessEntry { name, state }
}

fn parse_account(name: &str, output: &str) -> Option<Account> {
    match name {
        "claude" => {
            let value: Value = serde_json::from_str(output).ok()?;
            if value.get("loggedIn").and_then(Value::as_bool) != Some(true) {
                return None;
            }
            let who = value
                .get("email")
                .and_then(Value::as_str)
                .unwrap_or("signed in")
                .to_string();
            let plan = value
                .get("planTier")
                .or_else(|| value.get("subscriptionType"))
                .and_then(Value::as_str)
                .map(plan_label);
            Some(Account { who, plan })
        }
        "agy" => {
            let who = output
                .split_once("Signed in as ")
                .and_then(|(_, value)| value.split_whitespace().next())
                .unwrap_or("signed in")
                .to_string();
            Some(Account { who, plan: None })
        }
        "codex" => {
            let who = output
                .lines()
                .find_map(|line| line.trim().strip_prefix("Logged in using "))
                .map(|kind| format!("via {}", kind.trim()))
                .unwrap_or_else(|| "signed in".to_string());
            Some(Account { who, plan: None })
        }
        _ => None,
    }
}

fn plan_label(tier: &str) -> String {
    let words = tier.replace('_', " ");
    capitalize(&words)
}

async fn login_command(name: &str) -> Result<Command> {
    let exe = crate::harness::need(name, "").await?;
    let mut command = crate::harness::command(&exe)?;
    crate::harness::clean_env(&mut command);
    Ok(command)
}

fn models_for(harness: &str) -> Vec<(&'static str, bool)> {
    MODELS
        .iter()
        .filter(|(name, _, _)| *name == harness)
        .map(|(_, id, preferred)| (*id, *preferred))
        .collect()
}

/// Return the display label for a harness id.
pub fn driver_name(harness: &str) -> String {
    match harness {
        "claude" => "Claude Code".to_string(),
        "codex" => "Codex".to_string(),
        "agy" => "Antigravity".to_string(),
        other => other.to_string(),
    }
}

/// Return the display label for a model id.
pub fn model_name(model: &str) -> String {
    let bare = model.strip_prefix("agy:").unwrap_or(model);
    if let Some(rest) = bare.strip_prefix("claude-")
        && let Some((family, version)) = rest.split_once('-')
        && !family.is_empty()
        && family.chars().all(|ch| ch.is_ascii_lowercase())
        && !version.is_empty()
    {
        return format!("{} {}", capitalize(family), version.replace('-', "."));
    }
    if let Some(rest) = bare.strip_prefix("gpt-")
        && let Some((version, family)) = rest.split_once('-')
        && !version.is_empty()
        && version.chars().all(|ch| ch.is_ascii_digit() || ch == '.')
        && !family.is_empty()
        && family.chars().all(|ch| ch.is_ascii_lowercase())
    {
        return format!("{} {}", capitalize(family), version);
    }
    if let Some(rest) = bare.strip_prefix("gemini-") {
        let parts = rest.split('-').collect::<Vec<_>>();
        let family = if parts.len() == 1 {
            parts[0]
        } else if parts.len() == 2 && parts[0].chars().all(|ch| ch.is_ascii_digit()) {
            parts[1]
        } else {
            return bare.to_string();
        };
        if !family.is_empty() && family.chars().all(|ch| ch.is_ascii_lowercase()) {
            return capitalize(family);
        }
    }
    bare.to_string()
}

fn capitalize(value: &str) -> String {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

fn label(value: &str) -> String {
    dim(&pad_to_width(value, LABEL_WIDTH))
}

fn pad_to_width(value: &str, width: usize) -> String {
    let used = UnicodeWidthStr::width(value);
    if used >= width {
        value.to_string()
    } else {
        format!("{}{}", value, " ".repeat(width - used))
    }
}

fn clipped(value: &str, width: usize) -> String {
    if UnicodeWidthStr::width(value) <= width {
        return value.to_string();
    }
    if width == 0 {
        return String::new();
    }
    let mut output = String::new();
    let mut used = 0;
    for ch in value.chars() {
        let cells = UnicodeWidthChar::width(ch).unwrap_or(0);
        if used + cells > width - 1 {
            break;
        }
        output.push(ch);
        used += cells;
    }
    format!("{}…", output.trim_end())
}

#[derive(Clone, Debug)]
struct QuotaRow {
    plan: String,
    window: String,
    used: u8,
    reset: Option<i64>,
}

fn quota_rows(value: (Vec<QuotaRow>, bool), cells: usize, now: i64) -> Vec<Vec<Run>> {
    let (rows, mismatch) = value;
    let mut output = Vec::new();
    if mismatch {
        output.push(vec![Run {
            text: clipped("update Fern", cells),
            tone: Tone::Ember,
        }]);
    }
    if rows.is_empty() || cells < 16 {
        return output;
    }

    let mut families: Vec<(String, Vec<(String, Plan)>)> = Vec::new();
    for row in rows {
        let family = family_of(&row.plan);
        let family_index = families
            .iter()
            .position(|(name, _)| *name == family)
            .unwrap_or_else(|| {
                families.push((family.clone(), Vec::new()));
                families.len() - 1
            });
        let pools = &mut families[family_index].1;
        let pool_index = pools
            .iter()
            .position(|(name, _)| *name == row.plan)
            .unwrap_or_else(|| {
                pools.push((row.plan.clone(), Plan::default()));
                pools.len() - 1
            });
        let plan = &mut pools[pool_index].1;
        let reset = row.reset.filter(|reset| *reset > now);
        let next = Some(Window {
            used: row.used,
            reset,
        });
        let current = if row.window == "5h" {
            &mut plan.five_hour
        } else {
            &mut plan.week
        };
        if current
            .as_ref()
            .is_none_or(|existing| row.used > existing.used)
        {
            *current = next;
        }
    }

    let plans = families
        .into_iter()
        .map(|(name, pools)| {
            let mut best = pools
                .first()
                .map(|(_, plan)| plan.clone())
                .unwrap_or_default();
            for (_, pool) in pools.iter().skip(1) {
                if peak(pool) > peak(&best) {
                    best = pool.clone();
                }
            }
            (name, best)
        })
        .collect::<Vec<_>>();
    let names = 4
        .max(
            plans
                .iter()
                .map(|(name, _)| UnicodeWidthStr::width(name.as_str()))
                .max()
                .unwrap_or(0),
        )
        .min(cells.saturating_sub(2 * FIGURE_WIDTH + 4));
    let all_plans = plans.iter().map(|(_, plan)| plan).collect::<Vec<_>>();
    let reset_labels = all_plans
        .iter()
        .map(|plan| {
            [plan.five_hour.as_ref(), plan.week.as_ref()].map(|window| {
                window
                    .and_then(|window| window.reset)
                    .map(|reset| format!(" · {}", reset_label(reset, now)))
                    .unwrap_or_default()
            })
        })
        .collect::<Vec<_>>();

    for tier in TIERS {
        let resets = if tier.resets {
            [0, 1].map(|index| {
                reset_labels
                    .iter()
                    .map(|labels| UnicodeWidthStr::width(labels[index].as_str()))
                    .max()
                    .unwrap_or(0)
            })
        } else {
            [0, 0]
        };
        let room = cells.saturating_sub(names + 2 * tier.gap.len());
        let mut bars = [0, 0];
        let mut columns = [
            tier.heads[0].len().max(FIGURE_WIDTH + resets[0]),
            tier.heads[1].len().max(FIGURE_WIDTH + resets[1]),
        ];
        if tier.bars {
            let bar = room.saturating_sub(2 * (FIGURE_WIDTH + 1) + resets[0] + resets[1]) / 2;
            columns = [
                bar + 1 + FIGURE_WIDTH + resets[0],
                room.saturating_sub(bar + 1 + FIGURE_WIDTH + resets[0]),
            ];
            bars = [
                columns[0].saturating_sub(1 + FIGURE_WIDTH + resets[0]),
                columns[1].saturating_sub(1 + FIGURE_WIDTH + resets[1]),
            ];
            if bars[0] < MIN_BAR
                || bars[1] < MIN_BAR
                || columns[0] < tier.heads[0].len()
                || columns[1] < tier.heads[1].len()
            {
                continue;
            }
        } else if room < columns[0] + columns[1] && tier != TIERS[TIERS.len() - 1] {
            continue;
        }
        let align = |text: &str, width: usize| {
            if tier.right {
                format!(
                    "{}{}",
                    " ".repeat(width.saturating_sub(UnicodeWidthStr::width(text))),
                    text
                )
            } else {
                pad_to_width(text, width)
            }
        };
        output.push(vec![Run {
            text: format!(
                "{}{}{}{}{}",
                pad_to_width("Plan", names),
                tier.gap,
                align(tier.heads[0], columns[0]),
                tier.gap,
                align(tier.heads[1], columns[1])
            )
            .trim_end()
            .to_string(),
            tone: Tone::Dim,
        }]);
        for (index, (name, plan)) in plans.iter().enumerate() {
            let empty_reset = String::new();
            let resets_for_row = if tier.resets {
                [&reset_labels[index][0], &reset_labels[index][1]]
            } else {
                [&empty_reset, &empty_reset]
            };
            let mut line = vec![Run {
                text: pad_to_width(&clipped(name, names), names),
                tone: Tone::Secondary,
            }];
            line.push(Run {
                text: tier.gap.to_string(),
                tone: Tone::Dim,
            });
            line.extend(quota_cell(
                plan.five_hour.as_ref(),
                resets_for_row[0],
                tier,
                bars[0],
                resets[0],
                columns[0],
                false,
            ));
            line.push(Run {
                text: tier.gap.to_string(),
                tone: Tone::Dim,
            });
            line.extend(quota_cell(
                plan.week.as_ref(),
                resets_for_row[1],
                tier,
                bars[1],
                resets[1],
                columns[1],
                true,
            ));
            output.push(line);
        }
        return output;
    }
    output
}

fn peak(plan: &Plan) -> u8 {
    plan.five_hour
        .as_ref()
        .map(|window| window.used)
        .unwrap_or(0)
        .max(plan.week.as_ref().map(|window| window.used).unwrap_or(0))
}

fn family_of(plan: &str) -> String {
    for (prefix, family) in [
        ("Claude", "Claude"),
        ("ChatGPT", "GPT"),
        ("Antigravity", "AGY"),
    ] {
        if plan == prefix || plan.starts_with(&format!("{prefix} ")) {
            return family.to_string();
        }
    }
    plan.split(' ').next().unwrap_or(plan).to_string()
}

fn reset_label(reset: i64, now: i64) -> String {
    if reset - now >= DAY_MS {
        return Local
            .timestamp_millis_opt(reset)
            .single()
            .map(|date| DAYS[date.weekday().num_days_from_sunday() as usize].to_string())
            .unwrap_or_default();
    }
    let minutes = (reset - now)
        .div_euclid(60_000)
        .saturating_add(i64::from((reset - now).rem_euclid(60_000) > 0))
        .clamp(0, 1439);
    if minutes < 60 {
        format!("{minutes}m")
    } else {
        format!("{}h{:02}m", minutes / 60, minutes % 60)
    }
}

fn quota_cell(
    window: Option<&Window>,
    reset: &str,
    tier: Tier,
    bar: usize,
    resets: usize,
    width: usize,
    last: bool,
) -> Vec<Run> {
    let mut runs = Vec::new();
    if let Some(window) = window {
        let tone = quota_tone(window.used);
        if tier.bars {
            let (fill, track) = quota_bar(window.used, bar);
            runs.push(Run { text: fill, tone });
            runs.push(Run {
                text: track,
                tone: Tone::Moss,
            });
            runs.push(Run {
                text: " ".to_string(),
                tone,
            });
        }
        runs.push(Run {
            text: format!("{}%", window.used).pad_left(FIGURE_WIDTH),
            tone,
        });
        if !reset.is_empty() {
            runs.push(Run {
                text: if last {
                    reset.to_string()
                } else {
                    pad_to_width(reset, resets)
                },
                tone: Tone::Dim,
            });
        } else if !last && resets > 0 {
            runs.push(Run {
                text: " ".repeat(resets),
                tone: Tone::Dim,
            });
        }
    } else {
        runs.push(Run {
            text: if tier.right {
                format!("{}--", " ".repeat(width.saturating_sub(2)))
            } else {
                "--".to_string()
            },
            tone: Tone::Dim,
        });
    }
    let used = runs
        .iter()
        .map(|run| UnicodeWidthStr::width(run.text.as_str()))
        .sum::<usize>();
    if !last && width > used {
        runs.push(Run {
            text: " ".repeat(width - used),
            tone: Tone::Dim,
        });
    }
    runs
}

trait PadLeft {
    fn pad_left(self, width: usize) -> String;
}

impl PadLeft for String {
    fn pad_left(self, width: usize) -> String {
        let used = UnicodeWidthStr::width(self.as_str());
        format!("{}{}", " ".repeat(width.saturating_sub(used)), self)
    }
}

fn quota_tone(used: u8) -> Tone {
    if used >= 90 {
        Tone::Ember
    } else if used >= 75 {
        Tone::Crozier
    } else if used >= 60 {
        Tone::Secondary
    } else {
        Tone::Frond
    }
}

fn quota_bar(percent: u8, cells: usize) -> (String, String) {
    let steps = cells.saturating_mul(2);
    let share = percent.min(100) as usize;
    let dots = if share >= 100 {
        steps
    } else {
        ((share * steps + 50) / 100)
            .max(usize::from(share > 0))
            .min(steps.saturating_sub(1))
    };
    let fill = format!(
        "{}{}",
        "⠶".repeat(dots / 2),
        if dots % 2 == 1 { "⠖" } else { "" }
    );
    let track_cells = cells.saturating_sub(UnicodeWidthStr::width(fill.as_str()));
    (fill, "⠒".repeat(track_cells))
}

fn read_quotas(value: Option<&Value>) -> (Vec<QuotaRow>, bool) {
    let Some(value) = value else {
        return (Vec::new(), true);
    };
    let Some(rows) = value.get("rows").and_then(Value::as_array) else {
        return (Vec::new(), true);
    };
    if value.get("version").and_then(Value::as_u64) != Some(1) {
        return (Vec::new(), true);
    }
    let mut parsed = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(plan) = row.get("plan").and_then(Value::as_str) else {
            return (Vec::new(), true);
        };
        let Some(window) = row.get("window").and_then(Value::as_str) else {
            return (Vec::new(), true);
        };
        let Some(used) = row.get("used").and_then(Value::as_u64) else {
            return (Vec::new(), true);
        };
        if plan.trim().is_empty()
            || !plan.bytes().all(|byte| (b' '..=b'~').contains(&byte))
            || !matches!(window, "5h" | "week")
            || used > 100
        {
            return (Vec::new(), true);
        }
        let reset = match row.get("resets_at") {
            Some(Value::Null) => None,
            Some(Value::String(value)) => match chrono::DateTime::parse_from_rfc3339(value) {
                Ok(date) => Some(date.timestamp_millis()),
                Err(_) => return (Vec::new(), true),
            },
            _ => return (Vec::new(), true),
        };
        parsed.push(QuotaRow {
            plan: plan.to_string(),
            window: window.to_string(),
            used: used as u8,
            reset,
        });
    }
    (parsed, false)
}

fn render_runs(runs: &[Run]) -> String {
    runs.iter()
        .map(|run| tint(run.tone, &run.text))
        .collect::<String>()
}

fn color_enabled_for(is_tty: bool, no_color: bool, force_color: Option<&str>) -> bool {
    !no_color && (is_tty || force_color.is_some_and(|value| value != "0"))
}

fn color_enabled() -> bool {
    color_enabled_for(
        io::stdout().is_terminal(),
        std::env::var_os("NO_COLOR").is_some(),
        std::env::var("FORCE_COLOR").ok().as_deref(),
    )
}

fn true_color() -> bool {
    let forced = std::env::var("FERN_TRUECOLOR")
        .unwrap_or_default()
        .to_ascii_lowercase();
    if forced == "1" {
        return true;
    }
    if forced == "0" {
        return false;
    }
    let lower = |key: &str| std::env::var(key).unwrap_or_default().to_ascii_lowercase();
    ["truecolor", "24bit"].contains(&lower("COLORTERM").as_str())
        || [
            "ghostty",
            "iterm.app",
            "wezterm",
            "vscode",
            "kitty",
            "alacritty",
            "warpterminal",
        ]
        .contains(&lower("TERM_PROGRAM").as_str())
        || ["truecolor", "24bit", "direct", "ghostty", "kitty"]
            .iter()
            .any(|term| lower("TERM").contains(term))
}

fn tint(tone: Tone, text: &str) -> String {
    if !color_enabled() {
        return text.to_string();
    }
    let (red, green, blue, ansi): (u8, u8, u8, u8) =
        include!(concat!(env!("OUT_DIR"), "/tones.rs"));
    let color = if true_color() {
        format!("\x1b[38;2;{red};{green};{blue}m")
    } else {
        format!("\x1b[38;5;{ansi}m")
    };
    format!("{color}{text}\x1b[0m")
}

fn bold(text: &str) -> String {
    if color_enabled() {
        format!("\x1b[1m{text}\x1b[22m")
    } else {
        text.to_string()
    }
}

fn accent(text: &str) -> String {
    tint(Tone::Frond, text)
}

fn alert(text: &str) -> String {
    tint(Tone::Ember, text)
}

fn dim(text: &str) -> String {
    tint(Tone::Dim, text)
}

fn ok() -> String {
    accent("✓")
}

fn warn() -> String {
    alert("!")
}

fn off() -> String {
    dim("○")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_names_match_the_launch_labels() {
        assert_eq!(model_name("claude-opus-5-5"), "Opus 5.5");
        assert_eq!(model_name("gpt-6.3-astra"), "Astra 6.3");
        assert_eq!(model_name("gemini-4-hydrogen"), "Hydrogen");
        assert_eq!(model_name("agy:claude-sonnet-5-5"), "Sonnet 5.5");
        assert_eq!(model_name("claude-test-v1-2"), "Test v1.2");
        assert_eq!(driver_name("codex"), "Codex");
        assert_eq!(driver_name("unknown"), "unknown");
    }

    #[test]
    fn model_choices_keep_recommendations_first_and_exclude_unavailable_routes() {
        assert_eq!(
            models_for("codex")
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>(),
            [
                "gpt-6.3-astra",
                "gpt-6.2-sol",
                "gpt-6.2-astra",
                "gpt-6-luna"
            ]
        );
        assert!(
            !models_for("agy")
                .iter()
                .any(|(id, _)| *id == "gemini-4-argon")
        );
        assert!(models_for("agy")[0].1);
        assert!(models_for("agy")[1].1);
    }

    #[test]
    fn preference_format_keeps_columns_and_account_choice() {
        let pref = Ok(Some(json!({
            "version": 2,
            "harness": "codex",
            "model": "gpt-6.3-astra",
            "share_failures": true
        })));
        let session = Ok(Some(json!({"email":"person@example.com"})));
        let formatted = format_pref(&pref, &session);
        assert!(formatted.contains("harness  Codex"));
        assert!(formatted.contains("model    Astra 6.3  gpt-6.3-astra"));
        assert!(formatted.contains("○ Share failures not in this version"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn preference_target_validation_rejects_unknown_routes_before_writing() {
        let bad_harness = vec!["unknown".to_string(), "model".to_string()];
        let error = set_pref(&bad_harness, false, None, Ok(None))
            .await
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            "fern: harness must be one of claude, codex, agy"
        );

        let unavailable = vec!["agy".to_string(), "gemini-4-argon".to_string()];
        let error = set_pref(&unavailable, false, None, Ok(None))
            .await
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("agy has no model gemini-4-argon")
        );
        assert!(error.to_string().contains("gemini-4-neon"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn sharing_turns_off_without_a_server_and_never_on() {
        // The test server address answers nobody, so every case here is offline.
        for session in [
            None,
            Some(
                json!({"access_token":"a","refresh_token":"r","expires_at":4_000_000_000_i64,
                "user_id":"u","email":"person@example.com","notice_version":crate::account::NOTICE_VERSION}),
            ),
        ] {
            if let Some(session) = session {
                std::fs::write(
                    crate::config_dir().join("session.json"),
                    session.to_string(),
                )
                .unwrap();
            }
            let mut saved = preference(Some("codex"), Some("gpt-6-luna"), false);
            saved["share_failures"] = true.into(); // left by an earlier version
            crate::account::save_pref(&saved).await.unwrap();
            let error = pref(&[], false, Some("on")).await.unwrap_err();
            assert_eq!(
                error.to_string(),
                "fern: sharing failure reports is not available in this version."
            );
            let read = async || crate::account::load_pref(false).await.unwrap().unwrap();
            assert_eq!(read().await, saved);
            pref(&[], false, Some("off")).await.unwrap();
            saved["share_failures"] = false.into();
            assert_eq!(read().await, saved);
        }
    }

    #[test]
    fn quota_rows_are_validated_and_keep_table_alignment() {
        let value = json!({
            "version": 1,
            "rows": [
                {"plan":"Claude Max 20x","window":"5h","used":12,"resets_at":null},
                {"plan":"ChatGPT","window":"week","used":94,"resets_at":null}
            ]
        });
        let rows = quota_rows(read_quotas(Some(&value)), 78, 1_800_000_000_000);
        let text = rows
            .iter()
            .map(|row| row.iter().map(|run| run.text.as_str()).collect::<String>())
            .collect::<Vec<_>>();
        assert!(text[0].starts_with("Plan     5h used"));
        assert!(text[0].ends_with("Week used"));
        assert!(
            text.iter()
                .all(|row| UnicodeWidthStr::width(row.as_str()) <= 78)
        );
        assert!(text[1].starts_with("Claude   "));
        assert!(text[1].contains("12%"));
        assert!(text[2].starts_with("GPT      "));
        assert!(text[2].contains("94%"));

        let bad = json!({"version": 1, "rows": [{"plan":"Claude", "window":"5h", "used":101, "resets_at":null}]});
        let mismatch = quota_rows(read_quotas(Some(&bad)), 78, 0);
        assert_eq!(mismatch[0][0].text, "update Fern");
    }

    #[test]
    fn quota_reset_labels_and_family_names_are_stable() {
        let now = 1_000_000;
        assert_eq!(reset_label(now + 30_000, now), "1m");
        assert_eq!(reset_label(now + 3_660_000, now), "1h01m");
        assert_eq!(family_of("Claude Max 20x"), "Claude");
        assert_eq!(family_of("ChatGPT Plus"), "GPT");
        assert_eq!(family_of("Antigravity Pro"), "AGY");
    }

    #[test]
    fn provider_login_status_parsing_never_assumes_claude_login() {
        assert_eq!(parse_account("claude", r#"{"loggedIn":false}"#), None);
        assert_eq!(
            parse_account(
                "claude",
                r#"{"loggedIn":true,"email":"a@example.com","planTier":"max_20x"}"#
            ),
            Some(Account {
                who: "a@example.com".into(),
                plan: Some("Max 20x".into())
            })
        );
        assert_eq!(
            parse_account("codex", "Logged in using ChatGPT"),
            Some(Account {
                who: "via ChatGPT".into(),
                plan: None
            })
        );
    }

    #[test]
    fn no_color_and_non_terminal_picker_checks_are_strict() {
        assert!(!color_enabled_for(true, true, Some("1")));
        assert!(color_enabled_for(false, false, Some("1")));
        assert!(!color_enabled_for(false, false, Some("0")));
    }

    #[test]
    fn failure_counts_are_separated_and_sorted() {
        let counts = |days: f64| {
            format_failures(&json!({
                "days": days,
                "workers": {"z": 1, "a": 3, "b": 3},
                "drivers": {"gpt-6-luna": 2}
            }))
        };
        for (days, period) in [
            (14.0, "past 14 days\n"),
            (1.0, "past 1 day\n"),
            (0.5, "past 0.5 days\n"),
        ] {
            let text = counts(days);
            assert!(text.contains(period), "{days}: {text}");
        }
        let text = counts(14.0);
        assert!(text.contains("Worker models\n  3  a\n  3  b\n  1  z"));
        assert!(text.contains("Driver models with bad briefs\n  2  gpt-6-luna"));
    }

    #[test]
    fn status_format_preserves_sections_alignment_and_daemon_diagnostics() {
        let now = 1_800_000_000_000;
        let data = StatusData {
            pref: Ok(Some(json!({
                "version": 2,
                "harness": "claude",
                "model": "claude-opus-5-5",
                "share_failures": false
            }))),
            session: Ok(Some(json!({"email":"person@example.com"}))),
            health: Some(json!({"fern":"old","viewers":2})),
            daemon: Some(json!({
                "runs":[{"run":"r1","harness":"claude-code","model":"claude-opus-5-5","status":"active","orchestrator":true},
                    {"run":"r2","harness":"codex","model":null,"status":"active","orchestrator":false},
                    {"run":"r3","harness":"codex","model":null,"status":"idle","orchestrator":false}],
                "workers":[{"id":"w1","harness":"codex","model":"gpt-6.3-astra","status":"working"}]
            })),
            usage: Some(
                json!({"version":1,"rows":[{"plan":"Claude","window":"5h","used":12,"resets_at":null}]}),
            ),
            sync: Some(json!({
                "share_failures":true,
                "blocked":false,
                "last_upload_ms":now - 120_000,
                "waiting":3,
                "db_bytes":51_200,
                "last_error":"rate limited (429)"
            })),
            harnesses: vec![
                HarnessEntry {
                    name: "codex",
                    state: HarnessState::Out,
                },
                HarnessEntry {
                    name: "claude",
                    state: HarnessState::TimedOut("unknown version".into()),
                },
            ],
        };
        let formatted = format_status(&data, now, 80);
        assert!(formatted.contains("CLI is v"));
        assert!(formatted.contains("viewers  2"));
        assert!(formatted.contains("r1  claude-code · Opus 5.5  active"));
        assert!(formatted.contains("r2  codex  active, no Orchestrator"));
        assert!(
            formatted
                .lines()
                .any(|line| line.ends_with("r3  codex  idle"))
        );
        assert!(formatted.contains("w1  codex · Astra 6.3  working"));
        assert!(formatted.contains("uploaded 2m ago"));
        assert!(formatted.contains("local db 50.0 KB"));
        assert!(formatted.contains("error    rate limited (429)"));
        assert!(formatted.contains("! codex   not signed in"));
        assert!(formatted.contains("! claude  unknown version"));
    }
}
