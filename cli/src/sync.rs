use std::collections::BTreeMap;
use std::future::Future;
#[cfg(test)]
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{Result, anyhow};
use chrono::{DateTime, SecondsFormat};
use reqwest::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};
use tokio::sync::{Mutex, MutexGuard, oneshot};

use crate::account::{self, NOTICE_VERSION, SHARING, SUPABASE_URL};
use crate::failures::to_router_failure;
use crate::router::failure_cutoff;
use crate::store::{KEPT_FAILURES, Store};

const FLUSH_ROWS: i64 = 100;
const BASE_BACKOFF_MS: i64 = 2_000;
const MAX_BACKOFF_MS: i64 = 10 * 60_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const FAILURE_DAY_MS: i64 = 24 * 60 * 60 * 1_000;

#[cfg(test)]
type NowFn = Arc<dyn Fn() -> i64 + Send + Sync>;
#[cfg(test)]
type RenewFn =
    Arc<dyn Fn(Value) -> Pin<Box<dyn Future<Output = Result<Option<Value>>> + Send>> + Send + Sync>;

#[derive(Clone)]
pub struct Syncer {
    store: Store,
    state: Arc<Mutex<State>>,
    operation: Arc<Mutex<()>>,
    snapshot_lock: Arc<Mutex<()>>,
    queue: Arc<Queue>,
    api_url: String,
    /// Always `SHARING`, except in tests of the upload path that waits for the next version.
    sharing: bool,
    flush_rows: i64,
    base_backoff_ms: i64,
    max_backoff_ms: i64,
    #[cfg(test)]
    now_fn: NowFn,
    #[cfg(test)]
    renew_fn: Option<RenewFn>,
}

struct Queue {
    tail: std::sync::Mutex<oneshot::Receiver<()>>,
}

impl Default for Queue {
    fn default() -> Self {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(());
        Self {
            tail: std::sync::Mutex::new(rx),
        }
    }
}

struct Ticket {
    prev: oneshot::Receiver<()>,
    done: Option<oneshot::Sender<()>>,
}

impl Drop for Ticket {
    fn drop(&mut self) {
        if let Some(done) = self.done.take() {
            let _ = done.send(());
        }
    }
}

#[derive(Default)]
struct State {
    recent: BTreeMap<String, Value>,
    /// The stored failures are in `recent`, which happens once in the life of the daemon.
    restored: bool,
    loaded: bool,
    last_user: Option<String>,
    last_notice: Option<f64>,
    last_share: bool,
    blocked: bool,
    backoff_count: u32,
    backoff_until: i64,
    last_upload_ms: Option<i64>,
    last_error: Option<String>,
    stopped: bool,
}

struct SharingSnapshot {
    session: Option<Value>,
    user: Option<String>,
    share: bool,
}

enum ApiResult {
    Ok {
        status: StatusCode,
        body: Option<Value>,
    },
    NotFound,
    Invalid(u16),
    SharingDisabled,
    AuthFailed,
    Retry,
}

