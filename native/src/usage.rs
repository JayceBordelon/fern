use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::PathBuf;
use std::process::{Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::time::{Duration, timeout};
use tokio_util::sync::CancellationToken;

const CHECK_MS: i64 = 5 * 60_000;
const TIMEOUT: Duration = Duration::from_secs(20);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const WINDOWS: [&str; 2] = ["5h", "week"];

#[derive(Clone, Default)]
pub struct Usage {
    inner: Arc<Inner>,
}

struct Inner {
    state: Arc<Mutex<State>>,
    pending: Mutex<Option<Pending>>,
    generation: AtomicU64,
    cancelled: CancellationToken,
}

struct Pending {
    generation: u64,
    result: watch::Receiver<Option<RefreshOutcome>>,
}

#[derive(Clone)]
struct RefreshOutcome {
    error: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
struct QuotaRow {
    plan: String,
    window: String,
    used: u8,
    resets_at: Option<String>,
}

#[derive(Clone, Default)]
struct Pools {
    claude: Vec<QuotaRow>,
    codex: Vec<QuotaRow>,
    gemini: Vec<QuotaRow>,
    third_party: Vec<QuotaRow>,
}

struct State {
    pools: Pools,
    claude_plan: String,
    claude_expiry_ms: Option<i64>,
    codex_valid: bool,
    agy_valid: bool,
    codex_checked_ms: Option<i64>,
    agy_checked_ms: Option<i64>,
    stopped: bool,
}

#[derive(Clone)]
struct Logins {
    claude: bool,
    codex: bool,
    agy: bool,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                pools: Pools::default(),
                claude_plan: "Claude".to_owned(),
                claude_expiry_ms: None,
                codex_valid: false,
                agy_valid: false,
                codex_checked_ms: None,
                agy_checked_ms: None,
                stopped: false,
            })),
            pending: Mutex::new(None),
            generation: AtomicU64::new(0),
            cancelled: CancellationToken::new(),
        }
    }
}

impl Usage {
    pub async fn available(&self) -> Result<Value> {
        if lock(&self.inner.state).stopped {
            return Ok(json!({}));
        }

        let logins = check_logins(&self.inner.state, &self.inner.cancelled).await;
        if self.inner.cancelled.is_cancelled() {
            return Ok(json!({}));
        }

        self.refresh_shared(false, Some(logins.clone())).await?;

        let mut state = lock(&self.inner.state);
        expire_claude(&mut state, crate::now_ms());
        if state.stopped {
            return Ok(json!({}));
        }
        let mut available = serde_json::Map::new();
        if logins.claude {
            available.insert("claude".to_owned(), rows_value(&state.pools.claude));
        }
        if logins.codex && state.codex_valid {
            available.insert("codex".to_owned(), rows_value(&state.pools.codex));
        }
        if logins.agy && state.agy_valid {
            available.insert("gemini".to_owned(), rows_value(&state.pools.gemini));
            available.insert("3p".to_owned(), rows_value(&state.pools.third_party));
        }
        Ok(Value::Object(available))
    }

    pub async fn refresh(&self) -> Result<()> {
        self.refresh_shared(true, None).await
    }

    pub async fn current(&self) -> Value {
        let mut state = lock(&self.inner.state);
        expire_claude(&mut state, crate::now_ms());
        if state.stopped {
            return json!({"version": 1, "rows": []});
        }
        let rows = state
            .pools
            .claude
            .iter()
            .chain(&state.pools.codex)
            .chain(&state.pools.gemini)
            .chain(&state.pools.third_party)
            .map(QuotaRow::value)
            .collect::<Vec<_>>();
        json!({"version": 1, "rows": rows})
    }

    pub async fn note_claude(&self, value: &Value) -> bool {
        let Some(rows) = read_quota_rows(value) else {
            return false;
        };
        if rows.len() > 2 {
            return false;
        }
        let windows = rows
            .iter()
            .map(|row| row.window.as_str())
            .collect::<HashSet<_>>();
        if windows.len() != rows.len() {
            return false;
        }

        let mut state = lock(&self.inner.state);
        if state.stopped {
            return false;
        }
        let plan = state.claude_plan.clone();
        state.pools.claude = rows
            .into_iter()
            .map(|mut row| {
                row.plan = plan.clone();
                row
            })
            .collect();
        state.claude_expiry_ms = Some(crate::now_ms() + CHECK_MS);
        true
    }

