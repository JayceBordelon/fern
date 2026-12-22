//! The catalog is compiled in and every clock reading arrives as an
//! argument, so routing is pure computation with no I/O and no blocking.

use crate::connections;
use anyhow::{Context, Result, anyhow, bail};
use chrono::DateTime;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, OnceLock};

const CATALOG_JSON: &str = include_str!("../models.json");
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_DAYS: f64 = 14.0;
// How long the tools a client reported count as current.
const INVENTORY_MS: i64 = 5 * 60_000;

const TASKS: [&str; 7] = [
    "explore",
    "research",
    "implement",
    "implement_hard",
    "review",
    "long_horizon",
    "quick",
];
const SIZES: [&str; 3] = ["small", "medium", "large"];
const HEADROOM: [f64; 3] = [5.0, 15.0, 40.0];
// Representative input tokens per size, used only to compare prices.
const INPUT_TOKENS: [f64; 3] = [8_000.0, 64_000.0, 300_000.0];
// Representative output tokens for pricing, in ascending effort order.
const LEVELS: [(&str, f64); 5] = [
    ("low", 1_000.0),
    ("medium", 2_000.0),
    ("high", 4_000.0),
    ("xhigh", 8_000.0),
    ("max", 16_000.0),
];

#[derive(Deserialize)]
struct Catalog {
    routes: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    harness: String,
    quota: String,
    #[serde(default = "available_by_default")]
    available: bool,
    efforts: Vec<String>,
    default_effort: String,
    usd_per_million: Price,
    long: Option<LongPrice>,
}

#[derive(Deserialize)]
struct Price {
    input: f64,
    output: f64,
}

#[derive(Deserialize)]
struct LongPrice {
    above: f64,
    input: f64,
    output: f64,
}

fn available_by_default() -> bool {
    true
}

fn parse_catalog(data: &str) -> Result<Catalog> {
    let catalog: Catalog = serde_json::from_str(data)?;
    for entry in &catalog.routes {
        if !entry.efforts.contains(&entry.default_effort) {
            bail!(
                "{} does not support its default effort {}.",
                entry.id,
                entry.default_effort
            );
        }
        for level in &entry.efforts {
            output_budget(level).with_context(|| format!("Invalid effort on {}", entry.id))?;
        }
    }
    Ok(catalog)
}

/// Validate the compiled routes before checking live model listings.
pub fn check_catalog() -> Result<()> {
    catalog().map(|_| ())
}

fn catalog() -> Result<&'static Catalog> {
    static CATALOG: OnceLock<Result<Catalog, String>> = OnceLock::new();
    CATALOG
        .get_or_init(|| parse_catalog(CATALOG_JSON).map_err(|err| format!("{err:#}")))
        .as_ref()
        .map_err(|err| anyhow!("cli/models.json: {err}"))
}

fn catalog_entry(model: &str) -> Option<&'static Entry> {
    catalog()
        .ok()?
        .routes
        .iter()
        .find(|entry| entry.id == model)
}

pub fn driver_model(harness: &str, model: &str) -> bool {
    catalog_entry(model).is_some_and(|entry| entry.available && entry.harness == harness)
}

fn quota_pool(model: &str) -> Option<&'static str> {
    catalog_entry(model).map(|entry| entry.quota.as_str())
}

pub fn estimated_usd(model: &str, input: u64, output: u64) -> Option<f64> {
    catalog_entry(model).map(|entry| token_cost(entry, input as f64, output as f64))
}

fn token_cost(entry: &Entry, input: f64, output: f64) -> f64 {
    let price = match &entry.long {
        Some(long) if input > long.above => (long.input, long.output),
        _ => (entry.usd_per_million.input, entry.usd_per_million.output),
    };
    (input * price.0 + output * price.1) / 1_000_000.0
}

struct Window {
    window: String,
    used: f64,
    resets_at: Option<String>,
}

fn str_field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .with_context(|| format!("Expected a string {key}."))
}

fn parse_window(value: &Value) -> Result<Window> {
    let window = str_field(value, "window")?;
    let used = value
        .get("used")
        .and_then(Value::as_f64)
        .context("Quota window needs a numeric used value.")?;
    let resets_at = match value.get("resets_at") {
        Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        _ => bail!("Quota window needs resets_at as a timestamp or null."),
    };
    Ok(Window {
        window: window.to_owned(),
        used,
        resets_at,
    })
}

fn parse_availability(available: &Value) -> Result<HashMap<String, Vec<Window>>> {
    let pools = available
        .as_object()
        .context("Availability must be an object of quota windows by pool.")?;
    pools
        .iter()
        .map(|(pool, windows)| -> Result<(String, Vec<Window>)> {
            let windows = windows.as_array().with_context(|| {
                format!("Availability for {pool} must be a list of quota windows.")
            })?;
            let windows = windows
                .iter()
                .map(parse_window)
                .collect::<Result<Vec<_>>>()?;
            Ok((pool.clone(), windows))
        })
        .collect()
}

fn parse_ms(text: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.timestamp_millis())
}

// The first limits after an unreported reset can already describe the next window.
// Week windows span seven days and every other window spans five hours.
fn reset_since(window: &Window, failed_at: i64, now: i64) -> bool {
    let Some(end) = window.resets_at.as_deref().and_then(parse_ms) else {
        return false;
    };
    let span = if window.window == "week" {
        7 * DAY_MS
    } else {
        5 * 3_600_000
    };
    let start = end - span;
    (end > failed_at && end <= now) || (start > failed_at && start <= now)
}

struct Failure<'a> {
    model: &'a str,
    task: &'a str,
    at: i64,
    blame: &'a str,
    // None means no quotaUntil field, Some(None) means an unreported reset and Some(Some(ms)) a reported one.
    quota_until: Option<Option<i64>>,
}

fn parse_failure(value: &Value) -> Result<Failure<'_>> {
    let quota_until = match value.get("quotaUntil") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(until) => {
            Some(Some(until.as_i64().context(
                "Failure quotaUntil must be a millisecond timestamp or null.",
            )?))
        }
    };
    Ok(Failure {
        model: str_field(value, "model")?,
        task: str_field(value, "task")?,
        at: value
            .get("at")
            .and_then(Value::as_i64)
            .context("Failure at must be a millisecond timestamp.")?,
        blame: str_field(value, "blame")?,
        quota_until,
    })
}

fn window_days() -> Result<f64> {
    let days = match std::env::var("FERN_FAILURE_WINDOW_DAYS") {
        Ok(text) => text.trim().parse::<f64>().unwrap_or(f64::NAN),
        Err(std::env::VarError::NotPresent) => DEFAULT_WINDOW_DAYS,
        Err(std::env::VarError::NotUnicode(_)) => f64::NAN,
    };
    if days.is_finite() && days > 0.0 {
        Ok(days)
    } else {
        bail!("FERN_FAILURE_WINDOW_DAYS must be positive.")
    }
}

fn cutoff_at(now: i64, window_days: f64) -> i64 {
    // Flooring the span keeps every whole millisecond on the same side of the cutoff as the fractional value.
    now - (window_days * DAY_MS as f64).floor() as i64
}