impl Syncer {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            state: Default::default(),
            operation: Default::default(),
            snapshot_lock: Default::default(),
            queue: Default::default(),
            api_url: SUPABASE_URL.trim_end_matches('/').to_owned(),
            sharing: SHARING,
            flush_rows: FLUSH_ROWS,
            base_backoff_ms: BASE_BACKOFF_MS,
            max_backoff_ms: MAX_BACKOFF_MS,
            #[cfg(test)]
            now_fn: Arc::new(crate::now_ms),
            #[cfg(test)]
            renew_fn: None,
        }
    }

    #[cfg(test)]
    fn with_test_opts(
        store: Store,
        api_url: impl Into<String>,
        flush_rows: i64,
        base_backoff_ms: i64,
        max_backoff_ms: i64,
        now_fn: NowFn,
        renew_fn: Option<RenewFn>,
    ) -> Self {
        Self {
            store,
            state: Default::default(),
            operation: Default::default(),
            snapshot_lock: Default::default(),
            queue: Default::default(),
            api_url: api_url.into().trim_end_matches('/').to_owned(),
            sharing: true,
            flush_rows: flush_rows.clamp(1, FLUSH_ROWS),
            base_backoff_ms,
            max_backoff_ms,
            now_fn,
            renew_fn,
        }
    }

    fn now(&self) -> i64 {
        #[cfg(test)]
        {
            (self.now_fn)()
        }
        #[cfg(not(test))]
        {
            crate::now_ms()
        }
    }

    async fn renew_session(&self, session: &Value) -> Result<Option<Value>> {
        #[cfg(test)]
        if let Some(renew) = &self.renew_fn {
            return renew(session.clone()).await;
        }
        let _ = session;
        account::renew_session(i64::MAX).await
    }

    fn enqueue_ticket(&self) -> Ticket {
        let (tx, rx) = oneshot::channel();
        let prev = {
            let mut tail = self.queue.tail.lock().expect("sync queue lock poisoned");
            std::mem::replace(&mut *tail, rx)
        };
        Ticket {
            prev,
            done: Some(tx),
        }
    }

    async fn enter_operation(&self, ticket: &mut Ticket) -> MutexGuard<'_, ()> {
        let _ = (&mut ticket.prev).await;
        self.operation.lock().await
    }

    async fn run_serialized<T, F, Fut>(&self, work: F) -> T
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = T>,
    {
        let mut ticket = self.enqueue_ticket();
        let _operation = self.enter_operation(&mut ticket).await;
        work().await
    }

    fn spawn_flush(&self) {
        let syncer = self.clone();
        let mut ticket = self.enqueue_ticket();
        tokio::spawn(async move {
            let _operation = syncer.enter_operation(&mut ticket).await;
            let _ = syncer.flush_outbox_locked(REQUEST_TIMEOUT, false).await;
        });
    }

    pub async fn failures(&self) -> Vec<Value> {
        self.run_serialized(|| async {
            self.sharing_snapshot().await;
            let now = self.now();
            let cutoff = failure_cutoff(now);
            let mut state = self.state.lock().await;
            state.recent.retain(|_, failure| {
                let at = failure.get("at").and_then(json_i64).unwrap_or(i64::MAX);
                let quota_until = failure
                    .get("quotaUntil")
                    .or_else(|| failure.get("quota_until"))
                    .and_then(json_i64)
                    .unwrap_or(0);
                at >= cutoff || quota_until > now
            });
            state.recent.values().cloned().collect()
        })
        .await
    }

    #[cfg(test)]
    pub(crate) async fn pause_snapshots(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.snapshot_lock.lock().await
    }

    pub async fn note_failure(&self, failure: Value, id: &str) {
        self.sharing_snapshot().await;
        // Held until the record is stored, so of two reports the same one wins here and on disk.
        let _snapshot_guard = self.snapshot_lock.lock().await;
        let user = {
            let mut state = self.state.lock().await;
            state.recent.insert(id.to_owned(), failure.clone());
            if state.recent.len() > KEPT_FAILURES {
                let last = |f: &Value| f["at"].as_i64().max(f["quotaUntil"].as_i64());
                let oldest = state.recent.iter().min_by_key(|(_, f)| last(f));
                let oldest = oldest.map(|(id, _)| id.clone());
                oldest.and_then(|id| state.recent.remove(&id));
            }
            state.last_user.clone()
        };
        let now = self.now();
        let saved = self
            .store
            .save_failure(user, id.to_owned(), failure, failure_cutoff(now), now)
            .await;
        if let Err(error) = saved {
            eprintln!("fern: could not store a failure, so a restart forgets it: {error}");
        }
    }

    pub async fn counts(&self) -> Value {
        let failures = self.failures().await;
        let mut workers = BTreeMap::<String, u64>::new();
        let mut drivers = BTreeMap::<String, u64>::new();
        for failure in &failures {
            let Some(model) = failure.get("model").and_then(Value::as_str) else {
                continue;
            };
            let counts = match failure.get("blame").and_then(Value::as_str) {
                Some("worker") => &mut workers,
                Some("orchestrator") => &mut drivers,
                _ => continue,
            };
            *counts.entry(model.to_owned()).or_default() += 1;
        }
        let mut worker_value = Map::new();
        for (model, count) in workers {
            worker_value.insert(model, json!(count));
        }
        let mut driver_value = Map::new();
        for (model, count) in drivers {
            driver_value.insert(model, json!(count));
        }
        let now = self.now();
        let days = (now.saturating_sub(failure_cutoff(now))) as f64 / FAILURE_DAY_MS as f64;
        json!({ "days": days, "workers": worker_value, "drivers": driver_value })
    }

    pub async fn sharing_user(&self) -> Option<String> {
        let snapshot = self.sharing_snapshot().await;
        let blocked = self.state.lock().await.blocked;
        if snapshot.share && !blocked {
            snapshot.user
        } else {
            None
        }
    }

    pub async fn queue_failure(&self, record: Value, user: &str) -> Result<bool> {
        let snapshot = self.sharing_snapshot().await;
        let blocked = self.state.lock().await.blocked;
        if snapshot.user.as_deref() != Some(user) || !snapshot.share || blocked {
            return Ok(false);
        }
        let Some(id) = record.get("id").and_then(Value::as_str) else {
            return Ok(false);
        };
        self.store
            .enqueue_outbox(user, id, &serde_json::to_string(&record)?, self.now())
            .await?;
        if !self.state.lock().await.stopped {
            self.spawn_flush();
        }
        Ok(true)
    }

    pub async fn pull(&self) -> Result<Value> {
        self.run_serialized(|| async {
            self.sharing_snapshot().await;
            let preferences = match self.pull_preferences_locked().await {
                Ok(changed) => changed,
                Err(error) => {
                    eprintln!("fern: could not sync preferences: {error}");
                    false
                }
            };
            let failures = {
                let state = self.state.lock().await;
                if state.loaded {
                    0
                } else {
                    drop(state);
                    self.load_failures_locked().await.unwrap_or(0)
                }
            };
            Ok(json!({ "preferences": preferences, "failures": failures }))
        })
        .await
    }

    /// Deletes the reports an earlier version left waiting, for every account on this computer.
    pub async fn drop_reports(&self) {
        if !self.sharing
            && let Err(error) = self.store.drop_outbox().await
        {
            eprintln!("fern: could not delete waiting failure reports: {error}");
        }
    }

    pub async fn flush(&self) -> Result<()> {
        self.run_serialized(|| self.flush_outbox_locked(REQUEST_TIMEOUT, false))
            .await
    }

    pub async fn status(&self) -> Result<Value> {
        let snapshot = self.sharing_snapshot().await;
        let (blocked, last_upload_ms, last_error) = {
            let state = self.state.lock().await;
            (
                state.blocked,
                state.last_upload_ms,
                state.last_error.clone(),
            )
        };
        let waiting = match snapshot.user {
            Some(user) => self.store.outbox_count(&user).await?,
            None => 0,
        };
        let db_bytes = self.store.db_size().await?;
        Ok(json!({
            "share_failures": snapshot.share,
            "blocked": blocked,
            "last_upload_ms": last_upload_ms,
            "waiting": waiting,
            "db_bytes": db_bytes,
            "last_error": last_error,
        }))
    }

    pub async fn stop(&self) -> Result<()> {
        {
            let mut state = self.state.lock().await;
            if state.stopped {
                return Ok(());
            }
            state.stopped = true;
        }
        self.run_serialized(|| self.flush_outbox_locked(SHUTDOWN_TIMEOUT, true))
            .await
    }

    async fn sharing_snapshot(&self) -> SharingSnapshot {
        // Keep session and pref reads serialized so concurrent updates never revert last_user.
        let _snapshot_guard = self.snapshot_lock.lock().await;
        let session = account::load_session().await.ok().flatten();
        let pref = account::load_pref(false).await.ok().flatten();
        let user = session
            .as_ref()
            .and_then(|session| session.get("user_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let notice = session.as_ref().and_then(session_notice);
        let share = self.sharing
            && user.is_some()
            && notice == Some(NOTICE_VERSION as f64)
            && pref
                .as_ref()
                .and_then(|pref| pref.get("share_failures"))
                .and_then(Value::as_bool)
                == Some(true);

        let mut state = self.state.lock().await;
        let changed =
            user != state.last_user || notice != state.last_notice || share != state.last_share;
        if changed {
            state.blocked = false;
            if user != state.last_user {
                state.recent.clear();
                state.restored = false;
                state.loaded = false;
                state.backoff_count = 0;
                state.backoff_until = 0;
                state.last_error = None;
                state.last_upload_ms = None;
            }
        }
        state.last_user.clone_from(&user);
        state.last_notice = notice;
        state.last_share = share;
        let restored = state.restored;
        drop(state);
        if !restored {
            self.restore_failures(user.clone()).await;
        }
        SharingSnapshot {
            session,
            user,
            share,
        }
    }

    /// Loads what an earlier daemon stored for this account. The caller holds `snapshot_lock`.
    async fn restore_failures(&self, user: Option<String>) {
        let now = self.now();
        let stored = self.store.failures(user, failure_cutoff(now), now).await;
        match stored {
            Ok(stored) => {
                let mut state = self.state.lock().await;
                for (id, failure) in stored {
                    // After a failed read, this daemon can know a later report of the same failure.
                    state.recent.entry(id).or_insert(failure);
                }
                state.restored = true;
            }
            Err(error) => eprintln!("fern: could not read the stored failures: {error}"),
        }
    }

    async fn pull_preferences_locked(&self) -> Result<bool> {
        let Some(session) = account::load_session().await? else {
            return Ok(false);
        };
        if !has_current_notice(&session) || self.in_backoff().await {
            return Ok(false);
        }
        let result = self
            .api_request(
                &session,
                Method::GET,
                "/v1/preferences",
                None,
                REQUEST_TIMEOUT,
            )
            .await?;
        let ApiResult::Ok {
            body: Some(body), ..
        } = result
        else {
            return Ok(false);
        };
        let Some(updated_at) = body.get("updated_at").and_then(Value::as_str) else {
            eprintln!("fern: could not sync preferences: server returned malformed preferences.");
            return Ok(false);
        };
        let Ok(updated_at) = DateTime::parse_from_rfc3339(updated_at) else {
            eprintln!("fern: could not sync preferences: server returned malformed preferences.");
            return Ok(false);
        };
        let updated_ms = updated_at.timestamp_millis();
        let Some(document) = body.get("document") else {
            eprintln!("fern: could not sync preferences: server returned malformed preferences.");
            return Ok(false);
        };
        let mut document = match account::parse_pref(document) {
            Ok(doc) => doc,
            Err(error) => {
                eprintln!("fern: could not sync preferences: {error}");
                return Ok(false);
            }
        };
        if !self.same_active_session(&session).await {
            return Ok(false);
        }
        if !remote_pref_is_newer(updated_ms).await? {
            return Ok(false);
        }
        // A computer without a default can still change the sharing preference.
        if document["harness"].is_null()
            && let Some(local) = account::load_pref(false).await?
        {
            document["harness"] = local["harness"].clone();
            document["model"] = local["model"].clone();
        }
        account::save_pref(&document).await?;
        set_pref_modified_ms(updated_ms).await?;
        Ok(true)
    }

    async fn load_failures_locked(&self) -> Result<usize> {
        if !self.sharing {
            return Ok(0);
        }
        let Some(session) = account::load_session().await? else {
            return Ok(0);
        };
        if !has_current_notice(&session) || self.in_backoff().await {
            return Ok(0);
        }
        let since = DateTime::from_timestamp_millis(failure_cutoff(self.now()))
            .ok_or_else(|| anyhow!("failure cutoff is outside the supported date range"))?
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let path = format!(
            "/v1/failures?since={}",
            url::form_urlencoded::byte_serialize(since.as_bytes()).collect::<String>()
        );
        let result = self
            .api_request(&session, Method::GET, &path, None, REQUEST_TIMEOUT)
            .await?;
        let ApiResult::Ok {
            body: Some(body), ..
        } = result
        else {
            return Ok(0);
        };
        let Some(rows) = body.get("failures").and_then(Value::as_array) else {
            return Ok(0);
        };
        if !self.same_active_session(&session).await {
            return Ok(0);
        }

        let mut state = self.state.lock().await;
        let loaded = map_failure_rows(rows, &mut state.recent);
        state.loaded = true;
        Ok(loaded)
    }

    async fn flush_outbox_locked(&self, timeout: Duration, shutdown: bool) -> Result<()> {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut batch = self.flush_rows;
        loop {
            if !shutdown && self.state.lock().await.stopped {
                return Ok(());
            }
            let snapshot = self.sharing_snapshot().await;
            let Some(session) = snapshot.session else {
                return Ok(());
            };
            let Some(user) = snapshot.user else {
                return Ok(());
            };
            let blocked = self.state.lock().await.blocked;
            if !snapshot.share || blocked {
                self.store.clear_outbox(&user, i64::MAX).await?;
                return Ok(());
            }
            if self.in_backoff().await {
                return Ok(());
            }
            let rows = self.store.outbox_batch(&user, batch).await?;
            if rows.is_empty() {
                return Ok(());
            }
            let body = format!(
                "[{}]",
                rows.iter()
                    .map(|(_, payload)| payload.as_str())
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let remaining = if shutdown {
                deadline.saturating_duration_since(tokio::time::Instant::now())
            } else {
                timeout
            };
            if remaining.is_zero() {
                return Ok(());
            }
            match self
                .api_request(
                    &session,
                    Method::POST,
                    "/v1/failures",
                    Some(body),
                    remaining,
                )
                .await?
            {
                ApiResult::Ok { status, body } => {
                    if status != StatusCode::ACCEPTED
                        || body
                            .as_ref()
                            .and_then(|body| body.get("accepted"))
                            .and_then(Value::as_f64)
                            .is_none()
                    {
                        self.record_backoff("Missing failure acknowledgement").await;
                        return Ok(());
                    }
                    self.state.lock().await.last_upload_ms = Some(self.now());
                }
                ApiResult::Invalid(_) if rows.len() > 1 => {
                    batch = (rows.len() / 2).max(1) as i64;
                    continue;
                }
                ApiResult::Invalid(status) => {
                    eprintln!("fern: dropped invalid failure ({status})");
                }
                ApiResult::NotFound
                | ApiResult::SharingDisabled
                | ApiResult::AuthFailed
                | ApiResult::Retry => return Ok(()),
            }
            if let Some((through, _)) = rows.last() {
                self.store.clear_outbox(&user, *through).await?;
            }
            batch = self.flush_rows;
        }
    }

    async fn api_request(
        &self,
        session: &Value,
        method: Method,
        path: &str,
        body: Option<String>,
        timeout: Duration,
    ) -> Result<ApiResult> {
        let user = session_user(session).unwrap_or_default().to_owned();
        let token =
            session_token(session).ok_or_else(|| anyhow!("session is missing an access token"))?;
        let response = match send_http(
            &self.api_url,
            &token,
            method.clone(),
            path,
            body.as_deref(),
            timeout,
        )
        .await
        {
            Ok(response) => response,
            Err(error) => {
                self.record_backoff(&error.to_string()).await;
                return Ok(ApiResult::Retry);
            }
        };
        if response.status() == StatusCode::UNAUTHORIZED {
            let renewed = self
                .renew_session(session)
                .await
                .unwrap_or_else(|_| Some(session.clone()));
            let Some(renewed) = renewed else {
                self.state.lock().await.last_error = Some("sign-in expired".to_owned());
                return Ok(ApiResult::AuthFailed);
            };
            if session_user(&renewed) != Some(user.as_str()) {
                return Ok(ApiResult::AuthFailed);
            }
            let Some(renewed_token) = session_token(&renewed) else {
                return Ok(ApiResult::AuthFailed);
            };
            if renewed_token == token {
                self.record_backoff("unauthorized (401)").await;
                return Ok(ApiResult::Retry);
            }
            let response = match send_http(
                &self.api_url,
                &renewed_token,
                method,
                path,
                body.as_deref(),
                timeout,
            )
            .await
            {
                Ok(response) => response,
                Err(error) => {
                    self.record_backoff(&error.to_string()).await;
                    return Ok(ApiResult::Retry);
                }
            };
            if response.status() == StatusCode::UNAUTHORIZED {
                self.record_backoff("unauthorized (401)").await;
                return Ok(ApiResult::Retry);
            }
            return self.classify_response(response, &user).await;
        }
        self.classify_response(response, &user).await
    }

    async fn classify_response(&self, response: Response, user: &str) -> Result<ApiResult> {
        let status = response.status();
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let body = response.json::<Value>().await.ok();
        if status.is_success() {
            let mut state = self.state.lock().await;
            state.backoff_count = 0;
            state.backoff_until = 0;
            state.last_error = None;
            return Ok(ApiResult::Ok { status, body });
        }
        if status == StatusCode::FORBIDDEN {
            if body
                .as_ref()
                .and_then(|body| body.get("error"))
                .and_then(Value::as_str)
                == Some("sharing_disabled")
                || body.as_ref().is_none_or(Value::is_null)
            {
                {
                    let mut state = self.state.lock().await;
                    state.blocked = true;
                    state.last_error = Some("failure sharing disabled (403)".to_owned());
                }
                self.store.clear_outbox(user, i64::MAX).await?;
                return Ok(ApiResult::SharingDisabled);
            }
            self.state.lock().await.last_error = Some("forbidden (403)".to_owned());
            return Ok(ApiResult::Invalid(status.as_u16()));
        }
        if status == StatusCode::TOO_MANY_REQUESTS {
            let now = self.now();
            if let Some(wait_ms) = retry_after
                .as_deref()
                .and_then(|value| parse_retry_after(value, now))
            {
                let mut state = self.state.lock().await;
                state.backoff_until = now.saturating_add(wait_ms);
                state.last_error = Some(format!(
                    "rate limited (429), retry after {}s",
                    (wait_ms.saturating_add(999) / 1_000).max(1)
                ));
            } else {
                self.record_backoff("rate limited (429)").await;
            }
            return Ok(ApiResult::Retry);
        }
        if status.is_server_error() {
            self.record_backoff(&format!("server error ({})", status.as_u16()))
                .await;
            return Ok(ApiResult::Retry);
        }
        if status == StatusCode::NOT_FOUND {
            return Ok(ApiResult::NotFound);
        }
        self.state.lock().await.last_error = Some(format!("invalid request ({})", status.as_u16()));
        Ok(ApiResult::Invalid(status.as_u16()))
    }

    async fn same_active_session(&self, session: &Value) -> bool {
        let current = self.sharing_snapshot().await;
        current.user.as_deref() == session_user(session)
            && current.session.as_ref().is_some_and(has_current_notice)
    }

    async fn in_backoff(&self) -> bool {
        self.state.lock().await.backoff_until > self.now()
    }

    async fn record_backoff(&self, error: &str) {
        let mut state = self.state.lock().await;
        state.backoff_count = state.backoff_count.saturating_add(1);
        let shift = state.backoff_count.saturating_sub(1).min(62);
        let delay = self
            .base_backoff_ms
            .saturating_mul(1_i64.checked_shl(shift).unwrap_or(i64::MAX))
            .min(self.max_backoff_ms);
        state.backoff_until = self.now().saturating_add(delay);
        state.last_error = Some(error.to_owned());
    }
}

async fn send_http(
    api_url: &str,
    token: &str,
    method: Method,
    path: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<Response> {
    let request = build_http_request(crate::client(), api_url, token, method, path, body, timeout)?;
    Ok(crate::client().execute(request).await?)
}

fn build_http_request(
    client: &reqwest::Client,
    api_url: &str,
    token: &str,
    method: Method,
    path: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<reqwest::Request> {
    let mut request = client
        .request(method, format!("{api_url}/functions/v1/api{path}"))
        .bearer_auth(token)
        .timeout(timeout);
    if let Some(body) = body {
        request = request
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.to_owned());
    }
    Ok(request.build()?)
}

fn session_user(session: &Value) -> Option<&str> {
    session.get("user_id").and_then(Value::as_str)
}

fn session_token(session: &Value) -> Option<String> {
    session
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn session_notice(session: &Value) -> Option<f64> {
    session
        .get("notice_version")
        .and_then(Value::as_f64)
        .filter(|version| version.is_finite())
}

fn has_current_notice(session: &Value) -> bool {
    session_notice(session) == Some(NOTICE_VERSION as f64)
}

fn json_i64(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value
            .as_f64()
            .filter(|n| n.is_finite() && *n >= i64::MIN as f64 && *n <= i64::MAX as f64)
            .map(|n| n.trunc() as i64)
    })
}

fn map_failure_rows(rows: &[Value], recent: &mut BTreeMap<String, Value>) -> usize {
    let mut loaded = 0;
    for row in rows {
        let Some(id) = row.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(failure) = to_router_failure(row) else {
            continue;
        };
        if !recent.contains_key(id) {
            recent.insert(id.to_owned(), failure);
            loaded += 1;
        }
    }
    loaded
}

fn parse_retry_after(header: &str, now: i64) -> Option<i64> {
    let trimmed = header.trim();
    let numeric = if let Some((whole, fraction)) = trimmed.split_once('.') {
        !whole.is_empty()
            && whole.bytes().all(|byte| byte.is_ascii_digit())
            && !fraction.is_empty()
            && fraction.bytes().all(|byte| byte.is_ascii_digit())
    } else {
        !trimmed.is_empty() && trimmed.bytes().all(|byte| byte.is_ascii_digit())
    };
    if numeric {
        let seconds = trimmed.parse::<f64>().ok()?;
        if seconds.is_finite() && seconds >= 0.0 {
            return Some((seconds * 1_000.0).ceil().min(i64::MAX as f64) as i64);
        }
        return None;
    }
    let at = DateTime::parse_from_rfc2822(trimmed)
        .ok()?
        .timestamp_millis();
    Some(at.saturating_sub(now).max(0))
}

pub(crate) async fn remote_pref_is_newer(updated_ms: i64) -> Result<bool> {
    let path = crate::config_dir().join("preferences.json");
    match tokio::fs::metadata(path).await {
        Ok(metadata) => {
            let modified = metadata.modified()?;
            Ok(system_time_ms(modified) < updated_ms)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error.into()),
    }
}

async fn set_pref_modified_ms(updated_ms: i64) -> Result<()> {
    let path = crate::config_dir().join("preferences.json");
    let modified = system_time_from_ms(updated_ms);
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        let file = std::fs::OpenOptions::new().write(true).open(path)?;
        file.set_times(
            std::fs::FileTimes::new()
                .set_accessed(modified)
                .set_modified(modified),
        )
    })
    .await??;
    Ok(())
}

fn system_time_ms(time: std::time::SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_millis().min(i64::MAX as u128) as i64,
        Err(error) => -(error.duration().as_millis().min(i64::MAX as u128) as i64),
    }
}

fn system_time_from_ms(milliseconds: i64) -> std::time::SystemTime {
    if milliseconds >= 0 {
        UNIX_EPOCH + Duration::from_millis(milliseconds as u64)
    } else {
        UNIX_EPOCH - Duration::from_millis(milliseconds.unsigned_abs())
    }
}

#[cfg(test)]
mod tests;
