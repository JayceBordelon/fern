use super::*;
use axum::body::Bytes;
use axum::extract::{Query, State as AxumState};
use axum::http::{HeaderMap, StatusCode as AxumStatus};
use axum::response::{IntoResponse, Response as AxumResponse};
use axum::routing::{get, post};
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc as StdArc, Mutex as StdMutex};
use tokio::net::TcpListener;
use tokio::sync::Notify;

use crate::failures::{catalog_model_id, failure_uuid};
use crate::router::Facts;

const TEST_NOW: i64 = 1_797_700_000_000;

struct ConfigGuard;

impl ConfigGuard {
    fn clean() -> Self {
        remove_test_files();
        Self
    }
}

impl Drop for ConfigGuard {
    fn drop(&mut self) {
        remove_test_files();
    }
}

fn remove_test_files() {
    let dir = crate::config_dir();
    for name in ["session.json", "preferences.json", "session.json.tmp"] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(dir.join("session.json.lock"));
}

fn write_session_value(session: &Value) {
    let dir = crate::config_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("session.json");
    let mut bytes = serde_json::to_vec_pretty(session).unwrap();
    bytes.push(b'\n');
    std::fs::write(&path, bytes).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

fn write_session(user_id: &str, token: &str, notice_version: Option<Value>) {
    let mut session = json!({
        "access_token": token,
        "refresh_token": "rt1",
        "expires_at": (TEST_NOW / 1_000) + 3_600,
        "user_id": user_id,
        "email": "person@example.invalid",
    });
    if let Some(notice) = notice_version {
        session["notice_version"] = notice;
    }
    write_session_value(&session);
}

async fn write_pref(share_failures: bool, harness: Option<&str>, model: Option<&str>) {
    account::save_pref(&json!({
        "version": 2,
        "harness": harness,
        "model": model,
        "share_failures": share_failures,
    }))
    .await
    .unwrap();
}

fn sample_failure(id: &str, occurred_at: &str) -> Value {
    json!({
        "id": id,
        "occurred_at": occurred_at,
        "harness": "claude",
        "harness_version": "2.1.352",
        "model": "claude-haiku-5-5",
        "effort": "low",
        "role": "quick-lookup",
        "task": "Look up the port",
        "task_type": "quick",
        "prompt": "H4sIAAAAAAAAA8vJz89WKMnPS8kHAHx4q5gKAAAA",
        "doing": [{ "kind": "tool", "ms": 50, "tool": "Read", "outcome": "ok" }],
        "blame": "worker",
        "detected_by": "follow_up",
        "kind": "incomplete",
        "explanation": "missed OTLP port",
        "repo": null,
        "base_sha": null,
        "head_sha": null,
        "output": "H4sIAAAAAAAAAyvILyoBAAu8nPcFAAAA",
    })
}

fn iso_ms(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(Clone)]
struct RecordedRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    auth: Option<String>,
    has_apikey: bool,
    body: Option<Value>,
}

type OnRequest = StdArc<
    dyn Fn(&RecordedRequest) -> Pin<Box<dyn Future<Output = Option<AxumResponse>> + Send>>
        + Send
        + Sync,
>;

struct FakeApiState {
    requests: StdMutex<Vec<RecordedRequest>>,
    remote_pref: StdMutex<Option<Value>>,
    stored_failures: StdMutex<Vec<Value>>,
    seen_ids: StdMutex<BTreeSet<String>>,
    on_request: Option<OnRequest>,
}

struct FakeApi {
    url: String,
    state: StdArc<FakeApiState>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for FakeApi {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl FakeApi {
    async fn start(
        initial_pref: Option<Value>,
        initial_failures: Vec<Value>,
        on_request: Option<OnRequest>,
    ) -> Self {
        let mut seen = BTreeSet::new();
        for row in &initial_failures {
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                seen.insert(id.to_owned());
            }
        }
        let state = StdArc::new(FakeApiState {
            requests: StdMutex::new(Vec::new()),
            remote_pref: StdMutex::new(initial_pref),
            stored_failures: StdMutex::new(initial_failures),
            seen_ids: StdMutex::new(seen),
            on_request,
        });
        let app = axum::Router::new()
            .route(
                "/auth/v1/token",
                post(
                    |AxumState(state): AxumState<StdArc<FakeApiState>>,
                     headers: HeaderMap,
                     Query(query): Query<HashMap<String, String>>,
                     body: Bytes| async move {
                        handle_api(state, "POST", "/auth/v1/token", headers, query, body).await
                    },
                ),
            )
            .route(
                "/functions/v1/api/v1/preferences",
                get(
                    |AxumState(state): AxumState<StdArc<FakeApiState>>,
                     headers: HeaderMap,
                     Query(query): Query<HashMap<String, String>>,
                     body: Bytes| async move {
                        handle_api(
                            state,
                            "GET",
                            "/functions/v1/api/v1/preferences",
                            headers,
                            query,
                            body,
                        )
                        .await
                    },
                )
                .put(
                    |AxumState(state): AxumState<StdArc<FakeApiState>>,
                     headers: HeaderMap,
                     Query(query): Query<HashMap<String, String>>,
                     body: Bytes| async move {
                        handle_api(
                            state,
                            "PUT",
                            "/functions/v1/api/v1/preferences",
                            headers,
                            query,
                            body,
                        )
                        .await
                    },
                ),
            )
            .route(
                "/functions/v1/api/v1/failures",
                get(
                    |AxumState(state): AxumState<StdArc<FakeApiState>>,
                     headers: HeaderMap,
                     Query(query): Query<HashMap<String, String>>,
                     body: Bytes| async move {
                        handle_api(
                            state,
                            "GET",
                            "/functions/v1/api/v1/failures",
                            headers,
                            query,
                            body,
                        )
                        .await
                    },
                )
                .post(
                    |AxumState(state): AxumState<StdArc<FakeApiState>>,
                     headers: HeaderMap,
                     Query(query): Query<HashMap<String, String>>,
                     body: Bytes| async move {
                        handle_api(
                            state,
                            "POST",
                            "/functions/v1/api/v1/failures",
                            headers,
                            query,
                            body,
                        )
                        .await
                    },
                ),
            )
            .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            url: format!("http://{addr}"),
            state,
            handle,
        }
    }

    fn requests(&self) -> Vec<RecordedRequest> {
        self.state.requests.lock().unwrap().clone()
    }

    fn failure_requests(&self) -> Vec<RecordedRequest> {
        self.requests()
            .into_iter()
            .filter(|req| req.path.ends_with("/v1/failures"))
            .collect()
    }

    fn stored_failures(&self) -> Vec<Value> {
        self.state.stored_failures.lock().unwrap().clone()
    }
}