    pub async fn stop(&self) {
        self.inner.cancelled.cancel();
        {
            let mut state = lock(&self.inner.state);
            state.stopped = true;
            state.pools = Pools::default();
            state.claude_expiry_ms = None;
            state.codex_valid = false;
            state.codex_checked_ms = None;
            state.agy_valid = false;
            state.agy_checked_ms = None;
        }

        let pending = lock(&self.inner.pending)
            .as_ref()
            .map(|pending| (pending.generation, pending.result.clone()));
        if let Some((generation, mut result)) = pending {
            let _ = wait_for_refresh(&mut result).await;
            let mut pending = lock(&self.inner.pending);
            if pending
                .as_ref()
                .is_some_and(|current| current.generation == generation)
            {
                *pending = None;
            }
        }

        let mut state = lock(&self.inner.state);
        state.pools = Pools::default();
        state.claude_expiry_ms = None;
    }

    async fn refresh_shared(&self, force: bool, logins: Option<Logins>) -> Result<()> {
        let (generation, mut result, start) = {
            let mut pending = lock(&self.inner.pending);
            if let Some(current) = pending.as_ref() {
                if current.result.borrow().is_none() {
                    (current.generation, current.result.clone(), None)
                } else {
                    *pending = None;
                    if !force && !needs_refresh(&self.inner.state, logins.as_ref()) {
                        return Ok(());
                    }
                    let generation = self.inner.generation.fetch_add(1, Ordering::Relaxed) + 1;
                    let (sender, receiver) = watch::channel(None);
                    *pending = Some(Pending {
                        generation,
                        result: receiver.clone(),
                    });
                    (generation, receiver, Some(sender))
                }
            } else {
                if !force && !needs_refresh(&self.inner.state, logins.as_ref()) {
                    return Ok(());
                }
                let generation = self.inner.generation.fetch_add(1, Ordering::Relaxed) + 1;
                let (sender, receiver) = watch::channel(None);
                *pending = Some(Pending {
                    generation,
                    result: receiver.clone(),
                });
                (generation, receiver, Some(sender))
            }
        };

        if let Some(sender) = start {
            let state = self.inner.state.clone();
            let cancelled = self.inner.cancelled.clone();
            tokio::spawn(async move {
                let error = perform_refresh(state, cancelled, force, logins)
                    .await
                    .err()
                    .map(|error| format!("{error:#}"));
                sender.send_replace(Some(RefreshOutcome { error }));
            });
        }

        let outcome = wait_for_refresh(&mut result).await?;
        let mut pending = lock(&self.inner.pending);
        if pending
            .as_ref()
            .is_some_and(|current| current.generation == generation)
        {
            *pending = None;
        }
        match outcome.error {
            Some(error) => Err(anyhow!(error)),
            None => Ok(()),
        }
    }
}

async fn wait_for_refresh(
    receiver: &mut watch::Receiver<Option<RefreshOutcome>>,
) -> Result<RefreshOutcome> {
    loop {
        if let Some(outcome) = receiver.borrow().clone() {
            return Ok(outcome);
        }
        receiver
            .changed()
            .await
            .context("usage refresh task ended before reporting a result")?;
    }
}

fn needs_refresh(state: &Arc<Mutex<State>>, logins: Option<&Logins>) -> bool {
    let Some(logins) = logins else {
        return true;
    };
    let state = lock(state);
    let now = crate::now_ms();
    (logins.codex && stale(state.codex_checked_ms, now))
        || (logins.agy && stale(state.agy_checked_ms, now))
}

fn stale(checked: Option<i64>, now: i64) -> bool {
    checked.is_none_or(|checked| now.saturating_sub(checked) >= CHECK_MS)
}

async fn perform_refresh(
    state: Arc<Mutex<State>>,
    cancelled: CancellationToken,
    force: bool,
    logins: Option<Logins>,
) -> Result<()> {
    if cancelled.is_cancelled() {
        return Ok(());
    }
    let logins = match logins {
        Some(logins) => logins,
        None => check_logins(&state, &cancelled).await,
    };
    if cancelled.is_cancelled() {
        return Ok(());
    }

    let should_read_codex = force || needs_one(&state, logins.codex, true);
    let should_read_agy = force || needs_one(&state, logins.agy, false);
    let ((), ()) = tokio::join!(
        refresh_codex(&state, &cancelled, logins.codex, should_read_codex),
        refresh_agy(&state, &cancelled, logins.agy, should_read_agy),
    );
    Ok(())
}