/// Oldest failure time still counted. Panics when FERN_FAILURE_WINDOW_DAYS is invalid, which `route`
/// reports as an error before it calls anything that would panic.
pub fn failure_cutoff(now: i64) -> i64 {
    cutoff_at(
        now,
        window_days().expect("FERN_FAILURE_WINDOW_DAYS must be positive."),
    )
}

fn output_budget(level: &str) -> Result<f64> {
    LEVELS
        .iter()
        .find(|(name, _)| *name == level)
        .map(|(_, budget)| *budget)
        .ok_or_else(|| anyhow!("Unknown effort {level}."))
}

/// Time a provider limit resets, read from an error message or the freshest usage data for the model's pool.
pub fn quota_reset(model: &str, available: &Value, message: &str, now: i64) -> Option<i64> {
    static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:reset(?:s|ting)?|try again|retry)(?: at| after| on|:)?\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(?:Z|[+-][0-9]{2}:[0-9]{2}))")
            .expect("timestamp pattern")
    });
    static DELAY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:resets?|retry|try again) (?:in|after) ([0-9]+)\s*(seconds?|minutes?|hours?|[smh])(?-u:\b)").expect("delay pattern")
    });
    if let Some(reset) = TIMESTAMP
        .captures(message)
        .and_then(|caps| parse_ms(&caps[1]))
    {
        return Some(reset);
    }
    if let Some(caps) = DELAY.captures(message) {
        let amount = caps[1].parse::<i64>().unwrap_or(i64::MAX);
        let unit_ms = match caps[2].chars().next().map(|unit| unit.to_ascii_lowercase()) {
            Some('h') => 3_600_000,
            Some('m') => 60_000,
            _ => 1_000,
        };
        return Some(now.saturating_add(amount.saturating_mul(unit_ms)));
    }
    let pool = quota_pool(model)?;
    let windows = parse_availability(available).ok()?;
    windows
        .get(pool)?
        .iter()
        .filter_map(|window| {
            let reset = parse_ms(window.resets_at.as_deref()?)?;
            (reset > now).then_some((window.used, reset))
        })
        .max_by(|a, b| {
            a.0.partial_cmp(&b.0)
                .unwrap_or(Ordering::Equal)
                .then(a.1.cmp(&b.1))
        })
        .map(|(_, reset)| reset)
}

/// A failure affects this attempt's effort independently of the model
/// failure window, which is shared across tasks of the same type.
#[derive(Clone, Copy)]
pub(crate) enum Effort<'a> {
    Default,
    Explicit(&'a str),
    Climb(usize),
}

impl<'a> Effort<'a> {
    pub(crate) fn for_attempt(
        requested: Option<&'a str>,
        failed: Option<&'a Value>,
    ) -> Result<Self> {
        if let Some(level) = requested {
            return Ok(Self::Explicit(level));
        }
        let Some(previous) = failed else {
            return Ok(Self::Default);
        };
        let level = previous["effort"]
            .as_str()
            .context("Missing previous effort.")?;
        if previous["effort_source"] == "explicit" {
            return Ok(Self::Explicit(level));
        }
        let index = LEVELS
            .iter()
            .position(|(name, _)| *name == level)
            .context("Unknown previous effort.")?;
        Ok(Self::Climb((index + 1).min(LEVELS.len() - 1)))
    }

    fn resolve(self, entry: &'a Entry) -> Option<&'a str> {
        let supports = |name: &str| entry.efforts.iter().any(|e| e == name);
        match self {
            Self::Default => Some(&entry.default_effort),
            Self::Explicit(level) => supports(level).then_some(level),
            Self::Climb(target) => LEVELS[..=target]
                .iter()
                .rev()
                .find(|(name, _)| supports(name))
                .map(|(name, _)| *name),
        }
    }

    fn source(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Explicit(_) => "explicit",
            Self::Climb(_) => "climbed",
        }
    }
}

pub fn route(
    task: &str,
    size: &str,
    available: &Value,
    failures: &[Value],
    model: Option<&str>,
    now: i64,
) -> Result<Value> {
    worker_route(task, size, available, failures, model, Effort::Default, now)
}

pub(crate) fn worker_route(
    task: &str,
    size: &str,
    available: &Value,
    failures: &[Value],
    model: Option<&str>,
    effort: Effort<'_>,
    now: i64,
) -> Result<Value> {
    route_within(
        window_days()?,
        task,
        size,
        available,
        failures,
        (model, effort),
        now,
    )
}

/// One action a worker has to take through a client's own connection.
/// The caller records what the user answered and what each client reported. The router compares those
/// records and never widens one. The action stays out of every route, reason and error.
pub struct Handoff<'a> {
    /// The chat that asks, and the `local::workspace_id` of the worker's folder.
    pub run: &'a str,
    pub session: &'a str,
    pub workspace: &'a str,
    /// `{server, operation, resource, recipient}`, compared character by character.
    /// `recipient` is null when nothing is sent to anyone.
    pub action: &'a Value,
    /// The user's answers as `{run, session, harness, action, allow, until_ms}`.
    /// Drop a one-time approval once it is used, and a denial only when the user answers again.
    pub decisions: &'a [Value],
    /// Snapshots from `connections`, each with the `run`, `session` and `workspace` it was taken for.
    pub inventories: &'a [Value],
    /// The user gave this worker full access.
    pub full: bool,
}

#[derive(PartialEq)]
struct Action<'a> {
    server: &'a str,
    operation: &'a str,
    resource: &'a str,
    recipient: Option<&'a str>,
}

/// Every field has to name one thing. Refuse a missing field, a wildcard and text that can hide its value.
fn exact(action: &Value) -> Option<Action<'_>> {
    fn one(value: &Value) -> Option<&str> {
        let hidden = |c: char| {
            c.is_control()
                || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
        };
        value.as_str().filter(|text| {
            !text.is_empty()
                && text.len() <= 512
                && text.trim() == *text
                && !text.contains('*')
                && !text.contains(hidden)
        })
    }
    let fields = action.as_object().filter(|fields| fields.len() == 4)?;
    Some(Action {
        server: one(fields.get("server")?)?,
        operation: one(fields.get("operation")?)?,
        resource: one(fields.get("resource")?)?,
        recipient: match fields.get("recipient")? {
            Value::Null => None,
            value => Some(one(value)?),
        },
    })
}

