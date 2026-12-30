use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, SecondsFormat, Utc};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::time::{Duration, Instant, timeout};
use tokio_util::sync::CancellationToken;

const CHECK_MS: i64 = 5 * 60_000;
// Rows read on demand are dropped this long after their read, so /usage never shows an old read.
const ON_DEMAND_MS: i64 = 60_000;
const TIMEOUT: Duration = Duration::from_secs(20);
// A read takes seconds, and a batch of tasks launches one agent after another.
const SHARED: Duration = Duration::from_secs(10);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const WINDOWS: [&str; 2] = ["5h", "week"];
#[derive(Clone)]
enum Finder {
    Installed,
    #[cfg(test)]
    Fixture(PathBuf),
}
impl Finder {
    async fn find(&self, name: &str) -> Result<PathBuf> {
        match self {
            Self::Installed => crate::harness::need(name, "").await,
            #[cfg(test)]
            Self::Fixture(dir) => {
                let path = dir.join(name);
                path.is_file()
                    .then_some(path)
                    .context("Missing test client")
            }
        }
    }
}

#[derive(Clone, Default)]
pub struct Usage {
    inner: Arc<Inner>,
}

struct Inner {
    state: Arc<Mutex<State>>,
    pending: Mutex<Option<Pending>>,
    /// The latest finished read and when it ended.
    recent: Mutex<Option<(Instant, Logins)>>,
    generation: AtomicU64,
    cancelled: CancellationToken,
    finder: Finder,
}

struct Pending {
    generation: u64,
    result: watch::Receiver<Option<Logins>>,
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
    on_demand_expiry_ms: Option<i64>,
    codex_valid: bool,
    agy_valid: bool,
    stopped: bool,
}

#[derive(Clone, Default)]
struct Logins {
    codex: Option<PathBuf>,
    agy: Option<PathBuf>,
    /// Why each client that is missing above cannot be used.
    missing: Vec<(&'static str, &'static str)>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                pools: Pools::default(),
                claude_plan: "Claude".to_owned(),
                claude_expiry_ms: None,
                on_demand_expiry_ms: None,
                codex_valid: false,
                agy_valid: false,
                stopped: false,
            })),
            pending: Mutex::new(None),
            recent: Mutex::new(None),
            generation: AtomicU64::new(0),
            cancelled: CancellationToken::new(),
            finder: Finder::Installed,
        }
    }
}

impl Usage {
    /// Quotas from a new read.
    #[cfg(test)]
    async fn available(&self) -> Result<Value> {
        self.pools(None).await
    }

    /// Quotas by pool, from a read of the last few seconds when there is one. The pool of a client
    /// that cannot be used holds the reason in place of its quotas.
    pub(crate) async fn recent(&self) -> Result<Value> {
        let recent = lock(&self.inner.recent)
            .clone()
            .filter(|(at, _)| at.elapsed() < SHARED)
            .map(|(_, logins)| logins);
        self.pools(recent).await
    }

    async fn pools(&self, recent: Option<Logins>) -> Result<Value> {
        if lock(&self.inner.state).stopped {
            return Ok(json!({}));
        }

        let logins = match recent {
            Some(logins) => logins,
            None => self.refresh_shared().await?,
        };
        if self.inner.cancelled.is_cancelled() {
            return Ok(json!({}));
        }

        let mut state = lock(&self.inner.state);
        expire(&mut state, crate::now_ms());
        if state.stopped {
            return Ok(json!({}));
        }
        Ok(Self::by_pool(&state, &logins))
    }