fn needs_one(state: &Arc<Mutex<State>>, logged_in: bool, codex: bool) -> bool {
    if !logged_in {
        return false;
    }
    let state = lock(state);
    let checked = if codex {
        state.codex_checked_ms
    } else {
        state.agy_checked_ms
    };
    stale(checked, crate::now_ms())
}

async fn check_logins(state: &Arc<Mutex<State>>, cancelled: &CancellationToken) -> Logins {
    let (claude, codex, agy) = tokio::join!(
        login_status("claude", cancelled),
        login_status("codex", cancelled),
        login_status("agy", cancelled),
    );
    let logins = Logins {
        claude: claude.is_some(),
        codex: codex.is_some(),
        agy: agy.is_some(),
    };
    {
        let mut state = lock(state);
        if !state.stopped {
            if let Some(plan) = claude
                .as_ref()
                .and_then(|status| status.claude_plan.as_ref())
            {
                state.claude_plan = plan.clone();
                for row in &mut state.pools.claude {
                    row.plan = plan.clone();
                }
            }
            if !logins.codex {
                state.pools.codex.clear();
                state.codex_valid = false;
                state.codex_checked_ms = None;
            }
            if !logins.agy {
                state.pools.gemini.clear();
                state.pools.third_party.clear();
                state.agy_valid = false;
                state.agy_checked_ms = None;
            }
        }
    }
    logins
}

struct LoginStatus {
    claude_plan: Option<String>,
}

async fn login_status(name: &str, cancelled: &CancellationToken) -> Option<LoginStatus> {
    let executable = find_executable(name)?;
    let args: &[&str] = match name {
        "claude" => &["auth", "status", "--json"],
        "codex" => &["login", "status"],
        "agy" => &["login", "--status"],
        _ => return None,
    };
    let output = run_capture(&executable, args, cancelled, true).await?;
    if !output.status.success() {
        return None;
    }
    if name != "claude" {
        return Some(LoginStatus { claude_plan: None });
    }
    let status: Value = serde_json::from_slice(&output.stdout).ok()?;
    if status.get("loggedIn")?.as_bool() != Some(true) {
        return None;
    }
    let tier = status
        .get("planTier")
        .filter(|value| !value.is_null())
        .or_else(|| status.get("subscriptionType"));
    let plan = match tier {
        Some(Value::String(tier)) if !tier.is_empty() => format!("Claude {}", plan_label(tier)),
        Some(Value::Null) | Some(Value::String(_)) | None => "Claude".to_owned(),
        Some(_) => return None,
    };
    Some(LoginStatus {
        claude_plan: Some(plan),
    })
}

async fn refresh_codex(
    state: &Arc<Mutex<State>>,
    cancelled: &CancellationToken,
    logged_in: bool,
    read: bool,
) {
    if cancelled.is_cancelled() {
        return;
    }
    if !logged_in {
        let mut state = lock(state);
        if !state.stopped {
            state.pools.codex.clear();
            state.codex_valid = false;
            state.codex_checked_ms = None;
        }
        return;
    }
    if !read {
        return;
    }
    let Some(executable) = find_executable("codex") else {
        return;
    };
    match codex_read(&executable, cancelled).await {
        Ok(snapshots) => {
            let mut state = lock(state);
            if state.stopped || cancelled.is_cancelled() {
                return;
            }
            let mut rows = state.pools.codex.clone();
            let mut valid = true;
            for snapshot in snapshots {
                match codex_windows(&snapshot, &rows) {
                    Ok(next) => rows = next,
                    Err(_) => {
                        valid = false;
                        break;
                    }
                }
            }
            state.codex_valid = valid;
            if valid {
                state.pools.codex = rows;
            }
            state.codex_checked_ms = Some(crate::now_ms());
        }
        Err(_) => {
            if !cancelled.is_cancelled() {
                let mut state = lock(state);
                if !state.stopped {
                    state.codex_valid = false;
                    state.codex_checked_ms = Some(crate::now_ms());
                }
            }
        }
    }
}