/// The clients whose workers may take this exact action now.
fn cleared(handoff: &Handoff<'_>, now: i64) -> Result<HashSet<&'static str>> {
    let action = exact(handoff.action)
        .context("Name one exact server, operation, resource and recipient.")?;
    let mut approved = Vec::new();
    for decision in handoff.decisions {
        let unclear = "An approval record is incomplete, so this action cannot be routed.";
        let decided = exact(&decision["action"]).context(unclear)?;
        if decision["allow"].as_bool().context(unclear)? {
            if decided == action
                && decision["run"] == handoff.run
                && decision["session"] == handoff.session
                && decision["until_ms"].as_i64().context(unclear)? > now
            {
                approved.push(&decision["harness"]);
            }
        } else if (decided.operation, decided.resource, decided.recipient)
            == (action.operation, action.resource, action.recipient)
        {
            // Clients can name one server differently. A denial covers every name, client, chat and age.
            bail!("The user declined this action. Do not send it to another client.");
        }
    }
    if approved.is_empty() {
        bail!("The user has not approved this exact action in this chat.");
    }
    let clients: HashSet<_> = catalog()?
        .routes
        .iter()
        .map(|entry| entry.harness.as_str())
        .filter(|client| {
            approved.iter().any(|name| *name == client)
                && connections::worker_reaches(client, handoff.full)
                && reported(handoff, client, &action, now)
        })
        .collect();
    if clients.is_empty() {
        bail!(
            "No approved client reports this tool for its workers. Check Settings > Connections."
        );
    }
    Ok(clients)
}

/// The newest snapshot for this chat and folder has to be current and name the tool on a connected server.
fn reported(handoff: &Handoff<'_>, client: &str, action: &Action<'_>, now: i64) -> bool {
    let newest = handoff
        .inventories
        .iter()
        .filter(|view| {
            view["harness"] == client
                && view["run"] == handoff.run
                && view["session"] == handoff.session
                && view["workspace"] == handoff.workspace
        })
        .max_by_key(|view| view["checked_ms"].as_i64());
    let Some(view) = newest else {
        return false;
    };
    let age = now.saturating_sub(view["checked_ms"].as_i64().unwrap_or(i64::MIN));
    let servers = view["servers"].as_array().into_iter().flatten();
    let named: Vec<_> = servers.filter(|row| row["name"] == action.server).collect();
    let [server] = named[..] else {
        return false;
    };
    (0..=INVENTORY_MS).contains(&age)
        && server["status"] == "connected"
        && server["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|tool| tool == action.operation))
}

/// As `route`, for a worker that has to act through a connected service. Clients that are not cleared
/// for the action lose their quota pools first, so no price, failure or named model can bring one back.
pub fn route_handoff(
    handoff: &Handoff<'_>,
    task: &str,
    size: &str,
    available: &Value,
    failures: &[Value],
    model: Option<&str>,
    now: i64,
) -> Result<Value> {
    let clients = cleared(handoff, now)?;
    if model
        .and_then(catalog_entry)
        .is_some_and(|entry| !clients.contains(entry.harness.as_str()))
    {
        bail!("The client for that model is not approved and connected for this action.");
    }
    let routes = &catalog()?.routes;
    let mut pools = available
        .as_object()
        .cloned()
        .context("Availability must be an object of quota windows by pool.")?;
    pools.retain(|pool, _| {
        routes
            .iter()
            .any(|entry| entry.quota == *pool && clients.contains(entry.harness.as_str()))
    });
    route(task, size, &Value::Object(pools), failures, model, now)
}

/// The checks of `route_within` that need no live usage, so a task is refused when it is queued.
pub(crate) fn validate_worker(
    task: &str,
    size: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<()> {
    check_request(task, size, model, effort)?;
    if let Some(model) = model
        && catalog_entry(model).is_none()
    {
        bail!(
            "No available route for {size} {task} with model \"{model}\". Check availability, sign-in and quota."
        );
    }
    Ok(())
}

/// Returns the position of `size`.
fn check_request(
    task: &str,
    size: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<usize> {
    if !TASKS.contains(&task) {
        bail!("Choose a task type from {}.", TASKS.join(", "));
    }
    let size_index = SIZES
        .iter()
        .position(|name| *name == size)
        .ok_or_else(|| anyhow!("Choose a size from {}.", SIZES.join(", ")))?;
    if let (Some(entry), Some(level)) = (model.and_then(catalog_entry), effort)
        && !entry.efforts.iter().any(|e| e == level)
    {
        bail!(
            "{} does not support effort {level}. Supported efforts are {}. Try {} or choose a model supporting {level}.",
            entry.id,
            entry.efforts.join(", "),
            entry.efforts.last().context("No supported efforts")?
        );
    }
    if let Some(level) = effort {
        output_budget(level)?;
    }
    Ok(size_index)
}

fn route_within(
    window_days: f64,
    task: &str,
    size: &str,
    available: &Value,
    failures: &[Value],
    (model, effort): (Option<&str>, Effort<'_>),
    now: i64,
) -> Result<Value> {
    let explicit = match effort {
        Effort::Explicit(level) => Some(level),
        _ => None,
    };
    let size_index = check_request(task, size, model, explicit)?;
    let multiplier = if task == "long_horizon" || task == "implement_hard" {
        2.0
    } else {
        1.0
    };
    let headroom = if task == "quick" && size == "small" {
        1.0
    } else {
        HEADROOM[size_index] * multiplier
    };
    let cutoff = cutoff_at(now, window_days);

    let pools = parse_availability(available)?;
    let mut latest: HashMap<&str, i64> = HashMap::new();
    let mut exhausted: HashSet<&'static str> = HashSet::new();
    for raw in failures {
        let failure = parse_failure(raw)?;
        if failure.blame != "worker" || failure.at > now {
            continue;
        }
        if let Some(quota_until) = failure.quota_until {
            // A provider limit affects every task in its pool, never the model's failure window.
            let Some(pool) = quota_pool(failure.model) else {
                continue;
            };
            match quota_until {
                None => {
                    let reset = pools.get(pool).is_some_and(|windows| {
                        windows
                            .iter()
                            .any(|window| reset_since(window, failure.at, now))
                    });
                    if !reset && failure.at >= cutoff {
                        exhausted.insert(pool);
                    }
                }
                Some(until) if until > now => {
                    exhausted.insert(pool);
                }
                Some(_) => {}
            }
            continue;
        }
        if failure.task != task || failure.at < cutoff {
            continue;
        }
        latest
            .entry(failure.model)
            .and_modify(|at| *at = (*at).max(failure.at))
            .or_insert(failure.at);
    }

    struct Candidate<'a> {
        entry: &'a Entry,
        effort: &'a str,
        cost: f64,
        quota: String,
        failed_at: Option<i64>,
    }

    let mut candidates = Vec::new();
    for entry in &catalog()?.routes {
        if model.is_some_and(|wanted| entry.id.as_str() != wanted) || !entry.available {
            continue;
        }
        if exhausted.contains(entry.quota.as_str()) {
            continue;
        }
        let Some(windows) = pools.get(&entry.quota) else {
            continue;
        };
        let live: Vec<&Window> = windows
            .iter()
            .filter(|window| match &window.resets_at {
                None => true,
                Some(text) => parse_ms(text).is_some_and(|reset| reset > now),
            })
            .collect();
        let used = live
            .iter()
            .fold(0.0_f64, |most, window| most.max(window.used));
        let left = 100.0 - used;
        if left <= 0.0 || (model.is_none() && left < headroom) {
            continue;
        }
        let Some(level) = effort.resolve(entry) else {
            continue;
        };
        let budget = output_budget(level)?;
        candidates.push(Candidate {
            entry,
            effort: level,
            cost: token_cost(entry, INPUT_TOKENS[size_index], budget),
            quota: if live.is_empty() {
                "quota unknown".to_owned()
            } else {
                format!("{left}% left")
            },
            failed_at: latest.get(entry.id.as_str()).copied(),
        });
    }

    candidates.sort_by(|a, b| a.cost.partial_cmp(&b.cost).unwrap_or(Ordering::Equal));
    let Some(pick_at) = candidates
        .iter()
        .position(|candidate| model.is_some() || candidate.failed_at.is_none())
    else {
        let reason = match model {
            Some(_) => "Check availability, sign-in and quota.".to_owned(),
            None if !candidates.is_empty() => {
                "Every eligible model failed this task recently.".to_owned()
            }
            None => format!("Check sign-in and the {headroom}% quota requirement."),
        };
        let subject = match model {
            Some(wanted) => format!(" with model \"{wanted}\""),
            None => String::new(),
        };
        bail!("No available route for {size} {task}{subject}. {reason}");
    };

    let pick = &candidates[pick_at];
    let mut reason = vec![
        pick.entry.id.clone(),
        (if model.is_some() {
            "User override"
        } else {
            "cheapest without a recent failure"
        })
        .to_owned(),
        format!("~${:.3}", pick.cost),
    ];
    for other in &candidates[..pick_at] {
        if let Some(failed_at) = other.failed_at {
            let days_ago = (now - failed_at).div_euclid(DAY_MS);
            reason.push(format!(
                "skipped {} (failed {task} {days_ago}d ago)",
                other.entry.id
            ));
        }
    }
    reason.push(pick.quota.clone());
    let model_name = pick
        .entry
        .id
        .strip_prefix("agy:")
        .unwrap_or(pick.entry.id.as_str());
    Ok(json!({
        "harness": pick.entry.harness,
        "model": model_name,
        "effort": pick.effort,
        "effort_source": effort.source(),
        "reason": reason.join(", "),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{SecondsFormat, Utc};

    const NOW: i64 = 30 * DAY_MS;
    const HAIKU: &str = "claude-haiku-5-5";

    fn window(used: f64, span: &str) -> Value {
        json!({"plan": "ChatGPT", "window": span, "used": used, "resets_at": null})
    }

    fn resetting(used: f64, span: &str, resets_at: i64) -> Value {
        let resets_at = DateTime::<Utc>::from_timestamp_millis(resets_at)
            .expect("timestamp in range")
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        json!({"plan": "ChatGPT", "window": span, "used": used, "resets_at": resets_at})
    }

    fn pools(entries: &[(&str, Value)]) -> Value {
        let mut map = serde_json::Map::new();
        for (pool, windows) in entries {
            map.insert(pool.to_string(), windows.clone());
        }
        Value::Object(map)
    }

    fn all() -> Value {
        pools(&[
            ("claude", json!([])),
            ("codex", json!([])),
            ("gemini", json!([])),
            ("3p", json!([])),
        ])
    }

    #[test]
    fn retries_step_from_the_last_effort_and_price_the_new_level() {
        let mut prior = route_now("quick", "small", &all(), &[], Some("claude-opus-5-6")).unwrap();
        for (level, cost) in [
            ("high", "$0.056"),
            ("xhigh", "$0.096"),
            ("max", "$0.176"),
            ("max", "$0.176"),
        ] {
            let effort = Effort::for_attempt(None, Some(&prior)).unwrap();
            prior = worker_route(
                "quick",
                "small",
                &all(),
                &[],
                Some("claude-sonnet-5-6"),
                effort,
                NOW,
            )
            .unwrap();
            assert_eq!(prior["effort"], level);
            assert_eq!(prior["effort_source"], "climbed");
            assert!(text(&prior, "reason").contains(cost), "{prior}");
        }
        // Switching models changes the ceiling, even on a lower-capacity route.
        for (model, cap) in [
            ("gemini-4-neon", "xhigh"),
            ("gemini-4-carbon", "high"),
            ("agy:claude-opus-5-5", "high"),
        ] {
            let effort = Effort::for_attempt(None, Some(&prior)).unwrap();
            let pick =
                worker_route("quick", "small", &all(), &[], Some(model), effort, NOW).unwrap();
            assert_eq!(pick["effort"], cap);
            assert_eq!(pick["effort_source"], "climbed");
        }
    }

    #[test]
    fn a_retry_keeps_explicit_effort_or_requires_a_new_choice() {
        let prior = json!({"effort":"max","effort_source":"explicit"});
        let previous = Effort::for_attempt(None, Some(&prior)).unwrap();
        let error = worker_route(
            "review",
            "medium",
            &all(),
            &[],
            Some("gemini-4-carbon"),
            previous,
            NOW,
        )
        .unwrap_err();
        assert!(error.to_string().contains("low, medium, high"));
        let changed = Effort::for_attempt(Some("low"), Some(&prior)).unwrap();
        let pick = worker_route(
            "review",
            "medium",
            &all(),
            &[],
            Some("gemini-4-carbon"),
            changed,
            NOW,
        )
        .unwrap();
        assert_eq!(pick["effort"], "low");
        assert_eq!(pick["effort_source"], "explicit");
    }

    #[test]
    fn requested_effort_is_exact_or_explains_supported_levels() {
        for (name, _) in LEVELS {
            let pick = worker_route(
                "quick",
                "small",
                &all(),
                &[],
                None,
                Effort::Explicit(name),
                NOW,
            )
            .unwrap();
            assert_eq!(pick["effort"], name);
            assert_eq!(pick["effort_source"], "explicit");
        }
        let err = worker_route(
            "quick",
            "small",
            &all(),
            &[],
            Some("gemini-4-carbon"),
            Effort::Explicit("max"),
            NOW,
        )
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("low, medium, high") && err.contains("Try high"),
            "{err}"
        );
        assert_eq!(
            route_now("quick", "small", &all(), &[], None).unwrap()["effort_source"],
            "default"
        );
    }

    fn failure(model: &str, task: &str, at: i64) -> Value {
        json!({"model": model, "task": task, "at": at, "blame": "worker"})
    }

    fn with_quota(mut value: Value, until: Value) -> Value {
        value["quotaUntil"] = until;
        value
    }

    fn route_now(
        task: &str,
        size: &str,
        available: &Value,
        failures: &[Value],
        model: Option<&str>,
    ) -> Result<Value> {
        route_within(
            DEFAULT_WINDOW_DAYS,
            task,
            size,
            available,
            failures,
            (model, Effort::Default),
            NOW,
        )
    }

    fn text<'a>(route: &'a Value, key: &str) -> &'a str {
        route[key].as_str().expect("route field is a string")
    }

    fn error_text(result: Result<Value>) -> String {
        result.expect_err("expected a routing error").to_string()
    }

    #[test]
    fn cheapest_eligible_model_wins_and_catalog_order_breaks_price_ties() {
        let quick = route_now("quick", "small", &all(), &[], None).unwrap();
        assert_eq!(text(&quick, "harness"), "claude");
        assert_eq!(text(&quick, "model"), HAIKU);
        assert_eq!(text(&quick, "effort"), "medium");
        let gemini = pools(&[("gemini", json!([]))]);
        assert_eq!(
            text(
                &route_now("quick", "small", &gemini, &[], None).unwrap(),
                "model"
            ),
            "gemini-4-hydrogen"
        );
        let codex = pools(&[("codex", json!([]))]);
        assert_eq!(
            text(
                &route_now("quick", "large", &codex, &[], None).unwrap(),
                "model"
            ),
            "gpt-6-luna"
        );
        assert_eq!(
            text(
                &route_now("implement_hard", "large", &all(), &[], None).unwrap(),
                "model"
            ),
            "gpt-6-luna"
        );
    }

    #[test]
    fn recent_worker_failure_skips_the_cheapest_model_for_that_task() {
        let failures = [failure(HAIKU, "quick", NOW - 2 * DAY_MS)];
        let pick = route_now("quick", "small", &all(), &failures, None).unwrap();
        assert_eq!(text(&pick, "model"), "gpt-6-luna");
        assert_eq!(
            text(&pick, "reason"),
            "gpt-6-luna, cheapest without a recent failure, ~$0.003, skipped claude-haiku-5-5 (failed quick 2d ago), quota unknown"
        );
        let other_task = [failure(HAIKU, "review", NOW - 2 * DAY_MS)];
        assert_eq!(
            text(
                &route_now("quick", "small", &all(), &other_task, None).unwrap(),
                "model"
            ),
            HAIKU
        );
    }

    #[test]
    fn the_cheapest_model_returns_after_its_failure_ages_out() {
        let at = NOW - 2 * DAY_MS;
        let failures = [failure(HAIKU, "quick", at)];
        let expiry = at + DEFAULT_WINDOW_DAYS as i64 * DAY_MS;
        let window = DEFAULT_WINDOW_DAYS;
        assert_eq!(
            text(
                &route_within(
                    window,
                    "quick",
                    "small",
                    &all(),
                    &failures,
                    (None, Effort::Default),
                    expiry
                )
                .unwrap(),
                "model"
            ),
            "gpt-6-luna"
        );
        assert_eq!(
            text(
                &route_within(
                    window,
                    "quick",
                    "small",
                    &all(),
                    &failures,
                    (None, Effort::Default),
                    expiry + 1
                )
                .unwrap(),
                "model"
            ),
            HAIKU
        );
    }

    #[test]
    fn an_orchestrator_failure_does_not_count_against_a_model() {
        let mut orchestrator = failure(HAIKU, "quick", NOW - 2 * DAY_MS);
        orchestrator["blame"] = json!("orchestrator");
        assert_eq!(
            text(
                &route_now("quick", "small", &all(), &[orchestrator], None).unwrap(),
                "model"
            ),
            HAIKU
        );
    }

    #[test]
    fn no_automatic_route_reuses_a_model_still_in_its_failure_window() {
        let failures = [
            failure("gemini-4-hydrogen", "review", NOW - DAY_MS),
            failure("gemini-4-hydrogen", "review", NOW - 10 * DAY_MS),
            failure("gemini-4-carbon", "review", NOW - 2 * DAY_MS),
            failure("gemini-helium", "review", NOW - 3 * DAY_MS),
            failure("gemini-4-neon", "review", NOW - 4 * DAY_MS),
        ];
        let gemini = pools(&[("gemini", json!([]))]);
        let message = error_text(route_now("review", "small", &gemini, &failures, None));
        assert!(message.contains("Every eligible model failed"), "{message}");
    }

    #[test]
    fn catalog_defaults_are_required_and_must_be_supported() {
        let mut data: Value = serde_json::from_str(CATALOG_JSON).unwrap();
        let entry = &mut data["routes"][0];
        entry.as_object_mut().unwrap().remove("defaultEffort");
        assert!(parse_catalog(&data.to_string()).is_err());
        data["routes"][0]["defaultEffort"] = "unknown".into();
        assert!(parse_catalog(&data.to_string()).is_err());
        let routes = &catalog().unwrap().routes;
        assert!(routes.iter().all(|r| r.efforts.contains(&r.default_effort)));
        for model in ["claude-opus-5-6", "claude-sonnet-5-6"] {
            assert_eq!(catalog_entry(model).unwrap().default_effort, "medium");
        }
    }

    #[test]
    fn price_uses_the_selected_models_effort() {
        let plans = all();
        for (id, level, cost) in [
            (HAIKU, "medium", "$0.002"),
            ("gpt-6-luna", "high", "$0.003"),
            ("gemini-helium", "high", "$0.042"),
        ] {
            let route = route_now("quick", "small", &plans, &[], Some(id)).unwrap();
            assert_eq!(route["effort"], level);
            assert_eq!(route["effort_source"], "default");
            assert!(text(&route, "reason").contains(cost), "{route}");
        }
    }

    #[test]
    fn either_exhausted_window_rules_out_the_pool() {
        for span in ["5h", "week"] {
            let mut plans = all();
            plans["claude"] = json!([window(3.0, "5h"), window(100.0, span)]);
            assert_eq!(
                text(
                    &route_now("quick", "small", &plans, &[], None).unwrap(),
                    "model"
                ),
                "gpt-6-luna"
            );
            let message = error_text(route_now("quick", "small", &plans, &[], Some(HAIKU)));
            assert!(message.contains("No available route"), "{message}");
        }
        let mut plans = all();
        plans["claude"] = json!([window(20.0, "5h"), window(82.0, "week")]);
        let pick = route_now("quick", "small", &plans, &[], None).unwrap();
        assert_eq!(text(&pick, "model"), HAIKU);
        assert!(text(&pick, "reason").contains("18% left"));
    }

    #[test]
    fn a_claude_pool_with_one_percent_left_is_skipped_for_long_or_large_work() {
        let plans = pools(&[
            ("claude", json!([window(20.0, "5h"), window(99.0, "week")])),
            ("codex", json!([window(20.0, "5h")])),
        ]);
        assert_eq!(
            route_now("long_horizon", "large", &plans, &[], None).unwrap()["harness"],
            "codex"
        );
        assert_eq!(
            route_now("implement", "large", &plans, &[], None).unwrap()["harness"],
            "codex"
        );
    }

    #[test]
    fn hard_and_long_tasks_require_double_the_headroom_at_the_same_size() {
        let plans = pools(&[
            ("claude", json!([window(85.0, "5h")])),
            ("codex", json!([window(70.0, "5h")])),
        ]);
        assert_eq!(
            route_now("implement", "medium", &plans, &[], None).unwrap()["harness"],
            "claude"
        );
        assert_eq!(
            route_now("implement_hard", "medium", &plans, &[], None).unwrap()["harness"],
            "codex"
        );
        assert_eq!(
            route_now("long_horizon", "medium", &plans, &[], None).unwrap()["harness"],
            "codex"
        );
    }

    #[test]
    fn a_claude_pool_with_one_percent_left_can_still_serve_a_small_quick_task() {
        let plans = pools(&[
            ("claude", json!([window(20.0, "5h"), window(99.0, "week")])),
            ("codex", json!([window(99.5, "5h")])),
        ]);
        let pick = route_now("quick", "small", &plans, &[], None).unwrap();
        assert_eq!(text(&pick, "model"), HAIKU);
        assert!(text(&pick, "reason").contains("1% left"));
    }

    #[test]
    fn low_headroom_rules_out_a_pool_even_when_no_other_pool_can_take_the_task() {
        let plans = pools(&[
            ("claude", json!([window(86.0, "5h")])),
            ("gemini", json!([window(10.0, "5h"), window(90.0, "week")])),
        ]);
        let medium = error_text(route_now("implement", "medium", &plans, &[], None));
        assert!(medium.contains("15%"), "{medium}");
        let claude = pools(&[("claude", json!([window(20.0, "5h"), window(99.0, "week")]))]);
        let large = error_text(route_now("long_horizon", "large", &claude, &[], None));
        assert!(large.contains("80%"), "{large}");
        let small = error_text(route_now("explore", "small", &claude, &[], None));
        assert!(small.contains("5%"), "{small}");
    }

    #[test]
    fn a_signed_in_pool_with_unknown_quota_has_headroom() {
        let plans = pools(&[
            ("claude", json!([window(20.0, "5h"), window(99.0, "week")])),
            ("codex", json!([])),
        ]);
        let pick = route_now("long_horizon", "large", &plans, &[], None).unwrap();
        assert_eq!(text(&pick, "harness"), "codex");
        assert!(text(&pick, "reason").contains("cheapest without a recent failure"));
        assert!(text(&pick, "reason").contains("quota unknown"));
    }

    #[test]
    fn a_signed_out_pool_is_absent_and_no_eligible_route_is_an_error() {
        let plans = pools(&[("codex", json!([])), ("gemini", json!([]))]);
        assert_eq!(
            route_now("quick", "small", &plans, &[], None).unwrap()["harness"],
            "codex"
        );
        let message = error_text(route_now("explore", "medium", &json!({}), &[], None));
        assert!(message.contains("No available route"), "{message}");
        let full = pools(&[("codex", json!([window(100.0, "5h")]))]);
        let message = error_text(route_now("research", "medium", &full, &[], None));
        assert!(message.contains("No available route"), "{message}");
    }

    #[test]
    fn the_new_claude_routes_are_selectable_by_exact_id() {
        assert!(driver_model("claude", "claude-opus-5-6"));
        assert!(driver_model("claude", "claude-sonnet-5-6"));
        let plans = pools(&[("claude", json!([window(20.0, "5h")]))]);
        for model in ["claude-opus-5-6", "claude-sonnet-5-6"] {
            let pick = route_now("implement", "medium", &plans, &[], Some(model)).unwrap();
            assert_eq!(
                (text(&pick, "harness"), text(&pick, "model")),
                ("claude", model)
            );
        }
    }

    #[test]
    fn an_override_wins_despite_price_recent_failure_and_low_headroom() {
        let plans = pools(&[("claude", json!([window(20.0, "5h"), window(99.0, "week")]))]);
        let opus = failure("claude-opus-5-5", "quick", NOW - 2 * DAY_MS);
        let pick = route_now(
            "quick",
            "small",
            &plans,
            std::slice::from_ref(&opus),
            Some("claude-opus-5-5"),
        )
        .unwrap();
        assert_eq!(text(&pick, "model"), "claude-opus-5-5");
        assert!(text(&pick, "reason").contains("User override"));

        let codex = pools(&[("codex", json!([window(99.0, "5h")]))]);
        let sol = route_now("implement_hard", "large", &codex, &[], Some("gpt-6.2-sol")).unwrap();
        assert_eq!(
            (
                text(&sol, "harness"),
                text(&sol, "model"),
                text(&sol, "effort")
            ),
            ("codex", "gpt-6.2-sol", "medium")
        );

        let gemini = pools(&[("gemini", json!([window(99.0, "5h")]))]);
        let neon = route_now("long_horizon", "large", &gemini, &[], Some("gemini-4-neon")).unwrap();
        assert_eq!(
            (
                text(&neon, "harness"),
                text(&neon, "model"),
                text(&neon, "effort")
            ),
            ("agy", "gemini-4-neon", "medium")
        );
        assert!(text(&neon, "reason").contains("User override"));
    }

    #[test]
    fn an_override_still_requires_availability_and_a_signed_in_pool() {
        let signed_in = pools(&[("gemini", json!([window(100.0, "5h")])), ("3p", json!([]))]);
        let sonnet = route_now(
            "implement",
            "medium",
            &signed_in,
            &[],
            Some("agy:claude-sonnet-5-5"),
        )
        .unwrap();
        assert_eq!(
            (text(&sonnet, "harness"), text(&sonnet, "model")),
            ("agy", "claude-sonnet-5-5")
        );
        let signed_out = pools(&[("gemini", json!([]))]);
        let message = error_text(route_now(
            "implement",
            "medium",
            &signed_out,
            &[],
            Some("agy:claude-sonnet-5-5"),
        ));
        assert!(message.contains("No available route"), "{message}");
        for model in ["unknown", "gemini-4-argon"] {
            let message = error_text(route_now("implement", "small", &all(), &[], Some(model)));
            assert!(message.contains("No available route"), "{message}");
        }
    }

    #[test]
    fn every_task_and_size_picks_a_listed_effort_and_the_right_price_tier() {
        let routes = &catalog().unwrap().routes;
        let ids: HashSet<&str> = routes.iter().map(|entry| entry.id.as_str()).collect();
        assert_eq!(ids.len(), 20);
        for task in TASKS {
            for size in SIZES {
                let pick = route_now(task, size, &all(), &[], None).unwrap();
                let entry = routes
                    .iter()
                    .find(|entry| {
                        entry.harness == text(&pick, "harness")
                            && entry.id.strip_prefix("agy:").unwrap_or(entry.id.as_str())
                                == text(&pick, "model")
                    })
                    .expect("picked model is in the catalog");
                assert!(
                    entry
                        .efforts
                        .iter()
                        .any(|effort| effort.as_str() == text(&pick, "effort"))
                );
            }
        }
        let sol = route_now("implement", "large", &all(), &[], Some("gpt-6.2-sol")).unwrap();
        assert!(text(&sol, "reason").contains("$1.230"));
    }

    #[test]
    fn every_route_uses_its_catalog_default_across_tasks_and_sizes() {
        let routes = &catalog().unwrap().routes;
        let only_3p = pools(&[("3p", json!([]))]);
        let hard = route_now(
            "implement_hard",
            "large",
            &only_3p,
            &[],
            Some("agy:claude-opus-5-5"),
        )
        .unwrap();
        assert_eq!(
            (
                text(&hard, "harness"),
                text(&hard, "model"),
                text(&hard, "effort")
            ),
            ("agy", "claude-opus-5-5", "medium")
        );
        let horizon = route_now("long_horizon", "large", &only_3p, &[], None).unwrap();
        assert_eq!(
            (text(&horizon, "model"), text(&horizon, "effort")),
            ("claude-sonnet-5-5", "medium")
        );
        assert!(
            routes
                .iter()
                .filter(|entry| entry.harness == "agy")
                .all(|entry| entry.efforts.iter().all(|effort| effort != "max"))
        );
        for entry in routes.iter().filter(|entry| entry.available) {
            for task in TASKS {
                for size in SIZES {
                    let pick = route_now(task, size, &all(), &[], Some(entry.id.as_str())).unwrap();
                    let effort = text(&pick, "effort");
                    assert_eq!(effort, entry.default_effort);
                    assert_eq!(pick["effort_source"], "default");
                    assert!(entry.efforts.iter().any(|listed| listed.as_str() == effort));
                    if entry.quota == "3p" {
                        assert!(["low", "medium", "high"].contains(&effort));
                    }
                }
            }
        }
    }

    #[test]
    fn a_quota_error_uses_the_harness_reset_and_releases_only_its_own_pool() {
        let model = "agy:claude-opus-5-5";
        let reset = NOW + 60_000;
        let mut plans = all();
        plans["3p"] = json!([resetting(75.0, "5h", reset + 60_000)]);
        let delay = "Individual quota reached. Retry in 60 seconds";
        assert_eq!(quota_reset(model, &plans, delay, NOW), Some(reset));
        let stamped = format!(
            "Quota reached. Resets at {}",
            DateTime::<Utc>::from_timestamp_millis(reset)
                .unwrap()
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        );
        assert_eq!(quota_reset(model, &plans, &stamped, NOW), Some(reset));

        let exhausted = [with_quota(failure(model, "quick", NOW), json!(reset))];
        assert!(
            error_text(route_now(
                "implement",
                "small",
                &plans,
                &exhausted,
                Some("agy:claude-sonnet-5-5")
            ))
            .contains("No available route")
        );
        assert_eq!(
            text(
                &route_within(
                    DEFAULT_WINDOW_DAYS,
                    "implement",
                    "small",
                    &plans,
                    &exhausted,
                    (Some("claude-opus-5-5"), Effort::Default),
                    NOW
                )
                .unwrap(),
                "harness"
            ),
            "claude"
        );
        assert_eq!(
            text(
                &route_within(
                    DEFAULT_WINDOW_DAYS,
                    "quick",
                    "small",
                    &plans,
                    &exhausted,
                    (Some(model), Effort::Default),
                    reset
                )
                .unwrap(),
                "harness"
            ),
            "agy"
        );
    }

    #[test]
    fn an_unreported_quota_stays_exhausted_until_a_reset_is_observed() {
        let unreported = [with_quota(failure(HAIKU, "quick", NOW), json!(null))];
        let claude = pools(&[("claude", json!([]))]);
        assert!(route_now("review", "small", &claude, &unreported, None).is_err());

        let reset = NOW + 60_000;
        let until_reset = pools(&[("claude", json!([resetting(100.0, "5h", reset)]))]);
        let pick = route_within(
            DEFAULT_WINDOW_DAYS,
            "quick",
            "small",
            &until_reset,
            &unreported,
            (None, Effort::Default),
            reset,
        )
        .unwrap();
        assert_eq!(text(&pick, "model"), HAIKU);

        let next = pools(&[(
            "claude",
            json!([resetting(5.0, "5h", reset + 5 * 3_600_000)]),
        )]);
        let pick = route_within(
            DEFAULT_WINDOW_DAYS,
            "quick",
            "small",
            &next,
            &unreported,
            (None, Effort::Default),
            reset + 1,
        )
        .unwrap();
        assert_eq!(text(&pick, "model"), HAIKU);
    }

    #[test]
    fn quota_reset_prefers_the_most_used_window_and_then_the_latest_reset() {
        let plans = pools(&[(
            "claude",
            json!([
                resetting(20.0, "5h", NOW + 1_000),
                resetting(90.0, "5h", NOW + 2_000),
                resetting(90.0, "week", NOW + 3_000),
            ]),
        )]);
        assert_eq!(
            quota_reset(HAIKU, &plans, "rate limited", NOW),
            Some(NOW + 3_000)
        );
        assert_eq!(
            quota_reset("unknown-model", &plans, "rate limited", NOW),
            None
        );
    }

    #[test]
    fn invalid_task_size_and_failure_records_are_errors() {
        let message = error_text(route("bogus", "small", &all(), &[], None, NOW));
        assert_eq!(
            message,
            "Choose a task type from explore, research, implement, implement_hard, review, long_horizon, quick."
        );
        let message = error_text(route_now("quick", "huge", &all(), &[], None));
        assert_eq!(message, "Choose a size from small, medium, large.");
        let message = error_text(route_now(
            "quick",
            "small",
            &all(),
            &[json!({"model": HAIKU})],
            None,
        ));
        assert!(message.contains("Expected a string task."), "{message}");
    }

    const PRIVATE: [&str; 3] = ["mail", "draft 7", "ana@example.org"];

    fn send() -> Value {
        json!({"server":"mail","operation":"send","resource":"draft 7","recipient":"ana@example.org"})
    }

    fn approval(harness: &str) -> Value {
        json!({"run":"r1","session":"s1","harness":harness,"action":send(),"allow":true,"until_ms":NOW + 1})
    }

    fn inventory(harness: &str) -> Value {
        json!({"harness":harness,"run":"r1","session":"s1","workspace":"ws-1","checked_ms":NOW,
            "servers":[{"name":"files","status":"connected","tools":["send"]},
                {"name":"mail","status":"connected","tools":["read","send"]}]})
    }

    fn hand_off(
        action: &Value,
        decisions: &[Value],
        inventories: &[Value],
        full: bool,
        model: Option<&str>,
    ) -> Result<Value> {
        let handoff = Handoff {
            run: "r1",
            session: "s1",
            workspace: "ws-1",
            action,
            decisions,
            inventories,
            full,
        };
        route_handoff(&handoff, "quick", "small", &all(), &[], model, NOW)
    }

    fn refused(result: Result<Value>, reason: &str) {
        let message = error_text(result);
        assert!(message.contains(reason), "{message}");
        assert!(
            !PRIVATE.iter().any(|text| message.contains(text)),
            "{message}"
        );
    }

    #[test]
    fn a_handoff_reaches_only_an_approved_client_whose_worker_has_the_tool() {
        let reports = ["codex", "claude", "agy"].map(inventory);
        let approvals = ["codex", "claude", "agy"].map(approval);
        let pick = hand_off(&send(), &approvals, &reports, true, None).unwrap();
        assert_eq!(text(&pick, "model"), HAIKU);
        assert!(!PRIVATE.iter().any(|text| pick.to_string().contains(text)));
        // A standard Claude Code worker has no server of yours, so approval alone cannot pick it.
        let pick = hand_off(&send(), &approvals, &reports, false, None).unwrap();
        assert_eq!(text(&pick, "harness"), "agy");
        for (client, full) in [("codex", true), ("codex", false), ("claude", false)] {
            let result = hand_off(&send(), &[approval(client)], &reports, full, None);
            refused(result, "No approved client");
        }
        // Another client that is signed in, connected and cheaper stays out without its own approval.
        let pick = hand_off(&send(), &[approval("agy")], &reports, true, None).unwrap();
        assert_eq!(text(&pick, "harness"), "agy");
        refused(hand_off(&send(), &[], &reports, true, None), "not approved");
    }

    #[test]
    fn a_handoff_needs_an_exact_approval_from_this_chat() {
        let reports = [inventory("claude")];
        let check =
            |action: &Value, decision: Value| hand_off(action, &[decision], &reports, true, None);
        assert!(check(&send(), approval("claude")).is_ok());
        for (field, value) in [
            ("run", json!("r2")),
            ("session", json!("s2")),
            ("session", json!(null)),
            ("until_ms", json!(NOW)),
        ] {
            let mut other = approval("claude");
            other[field] = value;
            refused(check(&send(), other), "not approved");
        }
        for (field, value) in [
            ("server", json!("Mail")),
            ("operation", json!("send_all")),
            ("resource", json!("draft 70")),
            ("recipient", json!("ana@example.org.test")),
            ("recipient", json!(null)),
        ] {
            let mut action = send();
            action[field] = value;
            refused(check(&action, approval("claude")), "not approved");
        }
        let mut quiet = send();
        quiet["recipient"] = json!(null);
        let mut decision = approval("claude");
        decision["action"] = quiet.clone();
        assert!(check(&quiet, decision).is_ok());
    }

    #[test]
    fn a_vague_action_or_record_is_never_routed() {
        let reports = [inventory("claude")];
        for (field, value) in [
            ("resource", json!("*")),
            ("resource", json!("draft*")),
            ("resource", json!("draft 7 ")),
            ("resource", json!("")),
            ("resource", json!(["draft 7"])),
            ("recipient", json!("ana@example.org\u{202e}")),
            ("recipient", json!("ana@example.org\nbo@example.org")),
            ("note", json!("draft 7")),
        ] {
            let mut action = send();
            action[field] = value;
            // Approving the same vague text does not make it exact.
            let mut decision = approval("claude");
            decision["action"] = action.clone();
            let decisions = [approval("claude"), decision];
            refused(
                hand_off(&action, &decisions, &reports, true, None),
                "Name one exact",
            );
            refused(
                hand_off(&send(), &decisions, &reports, true, None),
                "incomplete",
            );
        }
        for field in ["server", "operation", "resource", "recipient"] {
            let mut action = send();
            action.as_object_mut().unwrap().remove(field);
            refused(
                hand_off(&action, &[approval("claude")], &reports, true, None),
                "Name one exact",
            );
        }
        for field in ["action", "allow", "until_ms"] {
            let mut decision = approval("claude");
            decision.as_object_mut().unwrap().remove(field);
            refused(
                hand_off(&send(), &[decision], &reports, true, None),
                "incomplete",
            );
        }
    }

    #[test]
    fn a_denial_covers_every_client_name_and_age() {
        let reports = ["claude", "agy"].map(inventory);
        let mut denial = approval("codex");
        denial["allow"] = json!(false);
        for (field, value) in [
            ("harness", json!("claude")),
            ("run", json!("r0")),
            ("session", json!("s0")),
            ("until_ms", json!(0)),
        ] {
            let mut denial = denial.clone();
            denial[field] = value;
            // Another client knows the same server by another name.
            denial["action"]["server"] = json!("plugin:mail:mail");
            for decisions in [
                [denial.clone(), approval("claude"), approval("agy")],
                [approval("claude"), approval("agy"), denial],
            ] {
                refused(
                    hand_off(&send(), &decisions, &reports, true, None),
                    "declined",
                );
            }
        }
        // Declining one recipient leaves another, separately approved one alone.
        denial["action"]["recipient"] = json!("bo@example.org");
        let decisions = [denial, approval("claude")];
        assert!(hand_off(&send(), &decisions, &reports, true, None).is_ok());
    }

    #[test]
    fn a_handoff_needs_a_current_report_for_this_chat_and_folder() {
        let check =
            |reports: &[Value]| hand_off(&send(), &[approval("claude")], reports, true, None);
        let change = |path: &str, value: Value| {
            let mut report = inventory("claude");
            *report.pointer_mut(path).unwrap() = value;
            report
        };
        assert!(check(&[change("/checked_ms", json!(NOW - INVENTORY_MS))]).is_ok());
        for (path, value) in [
            ("/harness", json!("agy")),
            ("/run", json!("r2")),
            ("/session", json!("s2")),
            ("/workspace", json!("ws-2")),
            ("/checked_ms", json!(NOW - INVENTORY_MS - 1)),
            ("/checked_ms", json!(NOW + 1)),
            ("/checked_ms", json!(i64::MIN)),
            ("/checked_ms", json!(null)),
            ("/servers", json!(null)),
            ("/servers/1/name", json!("mail-2")),
            ("/servers/0/name", json!("mail")),
            ("/servers/1/status", json!("configured")),
            ("/servers/1/status", json!("auth")),
            ("/servers/1/tools", json!(["read", "send_all"])),
            ("/servers/1/tools", json!(null)),
        ] {
            refused(check(&[change(path, value)]), "No approved client");
        }
        refused(check(&[]), "No approved client");
        // A later answer replaces an earlier one, whichever way it went.
        let before = change("/checked_ms", json!(NOW - 1));
        let after = change("/servers/1/status", json!("failed"));
        refused(check(&[after, before]), "No approved client");
    }

    #[test]
    fn quota_and_a_named_model_cannot_move_a_handoff_to_another_client() {
        let reports = ["claude", "agy"].map(inventory);
        let approved = [approval("claude")];
        let opus = Some("claude-opus-5-5");
        let pick = hand_off(&send(), &approved, &reports, true, opus).unwrap();
        assert_eq!(text(&pick, "model"), "claude-opus-5-5");
        for model in ["gpt-6-luna", "gemini-4-neon", "agy:claude-opus-5-5"] {
            let result = hand_off(&send(), &approved, &reports, true, Some(model));
            refused(result, "client for that model");
        }
        let mut plans = all();
        plans["claude"] = json!([window(100.0, "5h")]);
        let action = send();
        let handoff = Handoff {
            run: "r1",
            session: "s1",
            workspace: "ws-1",
            action: &action,
            decisions: &approved,
            inventories: &reports,
            full: true,
        };
        let result = route_handoff(&handoff, "quick", "small", &plans, &[], None, NOW);
        refused(result, "No available route");
        // Dropping a client's pools only works while no pool has two clients.
        let mut owners = HashMap::new();
        for entry in &catalog().unwrap().routes {
            let owner = owners.entry(&entry.quota).or_insert(&entry.harness);
            assert_eq!(*owner, &entry.harness, "{}", entry.quota);
        }
    }

    #[test]
    fn the_failure_cutoff_uses_whole_millisecond_comparisons() {
        assert_eq!(cutoff_at(NOW, 14.0), NOW - 14 * DAY_MS);
        assert_eq!(cutoff_at(100, 0.5), 100 - 43_200_000);
        assert_eq!(failure_cutoff(NOW), cutoff_at(NOW, window_days().unwrap()));
    }
}
