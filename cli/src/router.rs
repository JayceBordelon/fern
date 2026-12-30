//! What is true about each model now. Nothing here chooses one: whoever queues a task names its model,
//! and this module refuses what cannot run. The catalog is compiled in and every clock reading arrives
//! as an argument, so all of it is pure computation with no I/O and no blocking.

use crate::{rubric::Outcome, store::attempts::Tally};
use anyhow::{Context, Result, anyhow, bail};
use chrono::DateTime;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, OnceLock};

const CATALOG_JSON: &str = include_str!("../models.json");
const HOUR_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * HOUR_MS;
const DEFAULT_WINDOW_DAYS: f64 = 14.0;

// The shorter plan window. A quota error without a reset time says nothing about later than that.
const UNREPORTED_MS: i64 = 5 * HOUR_MS;

// In ascending order. Each model supports all of them up to its highest.
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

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
        if !EFFORTS.starts_with(&entry.efforts.iter().map(String::as_str).collect::<Vec<_>>()) {
            bail!("List the efforts of {} from low up.", entry.id);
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

/// The windows of each pool, or why its client cannot be used.
type Pools = HashMap<String, Result<Vec<Window>, String>>;

fn parse_availability(available: &Value) -> Result<Pools> {
    let pools = available
        .as_object()
        .context("Availability must be an object of quota windows by pool.")?;
    pools
        .iter()
        .map(|(pool, windows)| {
            if let Some(why) = windows.as_str() {
                return Ok((pool.clone(), Err(why.to_owned())));
            }
            let windows = windows.as_array().with_context(|| {
                format!("Availability for {pool} must be a list of quota windows.")
            })?;
            let windows = windows
                .iter()
                .map(parse_window)
                .collect::<Result<Vec<_>>>()?;
            Ok((pool.clone(), Ok(windows)))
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
        5 * HOUR_MS
    };
    let start = end - span;
    (end > failed_at && end <= now) || (start > failed_at && start <= now)
}

pub(crate) struct Failure<'a> {
    model: &'a str,
    task: &'a str,
    at: i64,
    blame: &'a str,
    cause: Option<&'a str>,
    // None means no quotaUntil field, Some(None) means an unreported reset and Some(Some(ms)) a reported one.
    quota_until: Option<Option<i64>>,
}

pub(crate) fn parse_failure(value: &Value) -> Result<Failure<'_>> {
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
        cause: value.get("cause").and_then(Value::as_str),
        quota_until,
    })
}

pub(crate) fn window_days() -> Result<f64> {
    let days = match std::env::var("HELDOUT_FAILURE_WINDOW_DAYS") {
        Ok(text) => text.trim().parse::<f64>().unwrap_or(f64::NAN),
        Err(std::env::VarError::NotPresent) => DEFAULT_WINDOW_DAYS,
        Err(std::env::VarError::NotUnicode(_)) => f64::NAN,
    };
    if days.is_finite() && days > 0.0 {
        Ok(days)
    } else {
        bail!("HELDOUT_FAILURE_WINDOW_DAYS must be positive.")
    }
}

fn cutoff_at(now: i64, window_days: f64) -> i64 {
    // Flooring the span keeps every whole millisecond on the same side of the cutoff as the fractional value.
    now - (window_days * DAY_MS as f64).floor() as i64
}

/// Oldest failure time still counted. Panics when HELDOUT_FAILURE_WINDOW_DAYS is invalid, so callers that
/// can report an error ask `window_days` first.
pub fn failure_cutoff(now: i64) -> i64 {
    cutoff_at(
        now,
        window_days().expect("HELDOUT_FAILURE_WINDOW_DAYS must be positive."),
    )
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
            Some('h') => HOUR_MS,
            Some('m') => 60_000,
            _ => 1_000,
        };
        return Some(now.saturating_add(amount.saturating_mul(unit_ms)));
    }
    let pool = quota_pool(model)?;
    let windows = parse_availability(available).ok()?;
    windows
        .get(pool)?
        .as_ref()
        .ok()?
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