async fn refresh_agy(
    state: &Arc<Mutex<State>>,
    cancelled: &CancellationToken,
    logged_in: bool,
    read: bool,
) {
    if cancelled.is_cancelled() {
        return;
    }
    if !logged_in {
        let mut state = lock(state);
        if !state.stopped {
            state.pools.gemini.clear();
            state.pools.third_party.clear();
            state.agy_valid = false;
            state.agy_checked_ms = None;
        }
        return;
    }
    if !read {
        return;
    }
    let Some(executable) = find_executable("agy") else {
        return;
    };
    let result = async {
        let output = run_capture(&executable, &["usage", "--json"], cancelled, false)
            .await
            .context("Antigravity usage command timed out or was cancelled")?;
        if !output.status.success() {
            bail!("Antigravity usage command failed");
        }
        parse_antigravity(&output.stdout)
    }
    .await;
    match result {
        Ok((gemini, third_party)) => {
            let mut state = lock(state);
            if !state.stopped && !cancelled.is_cancelled() {
                state.agy_valid = true;
                state.pools.gemini = gemini;
                state.pools.third_party = third_party;
                state.agy_checked_ms = Some(crate::now_ms());
            }
        }
        Err(_) => {
            if !cancelled.is_cancelled() {
                let mut state = lock(state);
                if !state.stopped {
                    state.agy_valid = false;
                    state.agy_checked_ms = Some(crate::now_ms());
                }
            }
        }
    }
}

async fn run_capture(
    executable: &PathBuf,
    args: &[&str],
    cancelled: &CancellationToken,
    sanitize: bool,
) -> Option<Output> {
    if cancelled.is_cancelled() {
        return None;
    }
    let mut command = Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if sanitize {
        sanitize_environment(&mut command);
    }
    tokio::select! {
        _ = cancelled.cancelled() => None,
        result = timeout(TIMEOUT, command.output()) => result.ok().and_then(std::result::Result::ok),
    }
}

async fn codex_read(executable: &PathBuf, cancelled: &CancellationToken) -> Result<Vec<Value>> {
    if cancelled.is_cancelled() {
        bail!("Codex app-server read cancelled");
    }
    let mut command = Command::new(executable);
    command
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    sanitize_environment(&mut command);
    let mut child = command
        .spawn()
        .context("could not start Codex app-server")?;
    let protocol = {
        let stdin = child
            .stdin
            .take()
            .context("Codex app-server stdin unavailable")?;
        let stdout = child
            .stdout
            .take()
            .context("Codex app-server stdout unavailable")?;
        tokio::select! {
            _ = cancelled.cancelled() => Err(anyhow!("Codex app-server read cancelled")),
            result = timeout(TIMEOUT, codex_protocol(stdin, stdout)) => match result {
                Ok(result) => result,
                Err(_) => Err(anyhow!("Codex app-server timed out")),
            }
        }
    };
    if protocol.is_err() {
        let _ = child.start_kill();
    }
    cleanup_child(&mut child).await;
    protocol
}

async fn codex_protocol(
    mut stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
) -> Result<Vec<Value>> {
    let mut reader = BufReader::new(stdout);
    let mut snapshots = Vec::new();
    write_rpc(
        &mut stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": {"name": "fern", "title": null, "version": "1"},
                "capabilities": null
            }
        }),
    )
    .await?;
    let initialized = read_rpc(&mut reader, 1, &mut snapshots).await?;
    if initialized.get("result").is_none() {
        bail!("Codex app-server initialize returned no result");
    }
    write_rpc(&mut stdin, json!({"jsonrpc":"2.0", "method":"initialized"})).await?;
    write_rpc(
        &mut stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "account/rateLimits/read",
            "params": {"excludeResetCreditDetails": true}
        }),
    )
    .await?;
    let response = read_rpc(&mut reader, 2, &mut snapshots).await?;
    let result = response
        .get("result")
        .cloned()
        .context("Codex rate limit read returned no result")?;
    snapshots.push(result);
    Ok(snapshots)
}

async fn write_rpc(stdin: &mut tokio::process::ChildStdin, message: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&message)?;
    line.push(b'\n');
    stdin
        .write_all(&line)
        .await
        .context("could not write to Codex app-server")?;
    stdin
        .flush()
        .await
        .context("could not flush Codex app-server request")?;
    Ok(())
}

