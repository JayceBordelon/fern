//! The whole sign-in on loopback, with the callback routes of the daemon and a stub of Supabase Auth.
use super::*;
use axum::{
    Json, Router,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use std::{
    collections::HashMap,
    os::unix::fs::PermissionsExt,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio::net::TcpListener;

const EMAIL: &str = "person@example.invalid";

async fn serve(router: Router) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

/// What Auth answers for an account that signed in before only the email was asked for.
fn tokens() -> Value {
    json!({"access_token":"access","refresh_token":"next","expires_at":4_000_000_000_i64,
        "user":{"id":"user","email":EMAIL,"user_metadata":{"full_name":"A Name","picture":"p"}}})
}

fn args(url: &Url) -> HashMap<String, String> {
    url.query_pairs().into_owned().collect()
}

/// Auth sends the browser to Google and asks for a name and a picture, whatever the app wants.
fn auth(exchanged: StatusCode) -> Router {
    let authorize = |uri: axum::http::Uri| async move {
        let asked = args(&Url::parse(&format!("http://auth{uri}")).unwrap());
        assert_eq!(asked["provider"], "google");
        let google = Url::parse_with_params(
            "https://accounts.google.com/o/oauth2/v2/auth",
            [
                ("scope", "email profile"),
                ("state", "auth"),
                // For the test, which plays both Google and Auth.
                ("redirect_to", &asked["redirect_to"]),
                ("code_challenge", &asked["code_challenge"]),
            ],
        );
        (
            StatusCode::FOUND,
            [("location", google.unwrap().to_string())],
        )
    };
    let token = move |Json(body): Json<Value>| async move {
        assert_eq!(body["auth_code"], "fake");
        assert_eq!(body["code_verifier"].as_str().unwrap().len(), 43);
        (exchanged, Json(tokens()))
    };
    Router::new()
        .route("/auth/v1/authorize", get(authorize))
        .route("/auth/v1/token", post(token))
}

/// Answers for Google and Auth: calls the address of the daemon with `answer`.
async fn answer(url: &Url, answer: &[(&str, &str)]) -> Result<String> {
    let mut callback = Url::parse(&args(url)["redirect_to"])?;
    callback.query_pairs_mut().extend_pairs(answer);
    let page = crate::client().get(callback).send().await?;
    assert_eq!(page.headers()["cache-control"], "no-store");
    Ok(page.text().await?)
}

#[tokio::test]
async fn signing_in_asks_for_the_email_and_keeps_nothing_else() -> Result<()> {
    forget_session().await?;
    assert!(require().await.is_err());
    let host = serve(auth(StatusCode::OK)).await;
    let daemon = serve(crate::daemon::test_routes().await).await;
    let session = sign_in_at(&host, &daemon, async |url: &Url| {
        assert_eq!(url.host_str(), Some(GOOGLE));
        assert_eq!(args(url)["scope"], "openid email");
        assert_eq!(url.query().unwrap().matches("scope=").count(), 1);
        assert_eq!(args(url)["state"], "auth");
        let html = answer(url, &[("code", "fake")]).await?;
        assert!(html.contains("You're signed in") && !html.contains("<script"));
        Ok(())
    })
    .await?;
    assert_eq!(session.email, EMAIL);
    let saved: Value = serde_json::from_slice(&fs::read(session_path()).await?)?;
    let mut fields: Vec<_> = saved.as_object().unwrap().keys().collect();
    fields.sort();
    assert_eq!(fields, ["checked_ms", "email", "refresh_token"]);
    let mode = fs::metadata(session_path()).await?.permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    require().await?;
    assert!(!signed_in().await?.1);
    assert!(logout().await?);
    assert!(!logout().await?);
    assert!(require().await.is_err());
    Ok(())
}

#[tokio::test]
async fn a_sign_in_that_ends_early_says_why_and_saves_nothing() -> Result<()> {
    forget_session().await?;
    let daemon = serve(crate::daemon::test_routes().await).await;
    let busy = StatusCode::SERVICE_UNAVAILABLE;
    let elsewhere = (
        StatusCode::FOUND,
        [("location", "https://example.invalid/")],
    );
    let refused = [("error", "access_denied"), ("error_code", "user_banned")];
    for (router, reply, reason) in [
        (None, &[][..], Unfinished::Offline),
        (
            Some(Router::new().fallback(move || async move { busy })),
            &[],
            Unfinished::Busy,
        ),
        (
            Some(Router::new().fallback(move || async move { elsewhere.into_response() })),
            &[],
            Unfinished::Failed,
        ),
        (
            Some(auth(StatusCode::OK)),
            &[("error", "access_denied")],
            Unfinished::Cancelled,
        ),
        (Some(auth(StatusCode::OK)), &refused, Unfinished::Failed),
        (Some(auth(busy)), &[("code", "fake")], Unfinished::Busy),
        (
            Some(auth(StatusCode::BAD_REQUEST)),
            &[("code", "fake")],
            Unfinished::Failed,
        ),
    ] {
        let host = match router {
            Some(router) => serve(router).await,
            None => SUPABASE_URL.into(),
        };
        let open = async |url: &Url| {
            assert!(!reply.is_empty(), "opened a browser for nothing");
            answer(url, reply).await.map(drop)
        };
        let error = sign_in_at(&host, &daemon, open).await.err().unwrap();
        assert_eq!(error.downcast_ref(), Some(&reason), "{error}");
        assert!(load_session().await?.is_none());
    }
    Ok(())
}

async fn old() -> Result<Session> {
    let session = Session {
        email: EMAIL.into(),
        refresh_token: "refresh".into(),
        checked_ms: 0,
    };
    save_session(&session).await?;
    Ok(session)
}

#[tokio::test]
async fn a_sign_in_of_1_1_0_stays_and_loses_its_name() -> Result<()> {
    let old = json!({"access_token":"holds a name","refresh_token":"refresh","expires_at":1,
        "user_id":"user","email":EMAIL,"notice_version":3,"name":"A Name","picture":"p"});
    fs::write(session_path(), old.to_string()).await?;
    let session = load_session().await?.unwrap();
    assert_eq!((session.email.as_str(), session.checked_ms), (EMAIL, 0));
    let text = fs::read_to_string(session_path()).await?;
    assert!(!text.contains("name") && !text.contains("picture") && !text.contains("access"));
    let mode = fs::metadata(session_path()).await?.permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    Ok(())
}

/// As long as this lives, this process can create files but not write to them, as on a full disk.
struct Full(libc::rlimit);

impl Full {
    fn new() -> Self {
        let mut before = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: cargo nextest gives each test a process of its own, and the pointers are valid.
        unsafe {
            libc::signal(libc::SIGXFSZ, libc::SIG_IGN);
            assert_eq!(libc::getrlimit(libc::RLIMIT_FSIZE, &mut before), 0);
            let none = libc::rlimit {
                rlim_cur: 0,
                ..before
            };
            assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &none), 0);
        }
        Self(before)
    }
}