/// Local time, because the user and the Orchestrator talk about it.
pub(crate) fn clock(ms: i64) -> String {
    use chrono::TimeZone;
    let time = chrono::Local.timestamp_millis_opt(ms).single();
    time.map(|time| time.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

fn age(ms: i64) -> String {
    match ms / HOUR_MS {
        0 => format!("{}m ago", ms / 60_000),
        hours @ ..48 => format!("{hours}h ago"),
        hours => format!("{}d ago", hours / 24),
    }
}

/// How much of one quota pool is left.
enum Quota {
    /// Percent left and the reset of each window still running. Empty when the client reports none.
    Left(Vec<(String, f64, Option<i64>)>),
    /// Used up, until this time if it is known.
    UsedUp(Option<i64>),
    /// Its client cannot be used, for this reason.
    Closed(String),
}

impl Quota {
    /// `errors` are the quota errors of agents on this pool: when, and until when if that was said.
    fn read(windows: &[Window], errors: &[(i64, Option<i64>)], now: i64) -> Self {
        let errors = errors.iter().filter(|(at, until)| match until {
            Some(until) => *until > now,
            None => now - at < UNREPORTED_MS && !windows.iter().any(|w| reset_since(w, *at, now)),
        });
        let running: Vec<_> = windows
            .iter()
            .filter_map(|window| {
                let reset = match &window.resets_at {
                    Some(text) => Some(parse_ms(text).filter(|reset| *reset > now)?),
                    None => None,
                };
                Some((window.window.clone(), 100.0 - window.used, reset))
            })
            .collect();
        let used_up: Vec<_> = running
            .iter()
            .filter(|(_, left, _)| *left <= 0.0)
            .map(|(_, _, reset)| *reset)
            .chain(errors.map(|(_, until)| *until))
            .collect();
        match used_up[..] {
            [] => Self::Left(running),
            _ => Self::UsedUp(used_up.into_iter().flatten().max()),
        }
    }

    /// Why nothing that draws on this pool can start now.
    fn refuses(&self) -> Option<String> {
        match self {
            Self::Left(_) => None,
            Self::UsedUp(Some(until)) => Some(format!("quota used up until {}", clock(*until))),
            Self::UsedUp(None) => Some("quota used up, reset time unknown".to_owned()),
            Self::Closed(why) => Some(why.clone()),
        }
    }

    fn left(&self) -> String {
        let Self::Left(windows) = self else {
            return String::new();
        };
        let windows: Vec<_> = windows
            .iter()
            .map(|(window, left, reset)| {
                let reset = reset.map(|at| format!(" until {}", clock(at)));
                format!(
                    "{window} {}% left{}",
                    left.ceil(),
                    reset.unwrap_or_default()
                )
            })
            .collect();
        match windows[..] {
            [] => "quota unknown".to_owned(),
            _ => windows.join(", "),
        }
    }
}

/// What is known about every model now: sign-in and quota. It never says which one to take.
pub(crate) struct Facts(HashMap<String, Quota>);

impl Facts {
    /// `available` is what `Usage` reports, `failures` are the recorded ones.
    pub(crate) fn read(available: &Value, failures: &[Value], now: i64) -> Result<Self> {
        let mut errors: HashMap<&str, Vec<_>> = HashMap::new();
        for raw in failures {
            let failure = parse_failure(raw)?;
            // A provider limit affects every model in its pool.
            if let (Some(until), Some(pool)) = (failure.quota_until, quota_pool(failure.model))
                && failure.blame == "worker"
                && failure.at <= now
            {
                errors.entry(pool).or_default().push((failure.at, until));
            }
        }
        let quota = |(pool, windows): (String, Result<Vec<Window>, String>)| {
            let errors = errors.get(pool.as_str()).map_or(&[][..], Vec::as_slice);
            let quota = match windows {
                Ok(windows) => Quota::read(&windows, errors, now),
                Err(why) => Quota::Closed(why),
            };
            (pool, quota)
        };
        let pools = parse_availability(available)?;
        Ok(Self(pools.into_iter().map(quota).collect()))
    }

    /// Why nothing can start on this model now, whatever the effort.
    fn refuses(&self, entry: &Entry) -> Option<String> {
        if !entry.available {
            return Some("turned off in Heldout".to_owned());
        }
        match self.0.get(&entry.quota) {
            Some(quota) => quota.refuses(),
            None => Some("its client cannot be used".to_owned()),
        }
    }

    /// The route for a model that somebody named, or why it cannot take work now.
    pub(crate) fn check(&self, model: &str, effort: Option<&str>) -> Result<Value, String> {
        let Some(entry) = catalog_entry(model) else {
            return Err(format!("{model}: not in the catalog"));
        };
        if let Some(why) = self.refuses(entry) {
            return Err(format!("{model}: {why}"));
        }
        if let Some(level) = effort
            && !entry.efforts.iter().any(|supported| supported == level)
        {
            let supported = entry.efforts.join(", ");
            return Err(format!("{model}: supports effort {supported}, not {level}"));
        }
        Ok(json!({
            "harness": entry.harness,
            "model": entry.id.strip_prefix("agy:").unwrap_or(&entry.id),
            "effort": effort.unwrap_or(&entry.default_effort),
            "effort_source": if effort.is_some() { "explicit" } else { "default" },
        }))
    }

    /// The end of a refusal: what can take work now.
    pub(crate) fn alternatives(&self) -> Result<String> {
        let usable: Vec<_> = catalog()?
            .routes
            .iter()
            .filter(|entry| self.refuses(entry).is_none())
            .map(|entry| match entry.efforts.last() {
                Some(top) if top != EFFORTS[4] => format!("{} (up to {top})", entry.id),
                _ => entry.id.clone(),
            })
            .collect();
        Ok(match usable[..] {
            [] => format!("No model can take work now. {}", self.closed()?.join(" ")),
            _ => format!("Models that can take work now: {}.", usable.join(", ")),
        })
    }

    /// One line for each reason that keeps models from starting.
    fn closed(&self) -> Result<Vec<String>> {
        let mut reasons: Vec<(String, Vec<&str>)> = Vec::new();
        for entry in &catalog()?.routes {
            let Some(why) = self.refuses(entry) else {
                continue;
            };
            match reasons.iter_mut().find(|(known, _)| *known == why) {
                Some((_, models)) => models.push(&entry.id),
                None => reasons.push((why, vec![&entry.id])),
            }
        }
        let line = |(why, models): (String, Vec<&str>)| format!("{}: {why}.", models.join(", "));
        Ok(reasons.into_iter().map(line).collect())
    }

    /// What `routing_guide` returns: each model that can start now with its price, efforts, quota,
    /// recent failures and how its work was graded, one line for those that cannot, then what outside
    /// benchmarks say. An agent gets it without `graded` and hears only what to avoid. `tallies` say how
    /// each model did in this project.
    pub(crate) fn guide(
        &self,
        failures: &[Value],
        graded: Option<&[Outcome]>,
        tallies: &[Tally],
        now: i64,
    ) -> Result<String> {
        let advice: Value = serde_json::from_str(include_str!("../../prompts/routing-guide.json"))?;
        let days = window_days()?;
        let mut failed: BTreeMap<(&str, &str), (usize, i64, &str)> = BTreeMap::new();
        for raw in failures {
            let failure = parse_failure(raw)?;
            let recent = cutoff_at(now, days)..=now;
            if failure.blame != "worker"
                || failure.quota_until.is_some()
                || !recent.contains(&failure.at)
            {
                continue;
            }
            let cause = failure.cause.unwrap_or("unknown");
            let seen = failed.entry((failure.model, failure.task)).or_default();
            seen.0 += 1;
            if failure.at >= seen.1 {
                (seen.1, seen.2) = (failure.at, cause);
            }
        }
        // For each model and kind: accepted at once, all, when the last was sent back and why.
        let mut grades: BTreeMap<(&str, &str), (usize, usize, i64, String)> = BTreeMap::new();
        for outcome in graded.unwrap_or_default() {
            if !(cutoff_at(now, days)..=now).contains(&outcome.at) {
                continue;
            }
            let key = (outcome.model.as_str(), outcome.kind.as_str());
            let seen = grades.entry(key).or_default();
            seen.1 += 1;
            if outcome.failed.is_empty() {
                seen.0 += 1;
            } else if outcome.at >= seen.2 {
                let mut areas = outcome.failed.clone();
                areas.dedup();
                (seen.2, seen.3) = (outcome.at, areas.join(" and "));
            }
        }
        let record = match graded {
            Some(_) => format!(
                "failures of the last {days} days, how often its work was accepted at the first grading"
            ),
            None => "what to avoid it for right now".into(),
        };
        let mut out = format!(
            "Now {}. Each line: model, USD per million input/output tokens, default effort, highest effort, {record}. Efforts: {}.\n",
            clock(now),
            EFFORTS.join(", ")
        );
        let mut pool = "";
        for entry in &catalog()?.routes {
            if self.refuses(entry).is_some() {
                continue;
            }
            if entry.quota != pool {
                pool = &entry.quota;
                let client = crate::commands::driver_name(&entry.harness);
                let left = self.0.get(pool).map(Quota::left).unwrap_or_default();
                out.push_str(&format!("\n{client}, {left}\n"));
            }
            let price = &entry.usd_per_million;
            let long = entry.long.as_ref().map(|long| {
                let above = long.above / 1000.0;
                format!(" (over {above}k ${}/${})", long.input, long.output)
            });
            out.push_str(&format!(
                "{} ${}/${}{}, {}, {}",
                entry.id,
                price.input,
                price.output,
                long.unwrap_or_default(),
                entry.default_effort,
                entry.efforts.last().context("No supported efforts")?
            ));
            let of_model = failed.range((entry.id.as_str(), "")..);
            for ((_, task), (count, at, cause)) in
                of_model.take_while(|((model, _), _)| *model == entry.id)
            {
                if graded.is_none() {
                    out.push_str(&format!(", avoid for {task}"));
                    continue;
                }
                let times = if *count > 1 {
                    format!(" {count} times, last")
                } else {
                    String::new()
                };
                let (age, cause) = (age(now - at), cause.replace('_', " "));
                out.push_str(&format!(", failed {task}{times} {age} ({cause})"));
            }
            let of_model = grades.range((entry.id.as_str(), "")..);
            for ((_, task), (good, all, at, areas)) in
                of_model.take_while(|((model, _), _)| *model == entry.id)
            {
                out.push_str(&format!(", {task} accepted at once {good} of {all}"));
                if good < all {
                    out.push_str(&format!(", last sent back {} ({areas})", age(now - at)));
                }
            }
            out.push('\n');
        }
        let closed = self.closed()?;
        if !closed.is_empty() {
            out.push_str(&format!("\nCannot start now\n{}\n", closed.join("\n")));
        }
        let usable = |id: &str| catalog_entry(id).is_some_and(|e| self.refuses(e).is_none());
        let mut here = tallies.iter().filter(|t| usable(&t.model)).peekable();
        if here.peek().is_some() {
            out.push_str("\nIn this project\n");
        }
        for t in here {
            let (plural, cost) = (
                if t.follow_ups == 1 { "" } else { "s" },
                t.median_usd.map(|usd| format!(", median ${usd:.2}")),
            );
            out.push_str(&format!(
                "{} {}: {} of {} accepted at once, {} follow-up{plural}{}\n",
                t.model,
                t.kind,
                t.at_once,
                t.graded,
                t.follow_ups,
                cost.unwrap_or_default()
            ));
        }
        static LINK: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").expect("link pattern"));
        let text = |value: &Value| {
            LINK.replace_all(value.as_str().unwrap_or(""), "$1")
                .into_owned()
        };
        out.push_str(&format!(
            "\nBenchmarks, as of {}. {}\n",
            text(&advice["asOf"]),
            text(&advice["guidance"])
        ));
        for row in advice["rows"].as_array().into_iter().flatten() {
            let pick = |key: &str| row[key].as_str().filter(|id| usable(id));
            let best: Vec<_> = ["first", "alternative"]
                .into_iter()
                .filter_map(pick)
                .collect();
            let mut line = text(&row["domain"]);
            match (&best[..], pick("everyday")) {
                ([], None) => continue,
                ([], Some(everyday)) => line.push_str(&format!(": routine {everyday}.")),
                (_, None) => line.push_str(&format!(": {}.", best.join(", "))),
                (_, Some(everyday)) => {
                    line.push_str(&format!(": {}, routine {everyday}.", best.join(", ")));
                }
            }
            let note = text(&row["note"]);
            out.push_str(format!("{line} {note}").trim_end());
            out.push('\n');
        }
        for (model, note) in advice["otherUses"].as_object().into_iter().flatten() {
            if usable(model) {
                out.push_str(&format!("{model}: {}\n", text(note)));
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{SecondsFormat, Utc};

    const NOW: i64 = 30 * DAY_MS;
    const HAIKU: &str = "claude-haiku-5-5";
    const HOSTED: &str = "agy:claude-opus-5-5";

    fn stamp(ms: i64) -> String {
        DateTime::<Utc>::from_timestamp_millis(ms)
            .expect("timestamp in range")
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    }

    fn window(used: f64, span: &str) -> Value {
        json!({"plan": "ChatGPT", "window": span, "used": used, "resets_at": null})
    }

    fn resetting(used: f64, span: &str, resets_at: i64) -> Value {
        let mut window = window(used, span);
        window["resets_at"] = stamp(resets_at).into();
        window
    }

    fn all() -> Value {
        json!({"claude": [], "codex": [], "gemini": [], "3p": []})
    }

    fn failure(model: &str, task: &str, at: i64) -> Value {
        json!({"model": model, "task": task, "at": at, "blame": "worker", "cause": "wrong"})
    }

    fn quota_error(at: i64, until: Option<i64>) -> Value {
        let mut value = failure(HAIKU, "quick", at);
        value["quotaUntil"] = json!(until);
        value
    }

    fn facts(available: &Value, failures: &[Value]) -> Facts {
        Facts::read(available, failures, NOW).unwrap()
    }

    #[test]
    fn a_model_starts_unless_its_client_or_quota_says_no() {
        let soon = NOW + HOUR_MS;
        let later = NOW + DAY_MS;
        let until = |at| Some(format!("quota used up until {}", clock(at)));
        let unknown = || Some("quota used up, reset time unknown".to_owned());
        let signed_out = "Claude Code is not signed in";
        let mut own_fault = quota_error(NOW, Some(soon));
        own_fault["blame"] = "orchestrator".into();
        let elsewhere = {
            let mut error = quota_error(NOW, Some(soon));
            error["model"] = "gpt-6-luna".into();
            error
        };
        let mut failed = Vec::new();
        for (name, windows, errors, refusal) in [
            ("quota unknown", json!([]), vec![], None),
            ("a sliver left", json!([window(99.9, "5h")]), vec![], None),
            (
                "exactly used up",
                json!([window(100.0, "5h")]),
                vec![],
                unknown(),
            ),
            (
                "used up until a reset",
                json!([resetting(100.0, "5h", soon)]),
                vec![],
                until(soon),
            ),
            (
                "the reset has passed",
                json!([resetting(100.0, "5h", NOW)]),
                vec![],
                None,
            ),
            (
                "one of two windows used up",
                json!([resetting(3.0, "5h", soon), resetting(100.0, "week", later)]),
                vec![],
                until(later),
            ),
            (
                "both used up",
                json!([
                    resetting(100.0, "5h", soon),
                    resetting(100.0, "week", later)
                ]),
                vec![],
                until(later),
            ),
            (
                "signed out",
                json!(signed_out),
                vec![],
                Some(signed_out.into()),
            ),
            (
                "an error that named its reset",
                json!([]),
                vec![quota_error(NOW, Some(soon))],
                until(soon),
            ),
            (
                "that reset has passed",
                json!([]),
                vec![quota_error(NOW - 1, Some(NOW))],
                None,
            ),
            (
                "an error without a reset",
                json!([]),
                vec![quota_error(NOW - UNREPORTED_MS + 1, None)],
                unknown(),
            ),
            (
                "an old error without a reset",
                json!([]),
                vec![quota_error(NOW - UNREPORTED_MS, None)],
                None,
            ),
            (
                "a new window since that error",
                json!([resetting(5.0, "5h", NOW + 5 * HOUR_MS)]),
                vec![quota_error(NOW - 1, None)],
                None,
            ),
            (
                "the same window as that error",
                json!([resetting(5.0, "5h", soon)]),
                vec![quota_error(NOW - 1, None)],
                unknown(),
            ),
            ("blamed on the brief", json!([]), vec![own_fault], None),
            (
                "an error of another client",
                json!([]),
                vec![elsewhere],
                None,
            ),
        ] {
            let mut plans = all();
            plans["claude"] = windows;
            let result = facts(&plans, &errors).check(HAIKU, None);
            let expected = refusal.map(|why| format!("{HAIKU}: {why}"));
            if result.as_ref().err() != expected.as_ref() {
                failed.push(format!("{name}: {result:?}"));
            }
        }
        assert!(failed.is_empty(), "{failed:#?}");
    }

    #[test]
    fn only_a_model_in_the_catalog_with_a_supported_effort_gets_a_route() {
        let route = |harness: &str, model: &str, effort: &str, source: &str| {
            Ok(
                json!({"harness": harness, "model": model, "effort": effort, "effort_source": source}),
            )
        };
        let refused = |why: &str| Err(why.to_owned());
        let mut failed = Vec::new();
        for (model, effort, expected) in [
            (HAIKU, None, route("claude", HAIKU, "medium", "default")),
            (
                "gpt-6-luna",
                None,
                route("codex", "gpt-6-luna", "high", "default"),
            ),
            (
                "gpt-6-luna",
                Some("max"),
                route("codex", "gpt-6-luna", "max", "explicit"),
            ),
            // The hosted copy of a Claude model runs on Antigravity under its plain name.
            (
                HOSTED,
                Some("high"),
                route("agy", "claude-opus-5-5", "high", "explicit"),
            ),
            (
                HOSTED,
                Some("max"),
                refused("agy:claude-opus-5-5: supports effort low, medium, high, not max"),
            ),
            ("gpt-7", None, refused("gpt-7: not in the catalog")),
            (
                "Claude-Haiku-5-5",
                None,
                refused("Claude-Haiku-5-5: not in the catalog"),
            ),
            ("", None, refused(": not in the catalog")),
            (
                "gemini-4-argon",
                None,
                refused("gemini-4-argon: turned off in Heldout"),
            ),
        ] {
            let result = facts(&all(), &[]).check(model, effort);
            if result != expected {
                failed.push(format!("{model} {effort:?}: {result:?}"));
            }
        }
        assert!(failed.is_empty(), "{failed:#?}");
        // Nothing reported about a client is not the same as an unknown quota.
        let none = facts(&json!({}), &[]);
        assert!(none.check(HAIKU, None).is_err());
    }

    #[test]
    fn a_refusal_lists_what_can_take_work_or_why_nothing_can() {
        let plans = json!({"claude": "Claude Code is not installed", "codex": [window(100.0, "5h")],
            "gemini": "Antigravity is not signed in", "3p": []});
        assert_eq!(
            facts(&plans, &[]).alternatives().unwrap(),
            "Models that can take work now: agy:claude-opus-5-5 (up to high), agy:claude-sonnet-5-5 (up to high)."
        );
        let everything = facts(&all(), &[]).alternatives().unwrap();
        assert!(
            everything.contains(HAIKU) && !everything.contains("argon"),
            "{everything}"
        );
        let mut plans = plans;
        plans["3p"] = "Antigravity is not signed in".into();
        let nothing = facts(&plans, &[]).alternatives().unwrap();
        assert!(
            nothing.starts_with("No model can take work now."),
            "{nothing}"
        );
        for why in [
            "is not installed",
            "quota used up",
            "Antigravity is not signed in",
            "turned off",
        ] {
            assert!(nothing.contains(why), "{nothing}");
        }
    }

    #[test]
    fn the_guide_states_facts_for_each_usable_model_and_one_line_for_the_rest() {
        let mut plans = all();
        plans["claude"] = json!([
            resetting(20.0, "5h", NOW + HOUR_MS),
            resetting(99.7, "week", NOW + DAY_MS)
        ]);
        plans["gemini"] = "Antigravity is not signed in".into();
        let mut brief = failure("gpt-6-luna", "review", NOW);
        brief["blame"] = "orchestrator".into();
        let mut no_cause = failure("claude-sonnet-5-6", "review", NOW - 3 * DAY_MS);
        no_cause.as_object_mut().unwrap().remove("cause");
        let failures = [
            failure(HAIKU, "quick", NOW - 50 * HOUR_MS),
            failure(HAIKU, "quick", NOW - 90_000),
            failure(HAIKU, "review", NOW - 47 * HOUR_MS),
            failure("gpt-6-luna", "quick", NOW - 15 * DAY_MS),
            no_cause,
            brief,
        ];
        let guide = facts(&plans, &failures)
            .guide(&failures, Some(&[]), &[], NOW)
            .unwrap();
        let line = |start: &str| {
            let mut lines = guide.lines().filter(|line| line.starts_with(start));
            let line = lines.next().unwrap_or_else(|| panic!("{start}: {guide}"));
            assert!(lines.next().is_none(), "{start} twice: {guide}");
            line
        };
        let left = format!(
            "Claude Code, 5h 80% left until {}, week 1% left until {}",
            clock(NOW + HOUR_MS),
            clock(NOW + DAY_MS)
        );
        for expected in [
            left.as_str(),
            "Codex, quota unknown",
            "claude-haiku-5-5 $0.1/$0.5 (over 100k $0.5/$2.5), medium, max, failed quick 2 times, last 1m ago (wrong), failed review 47h ago (wrong)",
            "claude-sonnet-5-6 $2/$10, medium, max, failed review 3d ago (unknown)",
            "gpt-6-luna $0.1/$0.5 (over 272k $0.2/$0.75), high, max",
            "gemini-4-argon: turned off in Heldout.",
        ] {
            assert_eq!(line(expected), expected);
        }
        assert!(line("gemini-4-neon, ").ends_with(": Antigravity is not signed in."));
        let priced = |id: &str| guide.contains(&format!("\n{id} $"));
        assert!(
            priced("gpt-6.3-astra") && !priced("gemini-4-neon"),
            "{guide}"
        );
        // The advice names only models that can start now, and drops its sources.
        let advice = guide.split("Benchmarks, as of").nth(1).unwrap();
        for gone in ["gemini-4-neon.", "routine gemini", "http", "]("] {
            assert!(!advice.contains(gone), "{gone}: {advice}");
        }
        assert!(
            advice.contains("PR review: gpt-6.3-astra, routine claude-fable-5-2."),
            "{advice}"
        );
    }

    #[test]
    fn the_guide_counts_what_was_accepted_at_once_for_each_kind() {
        let outcome = |kind: &str, at: i64, failed: &[&str]| Outcome {
            model: HAIKU.into(),
            kind: kind.into(),
            at,
            failed: failed.iter().map(|&area| area.into()).collect(),
        };
        let graded = [
            outcome("implement", NOW - HOUR_MS, &[]),
            outcome("implement", NOW - 2 * HOUR_MS, &["tests", "tests", "docs"]),
            outcome("implement", NOW - 5 * HOUR_MS, &["privacy"]),
            outcome("review", NOW - HOUR_MS, &[]),
            // Too old to say anything about the model now.
            outcome("review", NOW - 15 * DAY_MS, &["tests"]),
        ];
        let guide = facts(&all(), &[])
            .guide(&[], Some(&graded), &[], NOW)
            .unwrap();
        let line = guide.lines().find(|line| line.starts_with(HAIKU)).unwrap();
        let expected = ", implement accepted at once 1 of 3, last sent back 2h ago (tests and docs), review accepted at once 1 of 1";
        assert!(line.ends_with(expected), "{line}");
        assert_eq!(guide.matches("accepted at once").count(), 2, "{guide}");
    }

    #[test]
    fn every_model_is_in_the_guide_once_and_can_be_chosen_by_that_name() {
        let facts = facts(&all(), &[]);
        let guide = facts.guide(&[], Some(&[]), &[], NOW).unwrap();
        for entry in catalog()
            .unwrap()
            .routes
            .iter()
            .filter(|entry| entry.available)
        {
            let start = format!("{} $", entry.id);
            let lines = guide.lines().filter(|line| line.starts_with(&start));
            assert_eq!(lines.count(), 1, "{}", entry.id);
            for effort in &entry.efforts {
                let route = facts.check(&entry.id, Some(effort)).unwrap();
                assert_eq!(route["harness"], entry.harness, "{}", entry.id);
            }
        }
    }

    #[test]
    fn the_catalog_needs_a_supported_default_and_efforts_from_low_up() {
        let original: Value = serde_json::from_str(CATALOG_JSON).unwrap();
        for (field, value) in [
            ("defaultEffort", json!(null)),
            ("defaultEffort", json!("unknown")),
            ("efforts", json!(["medium", "low"])),
            ("efforts", json!(["low", "medium", "max"])),
        ] {
            let mut data = original.clone();
            data["routes"][0][field] = value.clone();
            assert!(parse_catalog(&data.to_string()).is_err(), "{field} {value}");
        }
        check_catalog().unwrap();
        assert!(driver_model("claude", "claude-opus-5-6"));
        assert!(!driver_model("codex", "claude-opus-5-6"));
        assert!(!driver_model("agy", "gemini-4-argon"));
    }

    #[test]
    fn a_quota_error_says_when_it_ends_or_the_most_used_window_does() {
        let mut plans = all();
        plans["3p"] = json!([
            resetting(20.0, "5h", NOW + 1_000),
            resetting(90.0, "5h", NOW + 2_000),
            resetting(90.0, "week", NOW + 3_000),
        ]);
        let stamped = format!("Quota reached. Resets at {}", stamp(NOW + 60_000));
        for (model, message, expected) in [
            (
                HOSTED,
                "Quota reached. Retry in 60 seconds",
                Some(NOW + 60_000),
            ),
            (HOSTED, stamped.as_str(), Some(NOW + 60_000)),
            (HOSTED, "rate limited", Some(NOW + 3_000)),
            (HAIKU, "rate limited", None),
            ("unknown-model", "rate limited", None),
        ] {
            let reset = quota_reset(model, &plans, message, NOW);
            assert_eq!(reset, expected, "{model}: {message}");
        }
    }

    #[test]
    fn a_broken_failure_record_is_an_error() {
        let error = Facts::read(&all(), &[json!({"model": HAIKU})], NOW).err();
        assert_eq!(error.unwrap().to_string(), "Expected a string task.");
    }

    // Dropping a client's pools for a handoff only works while no pool has two clients.
    #[test]
    fn no_two_clients_share_a_quota() {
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