async fn read_rpc(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    expected_id: u64,
    snapshots: &mut Vec<Value>,
) -> Result<Value> {
    loop {
        let mut line = String::new();
        if reader
            .read_line(&mut line)
            .await
            .context("could not read Codex app-server")?
            == 0
        {
            bail!("Codex app-server closed stdout");
        }
        let message: Value =
            serde_json::from_str(&line).context("Codex app-server returned invalid JSON")?;
        if message.get("method").and_then(Value::as_str) == Some("account/rateLimits/updated") {
            if let Some(params) = message.get("params") {
                let limit_id = params
                    .pointer("/rateLimits/limitId")
                    .and_then(Value::as_str);
                if limit_id.is_none() || limit_id == Some("codex") {
                    snapshots.push(params.clone());
                }
            }
            continue;
        }
        if message.get("id").and_then(Value::as_u64) != Some(expected_id) {
            continue;
        }
        if let Some(error) = message.get("error") {
            bail!("Codex app-server request failed: {error}");
        }
        return Ok(message);
    }
}

async fn cleanup_child(child: &mut Child) {
    if timeout(CLEANUP_TIMEOUT, child.wait()).await.is_err() {
        let _ = child.start_kill();
        let _ = timeout(CLEANUP_TIMEOUT, child.wait()).await;
    }
}

fn codex_windows(snapshot: &Value, before: &[QuotaRow]) -> Result<Vec<QuotaRow>> {
    let rate_limits = snapshot
        .get("rateLimits")
        .context("Codex snapshot has no rateLimits")?;
    let codex = snapshot.pointer("/rateLimitsByLimitId/codex");
    let tier = codex
        .and_then(|value| value.get("planType"))
        .filter(|value| !value.is_null())
        .or_else(|| rate_limits.get("planType"))
        .and_then(Value::as_str);
    let mut plan = before
        .first()
        .map(|row| row.plan.clone())
        .unwrap_or_else(|| "ChatGPT".to_owned());
    if let Some(tier) = tier.filter(|tier| !tier.is_empty() && *tier != "unknown") {
        let label = if tier == "prolite" {
            "Pro Lite".to_owned()
        } else {
            plan_label(tier)
        };
        plan = format!("ChatGPT {label}");
    }
    let sources = [
        codex.and_then(|value| value.get("primary")),
        codex.and_then(|value| value.get("secondary")),
        rate_limits.get("primary"),
        rate_limits.get("secondary"),
    ];
    let mut rows = Vec::new();
    for window in WINDOWS {
        let minutes = if window == "5h" { 300.0 } else { 10_080.0 };
        let one = sources
            .iter()
            .flatten()
            .find(|value| value.get("windowDurationMins").and_then(Value::as_f64) == Some(minutes));
        let previous = before.iter().find(|row| row.window == window);
        let Some(one) = one else {
            if let Some(previous) = previous {
                let mut row = previous.clone();
                row.plan = plan.clone();
                rows.push(row);
            }
            continue;
        };
        let percent = one
            .get("usedPercent")
            .and_then(Value::as_f64)
            .filter(|percent| percent.is_finite())
            .context("invalid Codex usage")?;
        let used = percent.round().clamp(0.0, 100.0) as u8;
        let resets_at = match one.get("resetsAt") {
            None => previous.and_then(|row| row.resets_at.clone()),
            Some(Value::Null) => None,
            Some(value) => {
                let seconds = value
                    .as_f64()
                    .filter(|seconds| seconds.is_finite())
                    .context("invalid Codex reset time")?;
                Some(epoch_seconds_iso(seconds).context("invalid Codex reset time")?)
            }
        };
        rows.push(QuotaRow {
            plan: plan.clone(),
            window: window.to_owned(),
            used,
            resets_at,
        });
    }
    Ok(rows)
}

fn parse_antigravity(bytes: &[u8]) -> Result<(Vec<QuotaRow>, Vec<QuotaRow>)> {
    let value: Value = serde_json::from_slice(bytes).context("invalid Antigravity usage JSON")?;
    let groups = value
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .context("Antigravity usage has no groups")?;
    let buckets = groups
        .iter()
        .filter_map(|group| group.get("buckets").and_then(Value::as_array))
        .flatten()
        .collect::<Vec<_>>();
    Ok((
        antigravity_windows(&buckets, "gemini")?,
        antigravity_windows(&buckets, "3p")?,
    ))
}