async fn handle_api(
    state: StdArc<FakeApiState>,
    method: &str,
    path: &str,
    headers: HeaderMap,
    query: HashMap<String, String>,
    raw_body: Bytes,
) -> AxumResponse {
    let body = if raw_body.is_empty() {
        None
    } else {
        serde_json::from_slice::<Value>(&raw_body).ok()
    };
    let entry = RecordedRequest {
        method: method.to_owned(),
        path: path.to_owned(),
        query: query.clone(),
        auth: headers
            .get(reqwest::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        has_apikey: headers.contains_key("apikey"),
        body: body.clone(),
    };
    state.requests.lock().unwrap().push(entry.clone());

    if let Some(on_request) = &state.on_request
        && let Some(custom) = on_request(&entry).await
    {
        return custom;
    }

    if path == "/auth/v1/token" {
        return (
            AxumStatus::OK,
            axum::Json(json!({
                "access_token": "at2",
                "refresh_token": "rt2",
                "expires_at": (TEST_NOW / 1_000) + 3_600,
                "user": { "id": "u1", "email": "person@example.invalid" },
            })),
        )
            .into_response();
    }

    if path == "/functions/v1/api/v1/preferences" {
        if method == "GET" {
            let guard = state.remote_pref.lock().unwrap();
            return match guard.as_ref() {
                Some(pref) => (AxumStatus::OK, axum::Json(pref.clone())).into_response(),
                None => (
                    AxumStatus::NOT_FOUND,
                    axum::Json(json!({ "error": "not_found" })),
                )
                    .into_response(),
            };
        }
        if method == "PUT" {
            let next = json!({
                "document": body.unwrap_or(Value::Null),
                "updated_at": iso_ms(TEST_NOW),
            });
            *state.remote_pref.lock().unwrap() = Some(next.clone());
            return (AxumStatus::OK, axum::Json(next)).into_response();
        }
    }

    if path == "/functions/v1/api/v1/failures" && method == "POST" {
        let Some(rows) = body.and_then(|v| v.as_array().cloned()) else {
            return (
                AxumStatus::BAD_REQUEST,
                axum::Json(json!({ "error": "invalid" })),
            )
                .into_response();
        };
        if rows.is_empty() || rows.len() > 100 {
            return (
                AxumStatus::BAD_REQUEST,
                axum::Json(json!({ "error": "invalid" })),
            )
                .into_response();
        }
        let mut seen = state.seen_ids.lock().unwrap();
        let mut stored = state.stored_failures.lock().unwrap();
        let mut accepted = 0_u64;
        for row in rows {
            let Some(id) = row.get("id").and_then(Value::as_str).map(str::to_owned) else {
                return (
                    AxumStatus::BAD_REQUEST,
                    axum::Json(json!({ "error": "invalid" })),
                )
                    .into_response();
            };
            if seen.insert(id) {
                stored.push(row);
                accepted += 1;
            }
        }
        return (
            AxumStatus::ACCEPTED,
            axum::Json(json!({ "accepted": accepted })),
        )
            .into_response();
    }

    if path == "/functions/v1/api/v1/failures" && method == "GET" {
        let since_ms = query
            .get("since")
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp_millis());
        let stored = state.stored_failures.lock().unwrap();
        let list: Vec<Value> = stored
            .iter()
            .filter(|row| {
                let Some(since) = since_ms else {
                    return true;
                };
                row.get("occurred_at")
                    .and_then(Value::as_str)
                    .and_then(|ts| DateTime::parse_from_rfc3339(ts).ok())
                    .is_some_and(|dt| dt.timestamp_millis() >= since)
            })
            .map(|row| {
                let mut copy = row.clone();
                if let Some(map) = copy.as_object_mut() {
                    map.remove("prompt");
                    map.remove("output");
                }
                copy
            })
            .collect();
        return (AxumStatus::OK, axum::Json(json!({ "failures": list }))).into_response();
    }

    (AxumStatus::NOT_FOUND, "not found").into_response()
}

fn token_refresh_fn(api_url: String) -> RenewFn {
    Arc::new(move |session: Value| {
        let api_url = api_url.clone();
        Box::pin(async move {
            let refresh_token = session
                .get("refresh_token")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let res = crate::client()
                .post(format!("{api_url}/auth/v1/token?grant_type=refresh_token"))
                .json(&json!({ "refresh_token": refresh_token }))
                .send()
                .await?;
            if res.status().is_client_error() {
                let _ = std::fs::remove_file(crate::config_dir().join("session.json"));
                return Ok(None);
            }
            let reply: Value = res.json().await?;
            let mut next = json!({
                "access_token": reply["access_token"],
                "refresh_token": reply["refresh_token"],
                "expires_at": reply["expires_at"],
                "user_id": reply["user"]["id"],
                "email": reply["user"]["email"],
            });
            if let Some(notice) = session.get("notice_version") {
                next["notice_version"] = notice.clone();
            }
            write_session_value(&next);
            Ok(Some(next))
        })
    })
}

fn test_syncer(store: Store, api_url: &str, clock: &StdArc<AtomicI64>) -> Syncer {
    let clock = clock.clone();
    Syncer::with_test_opts(
        store,
        api_url,
        FLUSH_ROWS,
        1_000,
        MAX_BACKOFF_MS,
        Arc::new(move || clock.load(Ordering::SeqCst)),
        None,
    )
}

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

#[tokio::test(flavor = "current_thread")]
async fn this_version_sends_no_reports_and_learns_from_failures_as_before() {
    let _guard = ConfigGuard::clean();
    let remote_pref = json!({
        "document": { "version": 2, "harness": "codex", "model": "gpt-6-luna", "share_failures": true },
        "updated_at": iso_ms(4_000_000_000_000),
    });
    let available = json!({ "claude": [], "codex": [] });
    let failure =
        json!({ "model": "claude-haiku-5-5", "task": "quick", "at": TEST_NOW, "blame": "worker" });
    let mut learned = Vec::new();
    for sharing in [true, account::SHARING] {
        let hosted = sample_failure(&failure_uuid("old", "w1"), &iso_ms(TEST_NOW));
        let api = FakeApi::start(Some(remote_pref.clone()), vec![hosted], None).await;
        let store = Store::open(":memory:".as_ref()).await.unwrap();
        let clock = StdArc::new(AtomicI64::new(TEST_NOW));
        let mut syncer = test_syncer(store.clone(), &api.url, &clock);
        syncer.sharing = sharing;

        // What a signed-in user of an earlier version with sharing on has on this computer.
        write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
        write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;
        let report = sample_failure(&failure_uuid("r1", "w1"), &iso_ms(TEST_NOW));
        if !sharing {
            for user in ["u1", "signed-out"] {
                store
                    .enqueue_outbox(user, "waiting", &report.to_string(), TEST_NOW)
                    .await
                    .unwrap();
            }
            syncer.drop_reports().await;
            for user in ["u1", "signed-out"] {
                assert_eq!(store.outbox_count(user).await.unwrap(), 0, "{user}");
            }
            assert_eq!(syncer.sharing_user().await, None);
            assert!(!syncer.queue_failure(report, "u1").await.unwrap());
            assert_eq!(
                syncer.pull().await.unwrap(),
                json!({ "preferences": true, "failures": 0 })
            );
        }
        syncer.note_failure(failure.clone(), "f1").await;
        learned.push((syncer.failures().await, syncer.counts().await));
        syncer.flush().await.unwrap();
        syncer.stop().await.unwrap();
        assert!(api.failure_requests().is_empty());
        store.close().await.unwrap();
    }
    assert_eq!(learned[0], learned[1]);
    assert_eq!(learned[1].0, [failure]);
    let facts = Facts::read(&available, &learned[1].0, TEST_NOW).unwrap();
    let guide = facts
        .guide(&learned[1].0, Some(&[]), &[], TEST_NOW)
        .unwrap();
    assert!(guide.contains("failed quick 0m ago"), "{guide}");
}

