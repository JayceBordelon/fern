//! The catalog is compiled in and every clock reading arrives as an
//! argument, so routing is pure computation with no I/O and no blocking.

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

// Task names in the order the error message lists them, with the effort for small, medium and large.
const TASKS: [(&str, [&str; 3]); 7] = [
    ("explore", ["low", "medium", "high"]),
    ("research", ["medium", "high", "xhigh"]),
    ("implement", ["medium", "high", "xhigh"]),
    ("implement_hard", ["high", "xhigh", "max"]),
    ("review", ["medium", "high", "xhigh"]),
    ("long_horizon", ["high", "xhigh", "max"]),
    ("quick", ["low", "low", "medium"]),
];
const SIZES: [&str; 3] = ["small", "medium", "large"];
const HEADROOM: [f64; 3] = [5.0, 15.0, 40.0];
// Representative input tokens per size, used only to compare prices.
const INPUT_TOKENS: [f64; 3] = [8_000.0, 64_000.0, 300_000.0];
// Output budgets from lowest to highest effort. The best effort is the last level that fits the budget.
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

fn catalog() -> Result<&'static Catalog> {
    static CATALOG: OnceLock<Result<Catalog, String>> = OnceLock::new();
    CATALOG
        .get_or_init(|| serde_json::from_str(CATALOG_JSON).map_err(|err| err.to_string()))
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

fn task_names() -> String {
    TASKS
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>()
        .join(", ")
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

pub fn route(
    task: &str,
    size: &str,
    available: &Value,
    failures: &[Value],
    model: Option<&str>,
    now: i64,
) -> Result<Value> {
    route_within(window_days()?, task, size, available, failures, model, now)
}

fn route_within(
    window_days: f64,
    task: &str,
    size: &str,
    available: &Value,
    failures: &[Value],
    model: Option<&str>,
    now: i64,
) -> Result<Value> {
    let (_, efforts) = TASKS
        .iter()
        .find(|(name, _)| *name == task)
        .ok_or_else(|| anyhow!("Choose a task type from {}.", task_names()))?;
    let size_index = SIZES
        .iter()
        .position(|name| *name == size)
        .ok_or_else(|| anyhow!("Choose a size from {}.", SIZES.join(", ")))?;
    let target = output_budget(efforts[size_index])?;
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
        effort: &'static str,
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
        let Some(&(level, budget)) = LEVELS.iter().rev().find(|(name, budget)| {
            *budget <= target && entry.efforts.iter().any(|effort| effort.as_str() == *name)
        }) else {
            continue;
        };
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
            model,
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
        assert_eq!(text(&quick, "effort"), "low");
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
            "gpt-6-luna, cheapest without a recent failure, ~$0.001, skipped claude-haiku-5-5 (failed quick 2d ago), quota unknown"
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
                &route_within(window, "quick", "small", &all(), &failures, None, expiry).unwrap(),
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
                    None,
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
    fn effort_grows_with_size_within_the_model_limits() {
        let codex = pools(&[("codex", json!([]))]);
        let small = route_now("implement_hard", "small", &codex, &[], None).unwrap();
        assert_eq!(
            (text(&small, "model"), text(&small, "effort")),
            ("gpt-6-luna", "high")
        );
        let claude = pools(&[("claude", json!([]))]);
        let medium = route_now("implement_hard", "medium", &claude, &[], None).unwrap();
        assert_eq!(
            (text(&medium, "model"), text(&medium, "effort")),
            (HAIKU, "xhigh")
        );
        let large = route_now("implement_hard", "large", &codex, &[], None).unwrap();
        assert_eq!(
            (text(&large, "model"), text(&large, "effort")),
            ("gpt-6-luna", "max")
        );
        let gemini = pools(&[("gemini", json!([]))]);
        let horizon = route_now("long_horizon", "large", &gemini, &[], None).unwrap();
        assert_eq!(
            (text(&horizon, "model"), text(&horizon, "effort")),
            ("gemini-4-hydrogen", "xhigh")
        );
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
            ("codex", "gpt-6.2-sol", "max")
        );

        let gemini = pools(&[("gemini", json!([window(99.0, "5h")]))]);
        let neon = route_now("long_horizon", "large", &gemini, &[], Some("gemini-4-neon")).unwrap();
        assert_eq!(
            (
                text(&neon, "harness"),
                text(&neon, "model"),
                text(&neon, "effort")
            ),
            ("agy", "gemini-4-neon", "xhigh")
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
        assert_eq!(ids.len(), 18);
        for (task, _) in TASKS {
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
        assert!(text(&sol, "reason").contains("$1.320"));
    }

    #[test]
    fn agy_routes_clamp_to_the_efforts_agy_accepts() {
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
            ("agy", "claude-opus-5-5", "high")
        );
        let horizon = route_now("long_horizon", "large", &only_3p, &[], None).unwrap();
        assert_eq!(
            (text(&horizon, "model"), text(&horizon, "effort")),
            ("claude-sonnet-5-5", "high")
        );
        assert!(
            routes
                .iter()
                .filter(|entry| entry.harness == "agy")
                .all(|entry| entry.efforts.iter().all(|effort| effort != "max"))
        );
        for entry in routes.iter().filter(|entry| entry.available) {
            for (task, _) in TASKS {
                for size in SIZES {
                    let pick = route_now(task, size, &all(), &[], Some(entry.id.as_str())).unwrap();
                    let effort = text(&pick, "effort");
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
                    Some("claude-opus-5-5"),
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
                    Some(model),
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
            None,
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
            None,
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

    #[test]
    fn the_failure_cutoff_uses_whole_millisecond_comparisons() {
        assert_eq!(cutoff_at(NOW, 14.0), NOW - 14 * DAY_MS);
        assert_eq!(cutoff_at(100, 0.5), 100 - 43_200_000);
        assert_eq!(failure_cutoff(NOW), cutoff_at(NOW, window_days().unwrap()));
    }
}