fn antigravity_windows(buckets: &[&Value], pool: &str) -> Result<Vec<QuotaRow>> {
    let plan = if pool == "gemini" {
        "Antigravity Gemini"
    } else {
        "Antigravity Claude/GPT"
    };
    let mut rows = Vec::new();
    for window in WINDOWS {
        let id = if pool == "gemini" {
            format!("gemini-{}", if window == "5h" { "5h" } else { "weekly" })
        } else {
            format!("3p-{}", if window == "5h" { "5h" } else { "weekly" })
        };
        let Some(bucket) = buckets
            .iter()
            .find(|bucket| bucket.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            continue;
        };
        let left = bucket
            .get("remaining_fraction")
            .and_then(Value::as_f64)
            .filter(|left| left.is_finite() && (0.0..=1.0).contains(left))
            .context("invalid Antigravity usage")?;
        let resets_at = bucket
            .get("reset_time")
            .and_then(Value::as_str)
            .map(str::to_owned);
        rows.push(QuotaRow {
            plan: plan.to_owned(),
            window: window.to_owned(),
            used: ((1.0 - left) * 100.0).round() as u8,
            resets_at,
        });
    }
    Ok(rows)
}

fn read_quota_rows(value: &Value) -> Option<Vec<QuotaRow>> {
    if value.get("version").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let rows = value.get("rows")?.as_array()?;
    rows.iter()
        .map(|row| {
            let plan = row.get("plan")?.as_str()?;
            if plan.trim().is_empty() || !plan.bytes().all(|byte| (b' '..=b'~').contains(&byte)) {
                return None;
            }
            let window = row.get("window")?.as_str()?;
            if !WINDOWS.contains(&window) {
                return None;
            }
            let used = row.get("used")?.as_f64()?;
            if !used.is_finite() || used.fract() != 0.0 || !(0.0..=100.0).contains(&used) {
                return None;
            }
            let resets_at = match row.get("resets_at")? {
                Value::Null => None,
                Value::String(value) if valid_date(value) => Some(value.clone()),
                _ => return None,
            };
            Some(QuotaRow {
                plan: plan.to_owned(),
                window: window.to_owned(),
                used: used as u8,
                resets_at,
            })
        })
        .collect()
}