    fn by_pool(state: &State, logins: &Logins) -> Value {
        let pool = |client: &str, read: bool, rows: &[QuotaRow]| {
            let name = crate::commands::driver_name(client);
            match logins
                .missing
                .iter()
                .find(|(missing, _)| *missing == client)
            {
                Some((_, why)) => format!("{name} {why}").into(),
                None if !read => format!("{name} did not report its quota").into(),
                None => rows_value(rows),
            }
        };
        let pools = &state.pools;
        json!({
            "claude": pool("claude", true, &pools.claude),
            "codex": pool("codex", state.codex_valid, &pools.codex),
            "gemini": pool("agy", state.agy_valid, &pools.gemini),
            "3p": pool("agy", state.agy_valid, &pools.third_party),
        })
    }

    pub async fn refresh(&self) -> Result<()> {
        self.refresh_shared().await.map(|_| ())
    }

    pub async fn current(&self) -> Value {
        let mut state = lock(&self.inner.state);
        expire(&mut state, crate::now_ms());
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
            state.on_demand_expiry_ms = None;
            state.codex_valid = false;
            state.agy_valid = false;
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

    // One pass runs at a time. Callers that arrive while it runs share its login checks and reads.
    async fn refresh_shared(&self) -> Result<Logins> {
        let (generation, mut result, start) = {
            let mut pending = lock(&self.inner.pending);
            let joined = pending
                .as_ref()
                .filter(|current| current.result.borrow().is_none())
                .map(|current| (current.generation, current.result.clone()));
            match joined {
                Some((generation, result)) => (generation, result, None),
                None => {
                    let generation = self.inner.generation.fetch_add(1, Ordering::Relaxed) + 1;
                    let (sender, receiver) = watch::channel(None);
                    *pending = Some(Pending {
                        generation,
                        result: receiver.clone(),
                    });
                    (generation, receiver, Some(sender))
                }
            }
        };

        if let Some(sender) = start {
            let state = self.inner.state.clone();
            let cancelled = self.inner.cancelled.clone();
            let finder = self.inner.finder.clone();
            tokio::spawn(async move {
                let logins = perform_refresh(state, cancelled, finder).await;
                let _ = sender.send_replace(Some(logins));
            });
        }

        let logins = wait_for_refresh(&mut result).await?;
        let mut pending = lock(&self.inner.pending);
        if pending
            .as_ref()
            .is_some_and(|current| current.generation == generation)
        {
            *pending = None;
        }
        *lock(&self.inner.recent) = Some((Instant::now(), logins.clone()));
        Ok(logins)
    }
}

async fn wait_for_refresh(receiver: &mut watch::Receiver<Option<Logins>>) -> Result<Logins> {
    loop {
        if let Some(logins) = receiver.borrow().clone() {
            return Ok(logins);
        }
        receiver
            .changed()
            .await
            .context("usage refresh task ended before reporting a result")?;
    }
}

async fn perform_refresh(
    state: Arc<Mutex<State>>,
    cancelled: CancellationToken,
    finder: Finder,
) -> Logins {
    let logins = check_logins(&state, &cancelled, &finder).await;
    if cancelled.is_cancelled() {
        return logins;
    }

    tokio::join!(
        refresh_codex(&state, &cancelled, logins.codex.as_deref()),
        refresh_agy(&state, &cancelled, logins.agy.as_deref()),
    );
    let mut guard = lock(&state);
    if !guard.stopped && !cancelled.is_cancelled() {
        guard.on_demand_expiry_ms = Some(crate::now_ms() + ON_DEMAND_MS);
    }
    logins
}

async fn check_logins(
    state: &Arc<Mutex<State>>,
    cancelled: &CancellationToken,
    finder: &Finder,
) -> Logins {
    // Use the same executable for login and quota checks in this refresh.
    let check = |name| async move {
        let exe = tokio::select! {
            _ = cancelled.cancelled() => return Ok(None),
            result = finder.find(name) => result?,
        };
        let status = login_status(name, cancelled, &exe).await;
        Ok(status.map(|s| (exe, s)))
    };
    let (claude, codex, agy) = tokio::join!(check("claude"), check("codex"), check("agy"));
    let mut missing = Vec::new();
    let mut record = |name, result: Result<_>| {
        let why = match result {
            Ok(Some(login)) => return Some(login),
            Ok(None) => "is not signed in",
            Err(error) if error.is::<tokio::time::error::Elapsed>() => {
                "did not answer the version check"
            }
            Err(_) => "is not installed",
        };
        missing.push((name, why));
        None
    };
    let claude = record("claude", claude);
    let logins = Logins {
        codex: record("codex", codex).map(|(path, _)| path),
        agy: record("agy", agy).map(|(path, _)| path),
        missing,
    };
    {
        let mut state = lock(state);
        if !state.stopped {
            if let Some(plan) = claude
                .as_ref()
                .and_then(|(_, status)| status.claude_plan.as_ref())
            {
                state.claude_plan = plan.clone();
                for row in &mut state.pools.claude {
                    row.plan = plan.clone();
                }
            }
            if logins.codex.is_none() {
                state.pools.codex.clear();
                state.codex_valid = false;
            }
            if logins.agy.is_none() {
                state.pools.gemini.clear();
                state.pools.third_party.clear();
                state.agy_valid = false;
            }
        }
    }
    logins
}

struct LoginStatus {
    claude_plan: Option<String>,
}

async fn login_status(
    name: &str,
    cancelled: &CancellationToken,
    executable: &Path,
) -> Option<LoginStatus> {
    let args: &[&str] = match name {
        "claude" => &["auth", "status", "--json"],
        "codex" => &["login", "status"],
        "agy" => &["login", "--status"],
        _ => return None,
    };
    let output = run_capture(executable, args, cancelled, true).await?;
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
    executable: Option<&Path>,
) {
    let Some(executable) = executable.filter(|_| !cancelled.is_cancelled()) else {
        return;
    };
    let snapshots = codex_read(executable, cancelled).await;
    if cancelled.is_cancelled() {
        return;
    }
    let mut state = lock(state);
    if state.stopped {
        return;
    }
    let before = state.pools.codex.clone();
    let rows = snapshots.and_then(|snapshots| {
        snapshots
            .iter()
            .try_fold(before, |rows, snapshot| codex_windows(snapshot, &rows))
    });
    match rows {
        Ok(rows) => {
            state.codex_valid = true;
            state.pools.codex = rows;
        }
        Err(_) => {
            state.codex_valid = false;
            state.pools.codex.clear();
        }
    }
}

async fn refresh_agy(
    state: &Arc<Mutex<State>>,
    cancelled: &CancellationToken,
    executable: Option<&Path>,
) {
    let Some(executable) = executable.filter(|_| !cancelled.is_cancelled()) else {
        return;
    };
    let result = async {
        let output = run_capture(executable, &["usage", "--json"], cancelled, false)
            .await
            .context("Antigravity usage command timed out or was cancelled")?;
        if !output.status.success() {
            bail!("Antigravity usage command failed");
        }
        parse_antigravity(&output.stdout)
    }
    .await;
    if cancelled.is_cancelled() {
        return;
    }
    let mut state = lock(state);
    if state.stopped {
        return;
    }
    match result {
        Ok((gemini, third_party)) => {
            state.agy_valid = true;
            state.pools.gemini = gemini;
            state.pools.third_party = third_party;
        }
        Err(_) => {
            state.agy_valid = false;
            state.pools.gemini.clear();
            state.pools.third_party.clear();
        }
    }
}

async fn run_capture(
    executable: &Path,
    args: &[&str],
    cancelled: &CancellationToken,
    sanitize: bool,
) -> Option<Output> {
    if cancelled.is_cancelled() {
        return None;
    }
    let mut command = crate::harness::command(executable).ok()?;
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

async fn codex_read(executable: &Path, cancelled: &CancellationToken) -> Result<Vec<Value>> {
    if cancelled.is_cancelled() {
        bail!("Codex app-server read cancelled");
    }
    let mut command = crate::harness::command(executable)?;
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
    let mut reader = crate::wire::lines(stdout);
    let mut snapshots = Vec::new();
    write_rpc(
        &mut stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": {"name": "heldout", "title": null, "version": "1"},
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
    reader: &mut crate::wire::Lines<tokio::process::ChildStdout>,
    expected_id: u64,
    snapshots: &mut Vec<Value>,
) -> Result<Value> {
    loop {
        let line = reader
            .try_next()
            .await
            .context("could not read Codex app-server")?
            .context("Codex app-server closed stdout")?;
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

fn expire(state: &mut State, now: i64) {
    if state.claude_expiry_ms.is_some_and(|expires| now >= expires) {
        state.pools.claude.clear();
        state.claude_expiry_ms = None;
    }
    if state
        .on_demand_expiry_ms
        .is_some_and(|expires| now >= expires)
    {
        state.pools.codex.clear();
        state.pools.gemini.clear();
        state.pools.third_party.clear();
        state.codex_valid = false;
        state.agy_valid = false;
        state.on_demand_expiry_ms = None;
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

    #[cfg(unix)]
    struct Fixture {
        dir: tempfile::TempDir,
    }

    #[cfg(unix)]
    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            // A new executable per login can use up the cancellation test's
            // deadline before the hung read starts on a busy Mac.
            let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/usage.sh");
            for name in ["claude", "codex", "agy"] {
                std::os::unix::fs::symlink(script, dir.path().join(name)).unwrap();
            }
            let fixture = Self { dir };
            fixture.set_mode("in");
            fixture
        }

        fn set_mode(&self, mode: &str) {
            std::fs::write(self.dir.path().join("mode"), format!("{mode}\n")).unwrap();
        }

        fn calls(&self) -> Vec<String> {
            std::fs::read_to_string(self.dir.path().join("calls"))
                .unwrap_or_default()
                .lines()
                .map(str::to_owned)
                .collect()
        }

        fn count(&self, line: &str) -> usize {
            self.calls()
                .iter()
                .filter(|call| call.as_str() == line)
                .count()
        }

        // A Usage whose providers are only the fixtures, so PATH is never consulted.
        fn usage(&self) -> Usage {
            let dir = self.dir.path().to_owned();
            let finder = Finder::Fixture(dir);
            Usage {
                inner: Arc::new(Inner {
                    finder,
                    ..Inner::default()
                }),
            }
        }
    }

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

    /// A client of its own for one test, and the folder it lives in.
    #[cfg(unix)]
    fn client(name: &str, script: &str) -> (tempfile::TempDir, PathBuf) {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join(name);
        std::fs::write(&executable, format!("#!/bin/sh\n{script}")).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        (directory, executable)
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_codex_read_follows_the_protocol_and_keeps_what_only_an_update_said() {
        let (_directory, executable) = client(
            "codex",
            r#"read -r initialize
case "$initialize" in *'"method":"initialize"'*) ;; *) exit 2 ;; esac
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r initialized
case "$initialized" in *'"method":"initialized"'*) ;; *) exit 3 ;; esac
read -r request
case "$request" in *'"method":"account/rateLimits/read"'*) ;; *) exit 4 ;; esac
printf '%s\n' '{"jsonrpc":"2.0","method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","planType":"plus","primary":{"windowDurationMins":300,"usedPercent":15},"secondary":{"windowDurationMins":10080,"usedPercent":50}}}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"other","planType":"pro","secondary":{"windowDurationMins":10080,"usedPercent":99}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":20}}}}'
"#,
        );
        let snapshots = codex_read(&executable, &CancellationToken::new())
            .await
            .unwrap();
        let rows = snapshots
            .iter()
            .try_fold(Vec::new(), |rows, snapshot| codex_windows(snapshot, &rows))
            .unwrap();
        assert_eq!(
            rows_value(&rows),
            json!([
                {"plan":"ChatGPT Plus", "window":"5h", "used":20, "resets_at":null},
                {"plan":"ChatGPT Plus", "window":"week", "used":50, "resets_at":null}
            ])
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_codex_that_refuses_is_not_given_time_to_close() {
        let (_directory, executable) = client(
            "codex",
            r#"read -r initialize
printf '%s\n' '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"down"}}'
read -r closed
/bin/sleep 1
: > "$0.closed"
"#,
        );
        codex_read(&executable, &CancellationToken::new())
            .await
            .unwrap_err();
        // With time to close it would have come to its last line, a second after its input ended.
        assert!(!executable.with_extension("closed").exists());
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_client_that_stays_after_its_answer_is_ended() {
        let mut child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let pid = child.id().unwrap() as libc::pid_t;
        // The clock jumps over the time the client has to close.
        tokio::join!(cleanup_child(&mut child), async {
            tokio::time::pause();
            tokio::time::advance(CLEANUP_TIMEOUT).await;
            tokio::time::resume();
        });
        // SAFETY: signal 0 only asks whether the process still exists.
        let there = unsafe { libc::kill(pid, 0) } == 0;
        let _ = child.start_kill();
        assert!(!there, "the client is still running");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_login_check_and_a_codex_read_never_see_another_account() {
        assert!(
            std::env::var("NEXTEST_EXECUTION_MODE").is_ok_and(|mode| mode == "process-per-test"),
            "Run cargo nextest. This test changes its environment."
        );
        let secrets = [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_PROFILE",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
        ];
        // SAFETY: the main thread only waits for this test, which has started no thread yet.
        unsafe {
            for name in secrets.into_iter().chain(["CLAUDE_CODE_KEPT"]) {
                std::env::set_var(name, "from-the-shell");
            }
        }
        let script = "/usr/bin/env > \"$0.$1\"\necho '{\"loggedIn\":true}'\n";
        let (directory, claude) = client("claude", script);
        for name in ["codex", "agy"] {
            std::os::unix::fs::symlink(&claude, directory.path().join(name)).unwrap();
        }
        let fixture = Fixture { dir: directory };
        fixture.usage().available().await.unwrap();

        let mut leaks = Vec::new();
        for call in [
            "claude.auth",
            "codex.login",
            "agy.login",
            "codex.app-server",
        ] {
            let seen = std::fs::read_to_string(fixture.dir.path().join(call)).expect(call);
            assert!(seen.contains("CLAUDE_CODE_KEPT=from-the-shell"), "{call}");
            leaks.extend(
                secrets
                    .iter()
                    .filter(|name| seen.contains(&format!("{name}=")))
                    .map(|name| format!("{call} saw {name}")),
            );
        }
        assert!(leaks.is_empty(), "{leaks:#?}");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn routing_reads_fresh_quotas_on_every_call() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        let first = usage.available().await.unwrap();
        assert_eq!(first["codex"][0]["used"], json!(20));
        assert_eq!(first["codex"][1]["used"], json!(13));

        fixture.set_mode("moved");
        let second = usage.available().await.unwrap();
        assert_eq!(second["codex"][0]["used"], json!(40));
        assert_eq!(fixture.count("codex app-server"), 2);
        usage.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_batch_of_launches_shares_one_read_until_it_is_old() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        for _ in 0..3 {
            let available = usage.recent().await.unwrap();
            assert_eq!(available["codex"][0]["used"], json!(20));
        }
        assert_eq!(fixture.count("codex app-server"), 1);
        assert_eq!(fixture.count("claude auth status --json"), 1);

        lock(&usage.inner.recent).as_mut().unwrap().0 -= SHARED;
        fixture.set_mode("moved");
        let later = usage.recent().await.unwrap();
        assert_eq!(later["codex"][0]["used"], json!(40));
        usage.stop().await;
    }

    #[test]
    fn a_client_that_cannot_be_used_leaves_the_others_alone() {
        let usage = Usage::default();
        let state = lock(&usage.inner.state);
        for why in ["is not installed", "did not answer the version check"] {
            let logins = Logins {
                missing: vec![("codex", why)],
                ..Default::default()
            };
            let pools = Usage::by_pool(&state, &logins);
            assert_eq!(pools["codex"], format!("Codex {why}"));
            assert_eq!(pools["claude"], json!([]));
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_provider_that_failed_says_so_and_its_rows_are_dropped() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        assert!(usage.available().await.unwrap()["codex"].is_array());

        fixture.set_mode("codex-fail");
        let failed = usage.available().await.unwrap();
        assert_eq!(failed["codex"], "Codex did not report its quota");
        assert!(failed["gemini"].is_array());
        let rows = usage.current().await["rows"].clone();
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .all(|row| !row["plan"].as_str().unwrap().starts_with("ChatGPT"))
        );

        // The next routing read asks again instead of waiting out a cached failure.
        fixture.set_mode("in");
        assert_eq!(
            usage.available().await.unwrap()["codex"][0]["used"],
            json!(20)
        );
        usage.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn sparse_codex_update_keeps_the_missing_window_and_plan() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        usage.available().await.unwrap();

        fixture.set_mode("sparse");
        let sparse = usage.available().await.unwrap();
        assert_eq!(
            sparse["codex"],
            json!([
                {"plan":"ChatGPT Pro", "window":"5h", "used":45, "resets_at":null},
                {"plan":"ChatGPT Pro", "window":"week", "used":13, "resets_at":"2030-01-01T00:00:00.000Z"}
            ])
        );
        usage.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn concurrent_routing_shares_one_login_check_and_one_read() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        let handles = (0..8)
            .map(|_| {
                let usage = usage.clone();
                tokio::spawn(async move { usage.available().await })
            })
            .collect::<Vec<_>>();
        let mut results = Vec::new();
        for handle in handles {
            results.push(handle.await.unwrap().unwrap());
        }

        for line in [
            "claude auth status --json",
            "codex login status",
            "agy login --status",
            "codex app-server",
            "agy usage --json",
        ] {
            assert_eq!(fixture.count(line), 1, "{line}");
        }
        for result in &results {
            assert_eq!(result, &results[0]);
        }
        assert_eq!(results[0]["codex"][0]["used"], json!(20));
        usage.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn logout_drops_every_row_and_names_who_is_signed_out() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        usage.available().await.unwrap();
        assert_eq!(usage.current().await["rows"].as_array().unwrap().len(), 4);

        fixture.set_mode("out");
        assert_eq!(
            usage.available().await.unwrap(),
            json!({"claude":"Claude Code is not signed in","codex":"Codex is not signed in",
                "gemini":"Antigravity is not signed in","3p":"Antigravity is not signed in"})
        );
        assert_eq!(usage.current().await, json!({"version": 1, "rows": []}));
        usage.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn on_demand_rows_expire_after_their_window() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        usage.available().await.unwrap();
        assert_eq!(usage.current().await["rows"].as_array().unwrap().len(), 4);

        lock(&usage.inner.state).on_demand_expiry_ms = Some(0);
        assert_eq!(usage.current().await, json!({"version": 1, "rows": []}));
        usage.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn stop_cancels_a_hung_read_and_clears_rows() {
        let fixture = Fixture::new();
        let usage = fixture.usage();
        fixture.set_mode("busy");
        let routing = tokio::spawn({
            let usage = usage.clone();
            async move { usage.available().await }
        });
        timeout(Duration::from_secs(5), async {
            while !fixture.dir.path().join("busy").exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("agy usage never started");
        assert_eq!(fixture.count("agy usage --json"), 1);

        timeout(Duration::from_secs(5), usage.stop())
            .await
            .expect("stop waited for the hung read");
        assert_eq!(routing.await.unwrap().unwrap(), json!({}));
        assert_eq!(usage.current().await, json!({"version": 1, "rows": []}));
    }
}
