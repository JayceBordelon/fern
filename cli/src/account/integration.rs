//! Test the entire sign-in round trip using the production callback routes on loopback.
use super::*;
use axum::{
    Json, Router,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::net::TcpListener;

async fn serve(router: Router) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

fn tokens() -> Value {
    json!({"access_token":"example","refresh_token":"refresh","expires_at":4_000_000_000_i64,
        "user":{"id":"user","email":"person@example.invalid"}})
}

fn preference(model: &str, share: bool) -> Value {
    json!({"version":2,"harness":"codex","model":model,"share_failures":share})
}

async fn sign_in_case(
    local_at: Option<u64>,
    remote: Option<&'static str>,
    model: &'static str,
) -> Result<()> {
    let pending: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
    let expected = pending.clone();
    let auth = Router::new()
        .route("/auth/v1/settings", get(|| async { Json(json!({})) }))
        .route(
            "/auth/v1/token",
            post(move |Json(body): Json<Value>| async move {
                assert_eq!(body["auth_code"], "fake");
                let verifier = body["code_verifier"].as_str().unwrap();
                assert_eq!(
                    expected.lock().unwrap().as_deref(),
                    Some(URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)).as_str())
                );
                Json(tokens())
            }),
        )
        .route(
            "/functions/v1/api/v1/preferences",
            get(move |headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer example");
                assert!(!headers.contains_key("apikey"));
                let document = match remote {
                    Some(name) => preference(name, true),
                    None => json!({"version":2,"harness":null,"model":null,"share_failures":false}),
                };
                Json(json!({"updated_at":"2026-01-01T00:00:00Z","document":document}))
            })
            .put(
                move |headers: HeaderMap, Json(document): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer example");
                    assert!(!headers.contains_key("apikey"));
                    assert_eq!(document, preference(model, false));
                    Json(json!({"updated_at":"2026-01-01T00:00:00Z","document":document}))
                },
            ),
        );
    let host = serve(auth).await;
    let daemon_url = serve(crate::daemon::test_routes().await).await;
    if let Some(at) = local_at {
        save_pref(&preference("local", true)).await?;
        std::fs::File::open(pref_path())?
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(at))?;
    }
    let open = async |url: &Url| -> Result<()> {
        assert!(url.as_str().starts_with(&host));
        let args = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(args["provider"], "google");
        *pending.lock().unwrap() = Some(args["code_challenge"].to_string());
        let mut callback = Url::parse(&args["redirect_to"])?;
        assert!(callback.as_str().starts_with(&daemon_url));
        let state = callback
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .to_string();
        callback.query_pairs_mut().append_pair("code", "fake");
        let page = crate::client()
            .get(callback)
            .send()
            .await?
            .error_for_status()?;
        assert_eq!(page.headers()["cache-control"], "no-store");
        let html = page.text().await?;
        assert!(html.contains("You're signed in"));
        assert!(!html.contains(&state) && !html.contains("<script") && !html.contains("<form"));
        Ok(())
    };
    let session = tokio::time::timeout(
        Duration::from_secs(3),
        sign_in(&host, &daemon_url, async { Ok(()) }, open),
    )
    .await??;
    assert_eq!(session["notice_version"], NOTICE_VERSION);
    assert_eq!(load_session().await?, Some(session));
    assert_eq!(load_pref(false).await?, Some(preference(model, false)));
    assert!(!signed_in().await?.1);
    Ok(())
}

#[tokio::test]
async fn sign_in_uses_the_remote_default_and_never_turns_sharing_on() -> Result<()> {
    sign_in_case(None, Some("remote"), "remote").await
}
#[tokio::test]
async fn sign_in_preserves_the_local_default_and_never_turns_sharing_on() -> Result<()> {
    sign_in_case(Some(2_000_000_000), Some("remote"), "local").await
}

#[tokio::test]
async fn sign_in_keeps_a_newer_remote_default_over_an_older_local_one() -> Result<()> {
    sign_in_case(Some(1), Some("remote"), "remote").await
}

#[tokio::test]
async fn signing_in_with_an_empty_remote_default_keeps_the_local_choice() -> Result<()> {
    sign_in_case(Some(1), None, "local").await
}

async fn expired() -> Result<Value> {
    let mut session = token_session(&tokens(), Some(NOTICE_VERSION.into()))?;
    session["expires_at"] = 0.into();
    save_session(&session).await?;
    Ok(session)
}
#[tokio::test(start_paused = true)]
async fn logout_waits_for_an_inflight_renewal() -> Result<()> {
    expired().await?;
    let out = logout();
    tokio::pin!(out);
    with_session_lock(|| async {
        assert!(
            tokio::time::timeout(Duration::from_secs(1), &mut out)
                .await
                .is_err()
        );
        save_session(&token_session(&tokens(), Some(NOTICE_VERSION.into()))?).await
    })
    .await?;
    out.await?;
    assert!(load_session().await?.is_none());
    Ok(())
}

#[tokio::test]
async fn concurrent_renewals_only_exchange_once() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let url = serve(Router::new().route(
        "/auth/v1/token",
        post(move |Json(body): Json<Value>| async move {
            assert_eq!(body["refresh_token"], "refresh");
            count.fetch_add(1, Ordering::Relaxed);
            Json(tokens())
        }),
    ))
    .await;
    expired().await?;
    let (a, b) = tokio::join!(renew_at(&url, 60), renew_at(&url, 60));
    let a = a?.unwrap();
    assert_eq!(a["notice_version"], NOTICE_VERSION);
    assert_eq!(Some(a), b?);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    Ok(())
}
#[tokio::test]
async fn refresh_keeps_offline_session_and_clears_refused_session() -> Result<()> {
    let expired = expired().await?;
    assert_eq!(renew_at(SUPABASE_URL, 60).await?, Some(expired));
    let url = serve(Router::new().route(
        "/auth/v1/token",
        post(|| async { StatusCode::UNAUTHORIZED }),
    ))
    .await;
    assert!(renew_at(&url, 60).await?.is_none());
    assert!(load_session().await?.is_none());
    Ok(())
}
#[tokio::test]
async fn temporary_refresh_responses_keep_the_session_for_retry() -> Result<()> {
    let old = expired().await?;
    for status in [408, 425, 429, 503] {
        let url = serve(Router::new().route(
            "/auth/v1/token",
            post(move || async move { StatusCode::from_u16(status).unwrap() }),
        ))
        .await;
        assert_eq!(renew_at(&url, 60).await?, Some(old.clone()), "{status}");
        assert_eq!(load_session().await?, Some(old.clone()));
    }
    let url = serve(Router::new().route("/auth/v1/token", post(|| async { Json(tokens()) }))).await;
    assert_ne!(renew_at(&url, 60).await?, Some(old));
    Ok(())
}

#[tokio::test]
async fn previous_notice_opens_no_browser() -> Result<()> {
    let host = serve(
        Router::new()
            .route("/auth/v1/settings", get(|| async { StatusCode::OK }))
            .route("/auth/wait", get(|| async { [("x-fern-notice", "0")] })),
    )
    .await;
    let result = sign_in(&host, &host, async { Ok(()) }, async |_: &Url| {
        panic!("browser opened with an old notice")
    })
    .await;
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("different data notice")
    );
    assert!(load_session().await?.is_none());
    Ok(())
}