impl Drop for Full {
    fn drop(&mut self) {
        // SAFETY: the pointer is valid for this call.
        unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &self.0) };
    }
}

#[tokio::test]
async fn a_full_disk_never_replaces_the_session() -> Result<()> {
    let session = old().await?;
    let next = Session {
        refresh_token: "next".into(),
        ..session.clone()
    };
    let full = Full::new();
    assert!(save_session(&next).await.is_err());
    drop(full);
    assert_eq!(load_session().await?, Some(session));
    Ok(())
}

#[tokio::test]
async fn a_sign_in_of_1_1_0_holds_until_its_name_can_be_removed() -> Result<()> {
    let old = json!({"refresh_token":"refresh","email":EMAIL,"name":"A Name"}).to_string();
    fs::write(session_path(), &old).await?;
    let full = Full::new();
    assert_eq!(load_session().await?.unwrap().email, EMAIL);
    assert_eq!(fs::read_to_string(session_path()).await?, old);
    drop(full);
    load_session().await?;
    assert!(!fs::read_to_string(session_path()).await?.contains("name"));
    Ok(())
}

#[tokio::test]
async fn a_session_without_an_email_or_a_token_is_none() -> Result<()> {
    for (email, token) in [
        ("", "refresh"),
        (EMAIL, ""),
        (" ", "refresh"),
        (EMAIL, "\n"),
    ] {
        let session = json!({"email":email,"refresh_token":token,"checked_ms":0});
        fs::write(session_path(), session.to_string()).await?;
        assert!(load_session().await.is_err(), "{session}");
        assert!(require().await.is_err(), "{session}");
    }
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn nobody_takes_the_lock_of_a_process_that_slept() -> Result<()> {
    with_session_lock(|| async {
        let lock = std::fs::File::open(session_path().with_extension("lock"))?;
        lock.set_modified(std::time::SystemTime::now() - Duration::from_secs(3600))?;
        let second = with_session_lock(|| async { Ok(()) });
        let waits = tokio::time::timeout(Duration::from_secs(1), second).await;
        assert!(waits.is_err());
        Ok(())
    })
    .await
}

#[tokio::test(start_paused = true)]
async fn logout_waits_for_an_inflight_renewal() -> Result<()> {
    let session = old().await?;
    let out = logout();
    tokio::pin!(out);
    with_session_lock(|| async {
        let waits = tokio::time::timeout(Duration::from_secs(1), &mut out).await;
        assert!(waits.is_err());
        save_session(&session).await
    })
    .await?;
    out.await?;
    assert!(load_session().await?.is_none());
    Ok(())
}

#[tokio::test]
async fn a_renewal_happens_once_a_day() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let renew = move |Json(body): Json<Value>| async move {
        assert_eq!(body["refresh_token"], "refresh");
        count.fetch_add(1, Ordering::Relaxed);
        Json(tokens())
    };
    let url = serve(Router::new().route("/auth/v1/token", post(renew))).await;
    old().await?;
    let (a, b) = tokio::join!(renew_at(&url), renew_at(&url));
    a.and(b)?;
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(load_session().await?.unwrap().refresh_token, "next");
    Ok(())
}

#[tokio::test]
async fn only_a_named_refusal_ends_a_session() -> Result<()> {
    let keeps = [
        (408, json!({})),
        (429, json!({"error_code":"over_request_rate_limit"})),
        (503, json!({"error_code":"session_not_found"})),
        (401, json!({"message":"Invalid API key"})),
        (400, json!({"error_code":"validation_failed"})),
        (409, json!({"error_code":"conflict"})),
        (200, json!({})),
    ];
    let ends = [
        json!({"code":400,"error_code":"refresh_token_not_found"}),
        json!({"code":"session_expired","message":"expired"}),
    ];
    let session = old().await?;
    renew_at(SUPABASE_URL).await?;
    assert_eq!(load_session().await?, Some(session.clone()));
    for (status, body, kept) in keeps
        .into_iter()
        .map(|(status, body)| (status, body, true))
        .chain(ends.map(|body| (400, body, false)))
    {
        let said = (StatusCode::from_u16(status)?, Json(body.clone()));
        let url = serve(Router::new().fallback(move || async move { said })).await;
        save_session(&session).await?;
        let _ = renew_at(&url).await;
        let now = load_session().await?;
        assert_eq!(now, kept.then(|| session.clone()), "{status} {body}");
    }
    Ok(())
}
