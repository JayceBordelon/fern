use std::collections::BTreeMap;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{Result, anyhow};
use chrono::DateTime;
use reqwest::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

use crate::account::{self, NOTICE_VERSION, SUPABASE_URL};
use crate::failures::to_router_failure;
use crate::router::failure_cutoff;
use crate::store::Store;

const FLUSH_ROWS: i64 = 100;
const BASE_BACKOFF_MS: i64 = 2_000;
const MAX_BACKOFF_MS: i64 = 10 * 60_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const FAILURE_DAY_MS: i64 = 24 * 60 * 60 * 1_000;

#[derive(Clone)]
pub struct Syncer {
    store: Store,
    state: std::sync::Arc<Mutex<State>>,
    operation: std::sync::Arc<Mutex<()>>,
    api_url: String,
}

#[derive(Default)]
struct State {
    recent: BTreeMap<String, Value>,
    loaded: bool,
    last_user: Option<String>,
    last_notice: Option<i64>,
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
    Invalid,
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
            api_url: SUPABASE_URL.trim_end_matches('/').to_owned(),
        }
    }

    pub async fn failures(&self) -> Vec<Value> {
        let _operation = self.operation.lock().await;
        self.sharing_snapshot().await;
        let now = crate::now_ms();
        let cutoff = failure_cutoff(now);
        let mut state = self.state.lock().await;
        state.recent.retain(|_, failure| {
            let at = failure
                .get("at")
                .and_then(Value::as_i64)
                .unwrap_or(i64::MAX);
            let quota_until = failure
                .get("quotaUntil")
                .or_else(|| failure.get("quota_until"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            at >= cutoff || quota_until > now
        });
        state.recent.values().cloned().collect()
    }

    pub async fn note_failure(&self, failure: Value, id: &str) {
        self.sharing_snapshot().await;
        self.state
            .lock()
            .await
            .recent
            .insert(id.to_owned(), failure);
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
        let now = crate::now_ms();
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
            .enqueue_outbox(user, id, &serde_json::to_string(&record)?, crate::now_ms())
            .await?;
        Ok(true)
    }

    pub async fn pull(&self) -> Result<Value> {
        let _operation = self.operation.lock().await;
        self.sharing_snapshot().await;
        let preferences = self.pull_preferences_locked().await.unwrap_or(false);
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
    }

    pub async fn flush(&self) -> Result<()> {
        let _operation = self.operation.lock().await;
        self.flush_outbox_locked(REQUEST_TIMEOUT, false).await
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
        let _operation = self.operation.lock().await;
        self.flush_outbox_locked(SHUTDOWN_TIMEOUT, true).await
    }

    async fn sharing_snapshot(&self) -> SharingSnapshot {
        let session = account::load_session().await.ok().flatten();
        let pref = account::load_pref(false).await.ok().flatten();
        let user = session
            .as_ref()
            .and_then(|session| session.get("user_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let notice = session
            .as_ref()
            .and_then(|session| session.get("notice_version"))
            .and_then(Value::as_i64);
        let share = user.is_some()
            && notice == Some(NOTICE_VERSION)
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
        SharingSnapshot {
            session,
            user,
            share,
        }
    }

    async fn pull_preferences_locked(&self) -> Result<bool> {
        let Some(session) = account::load_session().await? else {
            return Ok(false);
        };
        if session.get("notice_version").and_then(Value::as_i64) != Some(NOTICE_VERSION)
            || self.in_backoff().await
        {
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
            return Ok(false);
        };
        let Ok(updated_at) = DateTime::parse_from_rfc3339(updated_at) else {
            return Ok(false);
        };
        let updated_ms = updated_at.timestamp_millis();
        let Some(document) = body.get("document") else {
            return Ok(false);
        };
        let Ok(document) = account::parse_pref(document) else {
            return Ok(false);
        };
        if self.current_user().await.as_deref() != session_user(&session) {
            return Ok(false);
        }
        if !remote_pref_is_newer(updated_ms).await? {
            return Ok(false);
        }
        account::save_pref(&document).await?;
        set_pref_modified_ms(updated_ms).await?;
        Ok(true)
    }

    async fn load_failures_locked(&self) -> Result<usize> {
        let Some(session) = account::load_session().await? else {
            return Ok(0);
        };
        if session.get("notice_version").and_then(Value::as_i64) != Some(NOTICE_VERSION)
            || self.in_backoff().await
        {
            return Ok(0);
        }
        let since = chrono::DateTime::from_timestamp_millis(failure_cutoff(crate::now_ms()))
            .ok_or_else(|| anyhow!("failure cutoff is outside the supported date range"))?
            .to_rfc3339();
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
        if self.current_user().await.as_deref() != session_user(&session) {
            return Ok(0);
        }

        let mut state = self.state.lock().await;
        let loaded = map_failure_rows(rows, &mut state.recent);
        state.loaded = true;
        Ok(loaded)
    }

    async fn flush_outbox_locked(&self, timeout: Duration, shutdown: bool) -> Result<()> {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut batch = FLUSH_ROWS;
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
                    self.state.lock().await.last_upload_ms = Some(crate::now_ms());
                }
                ApiResult::Invalid if rows.len() > 1 => {
                    batch = (rows.len() / 2).max(1) as i64;
                    continue;
                }
                ApiResult::Invalid => {}
                ApiResult::NotFound
                | ApiResult::SharingDisabled
                | ApiResult::AuthFailed
                | ApiResult::Retry => return Ok(()),
            }
            if let Some((through, _)) = rows.last() {
                self.store.clear_outbox(&user, *through).await?;
            }
            batch = FLUSH_ROWS;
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
            let renewed = account::renew_session(i64::MAX)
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
            return Ok(ApiResult::Invalid);
        }
        if status == StatusCode::TOO_MANY_REQUESTS {
            if let Some(wait_ms) = retry_after
                .as_deref()
                .and_then(|value| parse_retry_after(value, crate::now_ms()))
            {
                let mut state = self.state.lock().await;
                state.backoff_until = crate::now_ms().saturating_add(wait_ms);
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
        Ok(ApiResult::Invalid)
    }

    async fn current_user(&self) -> Option<String> {
        self.sharing_snapshot().await.user
    }

    async fn in_backoff(&self) -> bool {
        self.state.lock().await.backoff_until > crate::now_ms()
    }

    async fn record_backoff(&self, error: &str) {
        let mut state = self.state.lock().await;
        state.backoff_count = state.backoff_count.saturating_add(1);
        let shift = state.backoff_count.saturating_sub(1).min(62);
        let delay = BASE_BACKOFF_MS
            .saturating_mul(1_i64.checked_shl(shift).unwrap_or(i64::MAX))
            .min(MAX_BACKOFF_MS);
        state.backoff_until = crate::now_ms().saturating_add(delay);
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

async fn remote_pref_is_newer(updated_ms: i64) -> Result<bool> {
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
mod tests {
    use super::*;

    #[test]
    fn retry_after_accepts_seconds_and_http_dates() {
        assert_eq!(parse_retry_after("1.25", 10_000), Some(1_250));
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT", 1_445_412_478_500),
            Some(1_500)
        );
        assert_eq!(parse_retry_after("-2", 10_000), None);
        assert_eq!(parse_retry_after("later", 10_000), None);
    }

    #[test]
    fn invalid_failure_rows_do_not_hide_valid_rows() {
        let rows = vec![
            json!({ "id": "good", "task_type": "implement", "occurred_at": "2026-01-01T00:00:00Z", "blame": "worker", "model": "m" }),
            json!({ "id": 4, "task_type": "implement", "occurred_at": "2026-01-01T00:00:00Z", "blame": "worker", "model": "m" }),
            json!({ "id": "bad", "task_type": "invalid", "occurred_at": "2026-01-01T00:00:00Z", "blame": "worker", "model": "m" }),
            Value::Null,
        ];
        let mut recent = BTreeMap::new();
        assert_eq!(map_failure_rows(&rows, &mut recent), 1);
        assert!(recent.contains_key("good"));
        assert_eq!(recent.len(), 1);
    }

    #[test]
    fn local_api_fixture_sends_only_the_bearer_token() {
        let request = build_http_request(
            crate::client(),
            "http://127.0.0.1:4318",
            "fixture-token",
            Method::POST,
            "/v1/failures",
            Some("[{\"id\":\"fixture\"}]"),
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(
            request.url().as_str(),
            "http://127.0.0.1:4318/functions/v1/api/v1/failures"
        );
        assert_eq!(request.method(), Method::POST);
        assert_eq!(
            request.headers()[reqwest::header::AUTHORIZATION],
            "Bearer fixture-token"
        );
        assert_eq!(
            request.headers()[reqwest::header::CONTENT_TYPE],
            "application/json"
        );
        assert!(!request.headers().contains_key("apikey"));
        assert_eq!(
            request.body().and_then(reqwest::Body::as_bytes),
            Some(b"[{\"id\":\"fixture\"}]".as_slice())
        );
    }
}