fn valid_date(value: &str) -> bool {
    DateTime::parse_from_rfc3339(value).is_ok()
        || chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn epoch_seconds_iso(seconds: f64) -> Option<String> {
    let millis = seconds * 1000.0;
    if !millis.is_finite() || millis.abs() > 8.64e15 {
        return None;
    }
    let datetime = DateTime::<Utc>::from_timestamp_millis(millis.trunc() as i64)?;
    Some(datetime.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn plan_label(tier: &str) -> String {
    let words = tier.replace('_', " ");
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => words,
    }
}

fn rows_value(rows: &[QuotaRow]) -> Value {
    Value::Array(rows.iter().map(QuotaRow::value).collect())
}

impl QuotaRow {
    fn value(&self) -> Value {
        json!({
            "plan": self.plan,
            "window": self.window,
            "used": self.used,
            "resets_at": self.resets_at,
        })
    }
}

fn expire_claude(state: &mut State, now: i64) {
    if state.claude_expiry_ms.is_some_and(|expires| now >= expires) {
        state.pools.claude.clear();
        state.claude_expiry_ms = None;
    }
}

fn find_executable(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|directory| directory.join(name))
        .find(|candidate| is_executable(candidate))
}

fn is_executable(path: &std::path::Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn sanitize_environment(command: &mut Command) {
    for key in [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_PROFILE",
    ] {
        command.env_remove(key);
    }
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("CLAUDE_CODE_USE_") {
            command.env_remove(key);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLAUDE_FIXTURE: &str = r#"{
        "version": 1,
        "rows": [
            {"plan":"Claude Max", "window":"5h", "used":42, "resets_at":"2030-01-02T03:04:05.000Z"},
            {"plan":"Claude Max", "window":"week", "used":71, "resets_at":null}
        ]
    }"#;

    #[tokio::test(flavor = "current_thread")]
    async fn note_claude_validates_and_reports_rows() {
        let usage = Usage::default();
        let fixture: Value = serde_json::from_str(CLAUDE_FIXTURE).unwrap();
        assert!(usage.note_claude(&fixture).await);
        assert_eq!(
            usage.current().await,
            json!({
                "version": 1,
                "rows": [
                    {"plan":"Claude", "window":"5h", "used":42, "resets_at":"2030-01-02T03:04:05.000Z"},
                    {"plan":"Claude", "window":"week", "used":71, "resets_at":null}
                ]
            })
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn note_claude_rejects_mismatch_and_duplicate_windows() {
        let usage = Usage::default();
        assert!(!usage.note_claude(&json!({"version": 2, "rows": []})).await);
        assert!(
            !usage
                .note_claude(&json!({
                    "version": 1,
                    "rows": [
                        {"plan":"Claude", "window":"5h", "used":1, "resets_at":null},
                        {"plan":"Claude", "window":"5h", "used":2, "resets_at":null}
                    ]
                }))
                .await
        );
        assert_eq!(usage.current().await["rows"], json!([]));
    }

    #[test]
    fn codex_sparse_snapshots_keep_missing_windows_and_plan() {
        let first = json!({
            "rateLimits": {
                "planType": "plus",
                "primary": {"windowDurationMins":300, "usedPercent":25, "resetsAt":1893456000},
                "secondary": {"windowDurationMins":10080, "usedPercent":55, "resetsAt":null}
            }
        });
        let initial = codex_windows(&first, &[]).unwrap();
        let sparse = json!({
            "rateLimits": {
                "primary": {"windowDurationMins":300, "usedPercent":40}
            },
            "rateLimitsByLimitId": {"codex": {"planType":"prolite"}}
        });
        let updated = codex_windows(&sparse, &initial).unwrap();
        assert_eq!(updated[0].plan, "ChatGPT Pro Lite");
        assert_eq!(updated[0].used, 40);
        assert_eq!(updated[1].plan, "ChatGPT Pro Lite");
        assert_eq!(updated[1].used, 55);
        assert_eq!(updated[1].resets_at, None);
    }

    #[test]
    fn antigravity_fixture_keeps_both_provider_pools() {
        let fixture = br#"{
            "command":{"data":{"groups":[{"buckets":[
                {"id":"gemini-5h","remaining_fraction":0.25,"reset_time":"2030-01-01T00:00:00Z"},
                {"id":"3p-weekly","remaining_fraction":0.8}
            ]}]}}
        }"#;
        let (gemini, third_party) = parse_antigravity(fixture).unwrap();
        assert_eq!(
            gemini,
            vec![QuotaRow {
                plan: "Antigravity Gemini".to_owned(),
                window: "5h".to_owned(),
                used: 75,
                resets_at: Some("2030-01-01T00:00:00Z".to_owned()),
            }]
        );
        assert_eq!(
            third_party,
            vec![QuotaRow {
                plan: "Antigravity Claude/GPT".to_owned(),
                window: "week".to_owned(),
                used: 20,
                resets_at: None,
            }]
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn codex_fixture_runs_initialize_read_and_cleanup() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("codex");
        std::fs::write(
            &executable,
            r#"#!/bin/sh
read -r initialize
case "$initialize" in *'"method":"initialize"'*) ;; *) exit 2 ;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r initialized
case "$initialized" in *'"method":"initialized"'*) ;; *) exit 3 ;; esac
read -r request
case "$request" in *'"method":"account/rateLimits/read"'*) ;; *) exit 4 ;; esac
printf '%s\n' '{"jsonrpc":"2.0","method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","planType":"plus","primary":{"windowDurationMins":300,"usedPercent":15}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":20},"secondary":{"windowDurationMins":10080,"usedPercent":50}}}}'
"#,
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).unwrap();

        let snapshots = codex_read(&executable, &CancellationToken::new())
            .await
            .unwrap();
        let rows = snapshots
            .iter()
            .try_fold(Vec::new(), |rows, snapshot| codex_windows(snapshot, &rows))
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].used, 20);
        assert_eq!(rows[1].used, 50);
    }
}