#[tokio::test(flavor = "current_thread")]
async fn sharing_opt_out_and_duplicate_accepted_zero_clear_outbox() {
    let _guard = ConfigGuard::clean();
    let api = FakeApi::start(None, vec![], None).await;
    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = test_syncer(store.clone(), &api.url, &clock);

    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    let rec = sample_failure(&failure_uuid("r1", "w1"), &iso_ms(TEST_NOW));

    // Missing preferences.json disables sharing.
    assert_eq!(syncer.sharing_user().await, None);
    assert!(!syncer.queue_failure(rec.clone(), "u1").await.unwrap());

    // Legacy v1 preferences default to share_failures: false.
    std::fs::write(
        crate::config_dir().join("preferences.json"),
        r#"{"harness":"claude","model":"claude-opus-5-5"}"#,
    )
    .unwrap();
    assert_eq!(syncer.sharing_user().await, None);
    assert!(!syncer.queue_failure(rec.clone(), "u1").await.unwrap());

    // Explicit opt-out disables queueing and clears pre-existing outbox rows without uploading.
    write_pref(false, Some("claude"), Some("claude-opus-5-5")).await;
    store
        .enqueue_outbox("u1", "pre-opt-out", &rec.to_string(), TEST_NOW)
        .await
        .unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    assert!(!syncer.queue_failure(rec.clone(), "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert!(api.failure_requests().is_empty());

    // Enabling share_failures uploads with bearer token only and clears on accepted > 0 and accepted: 0.
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;
    assert_eq!(syncer.sharing_user().await.as_deref(), Some("u1"));
    assert!(syncer.queue_failure(rec.clone(), "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 1);
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(syncer.status().await.unwrap()["last_upload_ms"], TEST_NOW);

    // Re-queueing the same failure id returns 202 { accepted: 0 } and still clears outbox.
    clock.store(TEST_NOW + 500, Ordering::SeqCst);
    assert!(syncer.queue_failure(rec, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(api.stored_failures().len(), 1);
    assert_eq!(
        syncer.status().await.unwrap()["last_upload_ms"],
        TEST_NOW + 500
    );
    assert!(
        api.failure_requests()
            .iter()
            .all(|req| req.auth.as_deref() == Some("Bearer at1") && !req.has_apikey)
    );

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn missing_and_stale_notice_block_sync_until_current_notice_is_accepted() {
    let _guard = ConfigGuard::clean();
    let remote_pref = json!({
        "document": {
            "version": 2,
            "harness": "codex",
            "model": "gpt-6.3-astra",
            "share_failures": true,
        },
        "updated_at": iso_ms(TEST_NOW),
    });
    let remote_failure = sample_failure(&failure_uuid("old", "w1"), &iso_ms(TEST_NOW - 10_000));
    let api = FakeApi::start(Some(remote_pref), vec![remote_failure], None).await;
    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = test_syncer(store.clone(), &api.url, &clock);

    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;
    let rec = sample_failure(&failure_uuid("r1", "w1"), &iso_ms(TEST_NOW));

    // Missing notice_version prevents sharing, pull, and upload, and clears queued rows on flush.
    write_session("u1", "at1", None);
    store
        .enqueue_outbox("u1", "queued-no-notice", &rec.to_string(), TEST_NOW)
        .await
        .unwrap();
    assert_eq!(syncer.sharing_user().await, None);
    assert!(!syncer.queue_failure(rec.clone(), "u1").await.unwrap());
    assert_eq!(
        syncer.pull().await.unwrap(),
        json!({ "preferences": false, "failures": 0 })
    );
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert!(api.requests().is_empty());
    assert_eq!(syncer.status().await.unwrap()["share_failures"], false);

    // Stale notice_version behaves identically.
    write_session("u1", "at1", Some(json!(NOTICE_VERSION - 1)));
    assert_eq!(syncer.sharing_user().await, None);
    assert_eq!(
        syncer.pull().await.unwrap(),
        json!({ "preferences": false, "failures": 0 })
    );
    assert!(api.requests().is_empty());

    // Float representation of NOTICE_VERSION matches integer notice_version.
    write_session("u1", "at1", Some(json!(NOTICE_VERSION as f64)));
    assert_eq!(syncer.sharing_user().await.as_deref(), Some("u1"));
    assert_eq!(
        syncer.pull().await.unwrap(),
        json!({ "preferences": false, "failures": 1 })
    );
    assert!(syncer.queue_failure(rec, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 2);

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn user_isolation_separates_outbox_failures_backoff_and_midflight_pulls() {
    let _guard = ConfigGuard::clean();
    let gate_entered = StdArc::new(Notify::new());
    let gate_release = StdArc::new(Notify::new());
    let gate_active = StdArc::new(AtomicUsize::new(0));
    let entered_hook = gate_entered.clone();
    let release_hook = gate_release.clone();
    let active_hook = gate_active.clone();

    let remote_pref = json!({
        "document": {
            "version": 2,
            "harness": "codex",
            "model": "gpt-6.3-astra",
            "share_failures": false,
        },
        "updated_at": iso_ms(TEST_NOW + 60_000),
    });
    let remote_failure = sample_failure(&failure_uuid("old", "w1"), &iso_ms(TEST_NOW - 10_000));
    let api = FakeApi::start(
        Some(remote_pref),
        vec![remote_failure],
        Some(StdArc::new(move |req| {
            let entered = entered_hook.clone();
            let release = release_hook.clone();
            let active = active_hook.clone();
            let is_pref_get = req.method == "GET" && req.path.ends_with("/v1/preferences");
            Box::pin(async move {
                if is_pref_get && active.swap(1, Ordering::SeqCst) == 0 {
                    entered.notify_one();
                    release.notified().await;
                }
                None
            })
        })),
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = test_syncer(store.clone(), &api.url, &clock);

    // Mid-flight user switch during GET /v1/preferences discards u1's remote prefs and avoids loading u1's failures under u2.
    write_session("u1", "at-u1", Some(json!(NOTICE_VERSION)));
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;
    let pull_task = {
        let syncer = syncer.clone();
        tokio::spawn(async move { syncer.pull().await.unwrap() })
    };
    gate_entered.notified().await;
    write_session("u2", "at-u2", Some(json!(NOTICE_VERSION)));
    gate_release.notify_one();
    let pulled = pull_task.await.unwrap();
    assert_eq!(pulled["preferences"], false);
    assert_eq!(
        account::load_pref(false).await.unwrap().unwrap()["harness"],
        "claude"
    );
    // u2 had its failures loaded cleanly under u2's token (not u1's).
    let failure_gets: Vec<_> = api
        .requests()
        .into_iter()
        .filter(|req| req.method == "GET" && req.path.ends_with("/v1/failures"))
        .collect();
    assert_eq!(failure_gets.len(), 1);
    assert_eq!(failure_gets[0].auth.as_deref(), Some("Bearer at-u2"));

    // Mid-flight user switch during GET /v1/failures discards u1's failure rows and does not mark u2 loaded.
    let fail_gate_entered = StdArc::new(Notify::new());
    let fail_gate_release = StdArc::new(Notify::new());
    let fail_gate_active = StdArc::new(AtomicUsize::new(0));
    let fail_entered_hook = fail_gate_entered.clone();
    let fail_release_hook = fail_gate_release.clone();
    let fail_active_hook = fail_gate_active.clone();
    let fail_api = FakeApi::start(
        None,
        vec![sample_failure(
            &failure_uuid("mid", "w1"),
            &iso_ms(TEST_NOW - 5_000),
        )],
        Some(StdArc::new(move |req| {
            let entered = fail_entered_hook.clone();
            let release = fail_release_hook.clone();
            let active = fail_active_hook.clone();
            let is_fail_get = req.method == "GET" && req.path.ends_with("/v1/failures");
            Box::pin(async move {
                if is_fail_get && active.swap(1, Ordering::SeqCst) == 0 {
                    entered.notify_one();
                    release.notified().await;
                }
                None
            })
        })),
    )
    .await;
    let fail_syncer = test_syncer(store.clone(), &fail_api.url, &clock);
    write_session("u1", "at-u1", Some(json!(NOTICE_VERSION)));
    let fail_pull = {
        let fail_syncer = fail_syncer.clone();
        tokio::spawn(async move { fail_syncer.pull().await.unwrap() })
    };
    fail_gate_entered.notified().await;
    write_session("u2", "at-u2", Some(json!(NOTICE_VERSION)));
    fail_gate_release.notify_one();
    assert_eq!(fail_pull.await.unwrap()["failures"], 0);
    assert!(fail_syncer.failures().await.is_empty());
    // u2 was not marked loaded, so a subsequent pull loads u2's failures cleanly.
    assert_eq!(fail_syncer.pull().await.unwrap()["failures"], 1);
    fail_syncer.stop().await.unwrap();

    // Outbox rows stay isolated per user_id.
    let u1_rec = sample_failure(&failure_uuid("r1", "u1-row"), &iso_ms(TEST_NOW));
    let u2_rec = sample_failure(&failure_uuid("r1", "u2-row"), &iso_ms(TEST_NOW));
    store
        .enqueue_outbox("u1", "u1-row", &u1_rec.to_string(), TEST_NOW)
        .await
        .unwrap();
    assert!(!syncer.queue_failure(u1_rec, "u1").await.unwrap());
    assert!(syncer.queue_failure(u2_rec, "u2").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    assert_eq!(store.outbox_count("u2").await.unwrap(), 0);
    assert!(
        api.failure_requests()
            .into_iter()
            .filter(|req| req.method == "POST")
            .all(|req| req.auth.as_deref() == Some("Bearer at-u2"))
    );

    // Backoff and 403 blocked state on u1 do not leak to u2.
    let err_mode = StdArc::new(StdMutex::new(Some(AxumStatus::INTERNAL_SERVER_ERROR)));
    let err_mode_hook = err_mode.clone();
    let iso_api = FakeApi::start(
        None,
        vec![],
        Some(StdArc::new(move |req| {
            let status = *err_mode_hook.lock().unwrap();
            let is_post = req.method == "POST" && req.path.ends_with("/v1/failures");
            Box::pin(async move {
                if is_post {
                    status.map(|code| {
                        (code, axum::Json(json!({ "error": "sharing_disabled" }))).into_response()
                    })
                } else {
                    None
                }
            })
        })),
    )
    .await;
    let iso_syncer = test_syncer(store.clone(), &iso_api.url, &clock);
    write_session("u1", "at-u1", Some(json!(NOTICE_VERSION)));
    iso_syncer.flush().await.unwrap();
    assert_eq!(
        iso_syncer.status().await.unwrap()["last_error"],
        "server error (500)"
    );
    *err_mode.lock().unwrap() = None;
    write_session("u2", "at-u2", Some(json!(NOTICE_VERSION)));
    let u2_rec2 = sample_failure(&failure_uuid("r1", "u2-row-2"), &iso_ms(TEST_NOW));
    assert!(iso_syncer.queue_failure(u2_rec2, "u2").await.unwrap());
    iso_syncer.flush().await.unwrap();
    assert_eq!(iso_api.stored_failures().len(), 1);
    assert_eq!(
        iso_syncer.status().await.unwrap()["last_error"],
        Value::Null
    );
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    iso_syncer.stop().await.unwrap();

    // Local failure counts deduplicate, expire after window, and clear when user changes or logs out.
    let local_failure =
        json!({ "model": "gpt-6-luna", "task": "quick", "at": TEST_NOW, "blame": "worker" });
    syncer.note_failure(local_failure.clone(), "one").await;
    syncer.note_failure(local_failure, "one").await;
    let counts = syncer.counts().await;
    assert_eq!(counts["workers"]["gpt-6-luna"], 1);
    let days = counts["days"].as_f64().unwrap();
    clock.store(
        TEST_NOW + (days * 86_400_000.0) as i64 + 1,
        Ordering::SeqCst,
    );
    // Remote failure is expired too, leaving zero failures.
    assert!(syncer.failures().await.is_empty());

    let now2 = clock.load(Ordering::SeqCst);
    syncer
        .note_failure(
            json!({ "model": "gpt-6-luna", "task": "quick", "at": now2, "blame": "worker" }),
            "two",
        )
        .await;
    assert_eq!(syncer.failures().await.len(), 1);
    write_session("u1", "at-u1", Some(json!(NOTICE_VERSION)));
    assert!(syncer.failures().await.is_empty());

    // Logging out clears recent state and reports zero waiting while preserving u1's SQLite outbox.
    syncer
        .note_failure(
            json!({ "model": "gpt-6-luna", "task": "quick", "at": now2, "blame": "worker" }),
            "three",
        )
        .await;
    std::fs::remove_file(crate::config_dir().join("session.json")).unwrap();
    assert!(syncer.failures().await.is_empty());
    let status = syncer.status().await.unwrap();
    assert_eq!(status["share_failures"], false);
    assert_eq!(status["waiting"], 0);
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn remote_prefs_sync_respects_timestamps_404_and_malformed_payloads() {
    let _guard = ConfigGuard::clean();
    let older_ms = TEST_NOW - 4 * 3_600_000;
    let newer_ms = TEST_NOW;
    let remote_doc = json!({
        "version": 2,
        "harness": "codex",
        "model": "gpt-6.3-astra",
        "share_failures": true,
    });
    let mode = StdArc::new(StdMutex::new("ok"));
    let mode_hook = mode.clone();
    let api = FakeApi::start(
        Some(json!({ "document": remote_doc.clone(), "updated_at": iso_ms(newer_ms) })),
        vec![],
        Some(StdArc::new(move |req| {
            let mode = *mode_hook.lock().unwrap();
            let is_pref_get = req.method == "GET" && req.path.ends_with("/v1/preferences");
            Box::pin(async move {
                if !is_pref_get {
                    return None;
                }
                match mode {
                    "404" => Some(
                        (
                            AxumStatus::NOT_FOUND,
                            axum::Json(json!({ "error": "not_found" })),
                        )
                            .into_response(),
                    ),
                    "empty" => Some(axum::Json(json!({
                        "document": {"version":2, "harness":null, "model":null, "share_failures":true},
                        "updated_at": iso_ms(newer_ms)
                    })).into_response()),
                    "bad_ts" => Some(
                        (
                            AxumStatus::OK,
                            axum::Json(json!({ "document": { "version": 2, "harness": null, "model": null, "share_failures": false }, "updated_at": "not-a-date" })),
                        )
                            .into_response(),
                    ),
                    "bad_doc" => Some(
                        (
                            AxumStatus::OK,
                            axum::Json(json!({ "document": { "version": 2, "harness": "bogus", "model": "x", "share_failures": true }, "updated_at": iso_ms(newer_ms + 90_000) })),
                        )
                            .into_response(),
                    ),
                    _ => None,
                }
            })
        })),
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = test_syncer(store.clone(), &api.url, &clock);
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));

    // Missing local preferences pull from server and set file mtime to updated_at.
    assert_eq!(
        syncer.pull().await.unwrap(),
        json!({ "preferences": true, "failures": 0 })
    );
    assert_eq!(
        account::load_pref(false).await.unwrap(),
        Some(remote_doc.clone())
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = std::fs::metadata(crate::config_dir().join("preferences.json")).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    }

    // Immediate second pull sees equal mtime and skips overwrite.
    assert_eq!(syncer.pull().await.unwrap()["preferences"], false);

    // Newer local preferences are kept across pull.
    let local_newer = json!({
        "version": 2,
        "harness": "claude",
        "model": "claude-opus-5-5",
        "share_failures": false,
    });
    account::save_pref(&local_newer).await.unwrap();
    set_pref_modified_ms(newer_ms + 60_000).await.unwrap();
    assert_eq!(syncer.pull().await.unwrap()["preferences"], false);
    assert_eq!(
        account::load_pref(false).await.unwrap(),
        Some(local_newer.clone())
    );

    // 404 or malformed remote payloads do not overwrite local preferences or set errors.
    set_pref_modified_ms(older_ms).await.unwrap();
    for bad_mode in ["404", "bad_ts", "bad_doc"] {
        *mode.lock().unwrap() = bad_mode;
        assert_eq!(syncer.pull().await.unwrap()["preferences"], false);
        assert_eq!(
            account::load_pref(false).await.unwrap(),
            Some(local_newer.clone())
        );
        assert_eq!(syncer.status().await.unwrap()["last_error"], Value::Null);
    }

    // A remote sharing change can arrive from a computer with no default.
    *mode.lock().unwrap() = "empty";
    assert_eq!(syncer.pull().await.unwrap()["preferences"], true);
    let mut kept = local_newer;
    kept["share_failures"] = true.into();
    assert_eq!(account::load_pref(false).await.unwrap(), Some(kept));
    set_pref_modified_ms(older_ms).await.unwrap();

    // Stale local file gets replaced once server returns valid newer preferences.
    *mode.lock().unwrap() = "ok";
    assert_eq!(syncer.pull().await.unwrap()["preferences"], true);
    assert_eq!(account::load_pref(false).await.unwrap(), Some(remote_doc));

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn pull_loads_failures_for_router_once_and_retains_active_quota_resets() {
    let _guard = ConfigGuard::clean();
    let expired_at = TEST_NOW - 20 * 86_400_000;
    let active_quota_reset = TEST_NOW + 60_000;
    let api = FakeApi::start(
        None,
        vec![
            json!({
                "id": failure_uuid("old-run", "w1"),
                "occurred_at": iso_ms(TEST_NOW - 60_000),
                "harness": "claude",
                "model": "claude-haiku-5-5",
                "task": "Review port selection",
                "task_type": "quick",
                "role": "reviewer",
                "blame": "worker",
            }),
            json!({
                "id": failure_uuid("old-run", "w2"),
                "occurred_at": iso_ms(TEST_NOW - 30_000),
                "harness": "codex",
                "model": "gpt-6-luna",
                "task": "Review port selection",
                "task_type": "quick",
                "role": "reviewer",
                "blame": "orchestrator",
            }),
            json!({
                "id": failure_uuid("old-run", "w3"),
                "occurred_at": iso_ms(expired_at),
                "harness": "agy",
                "model": "claude-sonnet-5-5",
                "task": "Quota test",
                "task_type": "implement",
                "role": "implementer",
                "blame": "worker",
                "kind": "too_costly",
                "detected_by": "worker_failed",
                "quota_reset_at": iso_ms(active_quota_reset),
            }),
        ],
        None,
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = test_syncer(store.clone(), &api.url, &clock);
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));

    // Only the recent worker and orchestrator rows fall inside `since` because expired_at is filtered out.
    assert_eq!(
        syncer.pull().await.unwrap(),
        json!({ "preferences": false, "failures": 2 })
    );
    // Second pull does not re-fetch /v1/failures once loaded.
    assert_eq!(
        syncer.pull().await.unwrap(),
        json!({ "preferences": false, "failures": 0 })
    );
    let gets = api.failure_requests();
    assert_eq!(gets.len(), 1);
    assert_eq!(
        gets[0].query.get("since"),
        Some(&iso_ms(failure_cutoff(TEST_NOW)))
    );

    let failures = syncer.failures().await;
    let available = json!({ "claude": [], "codex": [] });
    let facts = Facts::read(&available, &failures, TEST_NOW).unwrap();
    let guide = facts.guide(&failures, Some(&[]), &[], TEST_NOW).unwrap();
    let haiku = guide
        .lines()
        .find(|line| line.starts_with("claude-haiku-5-5 $"));
    assert!(haiku.unwrap().contains("failed quick"), "{guide}");
    assert_eq!(
        syncer.counts().await,
        json!({
            "days": 14.0,
            "workers": { "claude-haiku-5-5": 1 },
            "drivers": { "gpt-6-luna": 1 },
        })
    );

    // An old local failure with an active quotaUntil stays until its reset passes.
    syncer
        .note_failure(
            json!({
                "model": catalog_model_id("agy", "claude-sonnet-5-5"),
                "task": "implement",
                "at": expired_at,
                "blame": "worker",
                "quotaUntil": active_quota_reset,
            }),
            "quota-row",
        )
        .await;
    assert_eq!(syncer.failures().await.len(), 3);
    clock.store(active_quota_reset, Ordering::SeqCst);
    assert_eq!(syncer.failures().await.len(), 2);

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn auth_refresh_exponential_backoff_retry_after_and_403_handling() {
    let _guard = ConfigGuard::clean();
    let mode = StdArc::new(StdMutex::new(("401", Option::<String>::None)));
    let mode_hook = mode.clone();
    let api = FakeApi::start(
        None,
        vec![],
        Some(StdArc::new(move |req| {
            let mut guard = mode_hook.lock().unwrap();
            let (current_mode, retry_after) = (guard.0, guard.1.clone());
            let is_post = req.method == "POST" && req.path.ends_with("/v1/failures");
            if is_post && current_mode == "401" && req.auth.as_deref() == Some("Bearer at1") {
                guard.0 = "ok";
                return Box::pin(async move {
                    Some(
                        (
                            AxumStatus::UNAUTHORIZED,
                            axum::Json(json!({ "error": "unauthorized" })),
                        )
                            .into_response(),
                    )
                });
            }
            drop(guard);
            Box::pin(async move {
                if !is_post {
                    return None;
                }
                match current_mode {
                    "401_always" => Some(
                        (
                            AxumStatus::UNAUTHORIZED,
                            axum::Json(json!({ "error": "unauthorized" })),
                        )
                            .into_response(),
                    ),
                    "500" => Some(
                        (
                            AxumStatus::INTERNAL_SERVER_ERROR,
                            axum::Json(json!({ "error": "boom" })),
                        )
                            .into_response(),
                    ),
                    "429" => {
                        let mut resp = (
                            AxumStatus::TOO_MANY_REQUESTS,
                            axum::Json(json!({ "error": "rate_limited" })),
                        )
                            .into_response();
                        if let Some(header) = retry_after {
                            resp.headers_mut()
                                .insert(reqwest::header::RETRY_AFTER, header.parse().unwrap());
                        }
                        Some(resp)
                    }
                    "403_sharing" => Some(
                        (
                            AxumStatus::FORBIDDEN,
                            axum::Json(json!({ "error": "sharing_disabled", "detail": "share_failures is not enabled" })),
                        )
                            .into_response(),
                    ),
                    "403_other" => Some(
                        (
                            AxumStatus::FORBIDDEN,
                            axum::Json(json!({ "error": "payload_forbidden" })),
                        )
                            .into_response(),
                    ),
                    _ => None,
                }
            })
        })),
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let clock_clone = clock.clone();
    let syncer = Syncer::with_test_opts(
        store.clone(),
        &api.url,
        FLUSH_ROWS,
        1_000,
        3_000,
        Arc::new(move || clock_clone.load(Ordering::SeqCst)),
        Some(token_refresh_fn(api.url.clone())),
    );
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;

    // 401 refreshes token to at2 and retries cleanly.
    assert!(
        syncer
            .queue_failure(
                sample_failure(&failure_uuid("r1", "w1"), &iso_ms(TEST_NOW)),
                "u1"
            )
            .await
            .unwrap()
    );
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 1);
    assert_eq!(
        account::load_session().await.unwrap().unwrap()["access_token"],
        "at2"
    );

    // 500 keeps outbox pending and applies capped exponential backoff (1s -> 2s -> 3s).
    *mode.lock().unwrap() = ("500", None);
    let w2 = sample_failure(&failure_uuid("r1", "w2"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w2, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    assert_eq!(
        syncer.status().await.unwrap()["last_error"],
        "server error (500)"
    );
    let posts_before_backoff = api
        .failure_requests()
        .into_iter()
        .filter(|r| r.method == "POST")
        .count();

    // During backoff, flush and pull make zero HTTP calls.
    clock.store(TEST_NOW + 999, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    assert_eq!(syncer.pull().await.unwrap()["preferences"], false);
    assert_eq!(
        api.failure_requests()
            .into_iter()
            .filter(|r| r.method == "POST")
            .count(),
        posts_before_backoff
    );

    // Second 500 doubles backoff to 2000ms, third caps at max_backoff_ms (3000ms).
    clock.store(TEST_NOW + 1_000, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    clock.store(TEST_NOW + 2_999, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    assert_eq!(
        api.failure_requests()
            .into_iter()
            .filter(|r| r.method == "POST")
            .count(),
        posts_before_backoff + 1
    );
    clock.store(TEST_NOW + 3_000, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    clock.store(TEST_NOW + 5_999, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    assert_eq!(
        api.failure_requests()
            .into_iter()
            .filter(|r| r.method == "POST")
            .count(),
        posts_before_backoff + 2
    );

    // Recovery resets backoff count and clears the outbox.
    clock.store(TEST_NOW + 6_000, Ordering::SeqCst);
    *mode.lock().unwrap() = ("ok", None);
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(api.stored_failures().len(), 2);

    // 429 with numeric Retry-After honors the server delay and skips until elapsed.
    *mode.lock().unwrap() = ("429", Some("5".to_owned()));
    let w3 = sample_failure(&failure_uuid("r1", "w3"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w3, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(
        syncer.status().await.unwrap()["last_error"],
        "rate limited (429), retry after 5s"
    );
    let posts_at_429 = api
        .failure_requests()
        .into_iter()
        .filter(|r| r.method == "POST")
        .count();
    clock.store(TEST_NOW + 10_999, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    assert_eq!(
        api.failure_requests()
            .into_iter()
            .filter(|r| r.method == "POST")
            .count(),
        posts_at_429
    );
    clock.store(TEST_NOW + 11_000, Ordering::SeqCst);
    *mode.lock().unwrap() = ("ok", None);
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 3);

    // 429 without Retry-After falls back to exponential backoff.
    *mode.lock().unwrap() = ("429", None);
    let w3_fallback = sample_failure(&failure_uuid("r1", "w3-fallback"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w3_fallback, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(
        syncer.status().await.unwrap()["last_error"],
        "rate limited (429)"
    );
    clock.fetch_add(1_000, Ordering::SeqCst);
    *mode.lock().unwrap() = ("ok", None);
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 4);

    // 429 with an HTTP-date Retry-After honors the server timestamp.
    let retry_at = DateTime::from_timestamp_millis(clock.load(Ordering::SeqCst) + 4_000)
        .unwrap()
        .to_rfc2822();
    *mode.lock().unwrap() = ("429", Some(retry_at));
    let w3_date = sample_failure(&failure_uuid("r1", "w3-date"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w3_date, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(
        syncer.status().await.unwrap()["last_error"],
        "rate limited (429), retry after 4s"
    );
    clock.fetch_add(3_999, Ordering::SeqCst);
    *mode.lock().unwrap() = ("ok", None);
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 4);
    clock.fetch_add(1, Ordering::SeqCst);
    syncer.flush().await.unwrap();
    assert_eq!(api.stored_failures().len(), 5);

    // Generic 403 drops only the invalid row without blocking future uploads.
    *mode.lock().unwrap() = ("403_other", None);
    let w4 = sample_failure(&failure_uuid("r1", "w4"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w4, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(syncer.status().await.unwrap()["blocked"], false);
    assert_eq!(
        syncer.status().await.unwrap()["last_error"],
        "forbidden (403)"
    );

    // 403 sharing_disabled blocks further uploads, clears outbox, and resets when preference changes.
    // The closed database answers this way, and 1.0.2 has the same code here.
    *mode.lock().unwrap() = ("403_sharing", None);
    for id in ["older", "oldest"] {
        let row = sample_failure(&failure_uuid("r1", id), &iso_ms(TEST_NOW));
        store
            .enqueue_outbox("u1", id, &row.to_string(), TEST_NOW)
            .await
            .unwrap();
    }
    let w5 = sample_failure(&failure_uuid("r1", "w5"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w5, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    let st = syncer.status().await.unwrap();
    assert_eq!(st["blocked"], true);
    assert_eq!(st["last_error"], "failure sharing disabled (403)");
    assert_eq!(syncer.sharing_user().await, None);
    assert!(
        !syncer
            .queue_failure(
                sample_failure(&failure_uuid("r1", "w6"), &iso_ms(TEST_NOW)),
                "u1"
            )
            .await
            .unwrap()
    );

    write_pref(false, Some("claude"), Some("claude-opus-5-5")).await;
    assert_eq!(syncer.status().await.unwrap()["blocked"], false);
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;
    assert_eq!(syncer.sharing_user().await.as_deref(), Some("u1"));

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn auth_failure_branches_preserve_outbox_and_isolate_users() {
    let _guard = ConfigGuard::clean();
    let api = FakeApi::start(
        None,
        vec![],
        Some(StdArc::new(|req| {
            let is_post = req.method == "POST" && req.path.ends_with("/v1/failures");
            Box::pin(async move {
                if is_post {
                    Some(
                        (
                            AxumStatus::UNAUTHORIZED,
                            axum::Json(json!({ "error": "unauthorized" })),
                        )
                            .into_response(),
                    )
                } else {
                    None
                }
            })
        })),
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;
    let rec = sample_failure(&failure_uuid("r1", "w1"), &iso_ms(TEST_NOW));

    // Default renew_session against port 0 falls back to unchanged token and records unauthorized backoff.
    let syncer_default = test_syncer(store.clone(), &api.url, &clock);
    store
        .enqueue_outbox("u1", "row1", &rec.to_string(), TEST_NOW)
        .await
        .unwrap();
    syncer_default.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    assert_eq!(
        syncer_default.status().await.unwrap()["last_error"],
        "unauthorized (401)"
    );
    syncer_default.stop().await.unwrap();

    // Expired refresh (None) stops cleanly without dropping outbox.
    let syncer_expired = Syncer::with_test_opts(
        store.clone(),
        &api.url,
        FLUSH_ROWS,
        1_000,
        MAX_BACKOFF_MS,
        Arc::new({
            let clock = clock.clone();
            move || clock.load(Ordering::SeqCst)
        }),
        Some(Arc::new(|_| Box::pin(async { Ok(None) }))),
    );
    syncer_expired.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    assert_eq!(
        syncer_expired.status().await.unwrap()["last_error"],
        "sign-in expired"
    );
    syncer_expired.stop().await.unwrap();

    // Refresh returning a different user aborts without retrying under the wrong user.
    let syncer_mismatch = Syncer::with_test_opts(
        store.clone(),
        &api.url,
        FLUSH_ROWS,
        1_000,
        MAX_BACKOFF_MS,
        Arc::new(move || clock.load(Ordering::SeqCst)),
        Some(Arc::new(|_| {
            Box::pin(async {
                Ok(Some(json!({
                    "access_token": "at-other",
                    "refresh_token": "rt-other",
                    "expires_at": (TEST_NOW / 1_000) + 3_600,
                    "user_id": "u2",
                    "email": "other@example.invalid",
                    "notice_version": NOTICE_VERSION,
                })))
            })
        })),
    );
    let requests_before = api.requests().len();
    syncer_mismatch.flush().await.unwrap();
    assert_eq!(api.requests().len(), requests_before + 1);
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    syncer_mismatch.stop().await.unwrap();

    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn missing_queue_acknowledgement_backs_off_without_clearing_outbox() {
    let _guard = ConfigGuard::clean();
    let mode = StdArc::new(StdMutex::new("status_200"));
    let mode_hook = mode.clone();
    let api = FakeApi::start(
        None,
        vec![],
        Some(StdArc::new(move |req| {
            let mode = *mode_hook.lock().unwrap();
            let is_post = req.method == "POST" && req.path.ends_with("/v1/failures");
            Box::pin(async move {
                if !is_post {
                    return None;
                }
                match mode {
                    "status_200" => {
                        Some((AxumStatus::OK, axum::Json(json!({ "accepted": 1 }))).into_response())
                    }
                    "missing_field" => Some(
                        (AxumStatus::ACCEPTED, axum::Json(json!({ "ok": true }))).into_response(),
                    ),
                    "non_numeric" => Some(
                        (AxumStatus::ACCEPTED, axum::Json(json!({ "accepted": "1" })))
                            .into_response(),
                    ),
                    "empty_202" => Some(AxumStatus::ACCEPTED.into_response()),
                    _ => None,
                }
            })
        })),
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = test_syncer(store.clone(), &api.url, &clock);
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;

    let rec = sample_failure(&failure_uuid("r1", "w1"), &iso_ms(TEST_NOW));
    store
        .enqueue_outbox("u1", "ack-row", &rec.to_string(), TEST_NOW)
        .await
        .unwrap();

    for (index, bad_mode) in ["status_200", "missing_field", "non_numeric", "empty_202"]
        .into_iter()
        .enumerate()
    {
        *mode.lock().unwrap() = bad_mode;
        syncer.flush().await.unwrap();
        assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
        let status = syncer.status().await.unwrap();
        assert_eq!(status["last_error"], "Missing failure acknowledgement");
        assert_eq!(status["last_upload_ms"], Value::Null);
        let wait = 1_000_i64 << index;
        clock.fetch_add(wait, Ordering::SeqCst);
    }

    *mode.lock().unwrap() = "ok";
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(api.stored_failures().len(), 1);
    assert_eq!(
        syncer.status().await.unwrap()["last_upload_ms"],
        clock.load(Ordering::SeqCst)
    );
    assert_eq!(syncer.status().await.unwrap()["last_error"], Value::Null);

    syncer.stop().await.unwrap();
    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn rejected_and_multi_page_batches_split_isolate_poison_and_stop_cleanly() {
    let _guard = ConfigGuard::clean();
    let bad_id = failure_uuid("r1", "bad");
    let bad_id_hook = bad_id.clone();
    let api = FakeApi::start(
        None,
        vec![],
        Some(StdArc::new(move |req| {
            let bad_id = bad_id_hook.clone();
            let is_post = req.method == "POST" && req.path.ends_with("/v1/failures");
            let body = req.body.clone();
            Box::pin(async move {
                if !is_post {
                    return None;
                }
                let rows = body.as_ref()?.as_array()?;
                if rows.len() > 2 {
                    return Some((AxumStatus::PAYLOAD_TOO_LARGE, "too large").into_response());
                }
                if rows
                    .iter()
                    .any(|row| row.get("id").and_then(Value::as_str) == Some(bad_id.as_str()))
                {
                    return Some(
                        (
                            AxumStatus::BAD_REQUEST,
                            axum::Json(json!({ "error": "invalid" })),
                        )
                            .into_response(),
                    );
                }
                None
            })
        })),
    )
    .await;

    let store = Store::open(":memory:".as_ref()).await.unwrap();
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    let syncer = Syncer::with_test_opts(
        store.clone(),
        &api.url,
        4,
        1_000,
        MAX_BACKOFF_MS,
        Arc::new(move || clock.load(Ordering::SeqCst)),
        None,
    );
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    write_pref(true, Some("claude"), Some("claude-opus-5-5")).await;

    // Batch of 4 includes 1 poison row and triggers a 413 split first, delivering all 3 valid rows.
    for worker in ["w1", "bad", "w2", "w3"] {
        let id = failure_uuid("r1", worker);
        let row = sample_failure(&id, &iso_ms(TEST_NOW));
        store
            .enqueue_outbox("u1", &id, &row.to_string(), TEST_NOW)
            .await
            .unwrap();
    }
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(api.stored_failures().len(), 3);

    // Multi-page flush with flush_rows = 2 delivers 5 rows across 3 POST batches.
    let paged_syncer = Syncer::with_test_opts(
        store.clone(),
        &api.url,
        2,
        1_000,
        MAX_BACKOFF_MS,
        Arc::new({
            let clock = StdArc::new(AtomicI64::new(TEST_NOW));
            move || clock.load(Ordering::SeqCst)
        }),
        None,
    );
    let posts_before = api
        .failure_requests()
        .into_iter()
        .filter(|r| r.method == "POST")
        .count();
    for idx in 0..5 {
        let id = failure_uuid("paged", &format!("w{idx}"));
        let row = sample_failure(&id, &iso_ms(TEST_NOW));
        store
            .enqueue_outbox("u1", &id, &row.to_string(), TEST_NOW)
            .await
            .unwrap();
    }
    paged_syncer.flush().await.unwrap();
    let posts_after = api
        .failure_requests()
        .into_iter()
        .filter(|r| r.method == "POST")
        .count();
    assert_eq!(posts_after - posts_before, 3);
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(api.stored_failures().len(), 8);
    paged_syncer.stop().await.unwrap();

    // queue_failure triggers a background flush immediately while running, and stop() drains cleanly.
    let w4 = sample_failure(&failure_uuid("r1", "w4"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w4, "u1").await.unwrap());
    syncer.stop().await.unwrap();
    syncer.stop().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 0);
    assert_eq!(api.stored_failures().len(), 9);

    // After stop(), flush() is a no-op and queue_failure() leaves the row queued without spawning a flush.
    let w5 = sample_failure(&failure_uuid("r1", "w5"), &iso_ms(TEST_NOW));
    assert!(syncer.queue_failure(w5, "u1").await.unwrap());
    syncer.flush().await.unwrap();
    assert_eq!(store.outbox_count("u1").await.unwrap(), 1);
    assert_eq!(api.stored_failures().len(), 9);

    // Network connection error against an unlistening port records backoff and preserves outbox.
    let dead_store = Store::open(":memory:".as_ref()).await.unwrap();
    let dead_syncer = test_syncer(
        dead_store.clone(),
        "http://127.0.0.1:0",
        &StdArc::new(AtomicI64::new(TEST_NOW)),
    );
    let w6 = sample_failure(&failure_uuid("r1", "w6"), &iso_ms(TEST_NOW));
    dead_store
        .enqueue_outbox("u1", "w6", &w6.to_string(), TEST_NOW)
        .await
        .unwrap();
    dead_syncer.flush().await.unwrap();
    assert_eq!(dead_store.outbox_count("u1").await.unwrap(), 1);
    assert!(dead_syncer.status().await.unwrap()["last_error"].is_string());
    dead_syncer.stop().await.unwrap();
    dead_store.close().await.unwrap();

    store.close().await.unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn stored_failures_return_to_their_account_until_they_expire() {
    const DAY: i64 = 86_400_000;
    let _guard = ConfigGuard::clean();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fern.db");
    let clock = StdArc::new(AtomicI64::new(TEST_NOW));
    // A new daemon on the same database. No server listens on this address.
    let start = || async {
        let store = Store::open(&path).await.unwrap();
        (
            test_syncer(store.clone(), "http://127.0.0.1:1", &clock),
            store,
        )
    };
    let failure = |at: i64, quota: Option<i64>| {
        let mut row =
            json!({ "model": "gpt-6-luna", "task": "quick", "at": at, "blame": "worker" });
        if let Some(until) = quota {
            row["quotaUntil"] = until.into();
        }
        row
    };
    let rows = |filter: &str| -> i64 {
        let sql = format!("SELECT count(*) FROM failure_records WHERE {filter}");
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.query_row(&sql, [], |row| row.get(0)).unwrap()
    };

    let nobody = failure(TEST_NOW - 5, None);
    let old = failure(TEST_NOW - 13 * DAY, None);
    let closed = failure(TEST_NOW - 20 * DAY, Some(TEST_NOW + DAY));
    let (syncer, store) = start().await;
    syncer.note_failure(nobody.clone(), "a").await;
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    assert!(syncer.failures().await.is_empty());
    syncer.note_failure(old.clone(), "b").await;
    syncer.note_failure(closed.clone(), "c").await;
    store.close().await.unwrap();

    let broken = [
        "'not json'",
        "'{}'",
        "x'ff'",
        r#"'{"model":"m","task":"quick","at":"then","blame":"worker"}'"#,
    ];
    for (n, record) in broken.iter().enumerate() {
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO failure_records VALUES ('broken{n}', 'u1', {TEST_NOW}, NULL, {record})"
            ))
            .unwrap();
    }
    let (syncer, store) = start().await;
    assert_eq!(syncer.failures().await, [old.clone(), closed.clone()]);
    // Changing accounts replaces the in-memory records even without a restart.
    std::fs::remove_file(crate::config_dir().join("session.json")).unwrap();
    assert_eq!(syncer.failures().await, std::slice::from_ref(&nobody));
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    assert_eq!(syncer.failures().await, [old.clone(), closed.clone()]);
    std::fs::remove_file(crate::config_dir().join("session.json")).unwrap();
    store.close().await.unwrap();
    let (syncer, store) = start().await;
    assert_eq!(syncer.failures().await, [nobody]);
    store.close().await.unwrap();

    // Past the window of one and the quota reset of the other.
    write_session("u1", "at1", Some(json!(NOTICE_VERSION)));
    clock.store(TEST_NOW + 2 * DAY, Ordering::SeqCst);
    assert_eq!(rows("id IN ('b', 'c')"), 2);
    let (syncer, store) = start().await;
    assert!(syncer.failures().await.is_empty());
    assert_eq!(rows("id IN ('b', 'c')"), 0);
    // A daemon that runs for weeks without a failure drops them too.
    assert_eq!(rows("id = 'a'"), 1);
    store.prune(TEST_NOW + 15 * DAY, vec![]).await.unwrap();
    assert_eq!(rows("true"), 0);

    // The oldest goes first, but not while it keeps a quota closed.
    let now = clock.load(Ordering::SeqCst);
    let kept = KEPT_FAILURES as i64;
    syncer
        .note_failure(failure(now - 2 * kept, Some(now + DAY)), "quota")
        .await;
    for n in 0..kept {
        let row = failure(now - kept + n, None);
        syncer.note_failure(row, &format!("n{n}")).await;
    }
    let known = syncer.failures().await;
    assert_eq!(known.len(), KEPT_FAILURES);
    assert_eq!((rows("true"), rows("id IN ('n0', 'quota')")), (kept, 1));
    store.close().await.unwrap();
    let (syncer, store) = start().await;
    assert_eq!(syncer.failures().await, known);
    store.close().await.unwrap();
}
