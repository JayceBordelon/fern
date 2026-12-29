//! The sign-in. All it keeps is an email and what renews the session. The email is for signing in
//! only: it never goes to a model, into a prompt, a note or a log.
use anyhow::{Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::{RngCore, rngs::OsRng};
use reqwest::{Response, StatusCode, header::LOCATION};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    future::Future,
    io::IsTerminal,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{fs, io::AsyncWriteExt, process::Command, time::sleep};
use url::Url;

const PRIVACY_URL: &str = "https://fern-agent.com/privacy";
#[cfg(not(test))]
const SUPABASE_URL: &str = "https://wslkrrkrytprygitaksv.supabase.co";
const SUPABASE_PUBLISHABLE_KEY: &str = "sb_publishable_J2JvEhSMklJlMFRN8euUZA_L9DWzOuv";
#[cfg(test)]
const SUPABASE_URL: &str = "http://127.0.0.1:0";
const GOOGLE: &str = "accounts.google.com";
/// No `profile`, so Google sends no name and no picture.
const SCOPE: &str = "openid email";
const SIGN_IN_NOTICE: &str = "Google sends Fern your email address. For people of 16 or older.";
/// What a chat or a task that needs a sign-in answers without one.
pub const NEEDED: &str = "Sign in with Google first.";
const PREF_VERSION: i64 = 2;
const RENEW_MS: i64 = 24 * 60 * 60 * 1000;
pub(crate) const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Everything `session.json` holds.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(Debug))]
pub struct Session {
    pub email: String,
    refresh_token: String,
    /// When the server last confirmed the session.
    #[serde(default)]
    checked_ms: i64,
}

impl Session {
    /// The email, for a person at a terminal. The output of an agent's shell goes to its model.
    pub fn shown(&self) -> Option<&str> {
        let person = std::io::stdout().is_terminal() && std::env::var_os("FERN_RUN").is_none();
        person.then_some(&self.email)
    }
}

/// Why a sign-in ended without a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unfinished {
    Cancelled,
    TimedOut,
    Offline,
    Busy,
    Browser,
    Failed,
}

impl Unfinished {
    pub fn code(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timed_out",
            Self::Offline => "offline",
            Self::Busy => "busy",
            Self::Browser => "browser",
            Self::Failed => "failed",
        }
    }
}

impl fmt::Display for Unfinished {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Cancelled => "The sign-in was cancelled.",
            Self::TimedOut => "No sign-in arrived within 5 minutes.",
            Self::Offline => "Could not reach the sign-in server. Check your connection.",
            Self::Busy => "The sign-in server is busy. Try again in a minute.",
            Self::Browser => "Could not open your browser.",
            Self::Failed => "The sign-in did not finish.",
        })
    }
}

impl std::error::Error for Unfinished {}

fn session_path() -> PathBuf {
    crate::config_dir().join("session.json")
}

fn pref_path() -> PathBuf {
    crate::config_dir().join("preferences.json")
}

async fn prepare_config_dir() -> Result<PathBuf> {
    let dir = crate::config_dir();
    // FERN_HOME can be a pre-existing directory owned by the caller.
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true).mode(0o700);
    builder.create(&dir).await?;
    Ok(dir)
}

async fn write_private(path: &Path, contents: &[u8]) -> Result<()> {
    let mut temp_name = path.as_os_str().to_os_string();
    temp_name.push(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let temp = PathBuf::from(temp_name);

    let result = async {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            options.mode(0o600);
        }
        let mut file = options.open(&temp).await?;
        file.write_all(contents).await?;
        file.sync_all().await?;
        drop(file);
        fs::rename(&temp, path).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
        }
        Ok::<(), anyhow::Error>(())
    }
    .await;

    if result.is_err() {
        let _ = fs::remove_file(&temp).await;
    }
    result
}

/// The saved session, and whether the file holds more than that. Version 1.1.0 kept an access token,
/// which carries the name and picture of the Google account.
async fn read_session() -> Result<Option<(Session, bool)>> {
    let path = session_path();
    let text = match fs::read_to_string(&path).await {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    // The reason names no value, because the file holds a token.
    let invalid = || {
        anyhow!(
            "fern: {} is not a valid session. Run fern logout, then fern login.",
            path.display()
        )
    };
    let value: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    let session = Session::deserialize(&value).map_err(|_| invalid())?;
    let more = value != serde_json::to_value(&session)?;
    Ok(Some((session, more)))
}

/// Nobody is signed in without one. How long ago the server confirmed it never matters.
pub async fn load_session() -> Result<Option<Session>> {
    match read_session().await? {
        Some((_, true)) => {
            with_session_lock(|| async {
                let session = read_session().await?.map(|(session, _)| session);
                if let Some(session) = &session {
                    save_session(session).await?;
                }
                Ok(session)
            })
            .await
        }
        read => Ok(read.map(|(session, _)| session)),
    }
}

/// Refuses what only somebody who is signed in can start.
pub async fn require() -> Result<()> {
    if load_session().await?.is_none() {
        bail!(NEEDED);
    }
    Ok(())
}

async fn save_session(session: &Session) -> Result<()> {
    prepare_config_dir().await?;
    let mut bytes = serde_json::to_vec_pretty(session)?;
    bytes.push(b'\n');
    write_private(&session_path(), &bytes).await
}

async fn forget_session() -> Result<bool> {
    match fs::remove_file(session_path()).await {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

async fn with_session_lock<T, F, Fut>(work: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    prepare_config_dir().await?;
    let mut lock_name = session_path().into_os_string();
    lock_name.push(".lock");
    let lock = PathBuf::from(lock_name);
    let mut waited_ms = 0_u64;

    loop {
        match fs::create_dir(&lock).await {
            Ok(()) => break,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let metadata = match fs::metadata(&lock).await {
                    Ok(metadata) => metadata,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error.into()),
                };
                let stale = metadata
                    .modified()
                    .ok()
                    .and_then(|modified| modified.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(30));
                if stale {
                    match fs::remove_dir(&lock).await {
                        Ok(()) => continue,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(error) => return Err(error.into()),
                    }
                }
                if waited_ms >= 15_000 {
                    bail!("fern: another Fern process is holding {}.", lock.display());
                }
                sleep(Duration::from_millis(100)).await;
                waited_ms += 100;
            }
            Err(error) => return Err(error.into()),
        }
    }

    // A cancelled refresh must release its lock too.
    struct LockDir(Option<PathBuf>);
    impl Drop for LockDir {
        fn drop(&mut self) {
            if let Some(path) = self.0.take() {
                let _ = std::fs::remove_dir(path);
            }
        }
    }
    let mut guard = LockDir(Some(lock.clone()));
    let outcome = work().await;
    let cleanup = fs::remove_dir(&lock).await;
    guard.0 = None;
    match (outcome, cleanup) {
        (Err(error), _) => Err(error),
        (Ok(_), Err(error)) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        (Ok(value), _) => Ok(value),
    }
}

/// Asks the server about once a day whether the session still holds.
pub async fn renew_session() -> Result<()> {
    renew_at(SUPABASE_URL).await
}

async fn renew_at(host: &str) -> Result<()> {
    with_session_lock(|| async move {
        let Some((session, _)) = read_session().await? else {
            return Ok(());
        };
        if crate::now_ms() - session.checked_ms < RENEW_MS {
            return Ok(());
        }
        let body = json!({ "refresh_token": session.refresh_token });
        let Ok(response) = token(host, "refresh_token", &body).await else {
            return Ok(());
        };
        if response.status().is_success() {
            return save_session(&token_session(response).await?).await;
        }
        if response.status().is_client_error() && ended(&response.json().await.unwrap_or_default())
        {
            forget_session().await?;
        }
        Ok(())
    })
    .await
}

/// Whether the server says that this session is over. Any other refusal keeps it.
fn ended(answer: &Value) -> bool {
    let code = answer["error_code"].as_str().or(answer["code"].as_str());
    matches!(
        code,
        Some(
            "refresh_token_not_found"
                | "refresh_token_already_used"
                | "session_not_found"
                | "session_expired"
                | "user_not_found"
        )
    )
}

pub async fn logout() -> Result<bool> {
    with_session_lock(forget_session).await
}

fn is_legacy_pref(value: &Value) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == 2 && object.contains_key("harness") && object.contains_key("model")
    })
}

fn upgrade_pref(value: &Value) -> Option<Value> {
    if !is_legacy_pref(value) {
        return None;
    }
    Some(json!({
        "version": PREF_VERSION,
        "harness": value.get("harness").cloned().unwrap_or(Value::Null),
        "model": value.get("model").cloned().unwrap_or(Value::Null),
    }))
}

pub fn parse_pref(input: &Value) -> Result<Value> {
    let object = input
        .as_object()
        .ok_or_else(|| anyhow!("fern: preferences.json: expected a JSON object"))?;
    for key in object.keys() {
        // Up to 1.1.0 it also held whether failures are shared.
        if !matches!(
            key.as_str(),
            "version" | "harness" | "model" | "share_failures"
        ) {
            bail!("fern: preferences.json: unknown field {key}");
        }
    }
    if object.get("version").and_then(Value::as_f64) != Some(PREF_VERSION as f64) {
        bail!("fern: preferences.json: version must be {PREF_VERSION}");
    }

    let harness = match object.get("harness").unwrap_or(&Value::Null) {
        Value::Null => Value::Null,
        Value::String(name) if matches!(name.as_str(), "claude" | "codex" | "agy") => {
            Value::String(name.clone())
        }
        _ => bail!("fern: preferences.json: harness must be one of claude, codex, agy"),
    };
    let model = match object.get("model").unwrap_or(&Value::Null) {
        Value::Null => Value::Null,
        Value::String(name) if !name.trim().is_empty() => Value::String(name.clone()),
        _ => bail!("fern: preferences.json: model is missing"),
    };
    if harness.is_null() != model.is_null() {
        bail!("fern: preferences.json: harness and model must both be set or both be null");
    }

    Ok(json!({
        "version": PREF_VERSION,
        "harness": harness,
        "model": model,
    }))
}

pub async fn load_pref(upgrade: bool) -> Result<Option<Value>> {
    let path = pref_path();
    let text = match fs::read_to_string(&path).await {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let raw: Value = serde_json::from_str(&text)
        .map_err(|error| anyhow!("fern: {} is not valid JSON: {error}", path.display()))?;
    if let Some(upgraded) = upgrade_pref(&raw) {
        let clean = parse_pref(&upgraded)?;
        if upgrade {
            save_pref(&clean).await?;
        }
        return Ok(Some(clean));
    }
    parse_pref(&raw).map(Some)
}

pub async fn save_pref(pref: &Value) -> Result<()> {
    let clean = parse_pref(pref)?;
    prepare_config_dir().await?;
    let mut bytes = serde_json::to_vec_pretty(&clean)?;
    bytes.push(b'\n');
    write_private(&pref_path(), &bytes).await
}

fn endpoint(base: &str, path: &str) -> Result<Url> {
    Ok(Url::parse(base)?.join(path)?)
}

fn token_url(host: &str, grant: &str) -> Result<Url> {
    let mut url = endpoint(host, "/auth/v1/token")?;
    url.query_pairs_mut().append_pair("grant_type", grant);
    Ok(url)
}

async fn token(host: &str, grant: &str, body: &Value) -> Result<Response> {
    let request = crate::client()
        .post(token_url(host, grant)?)
        .header("apikey", SUPABASE_PUBLISHABLE_KEY)
        .json(body)
        .timeout(REQUEST_TIMEOUT);
    Ok(request.send().await?)
}

async fn token_session(response: Response) -> Result<Session> {
    let reply: Value = response.json().await.unwrap_or_default();
    let text = |value: &Value| value.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    match (text(&reply["user"]["email"]), text(&reply["refresh_token"])) {
        (Some(email), Some(refresh_token)) => Ok(Session {
            email,
            refresh_token,
            checked_ms: crate::now_ms(),
        }),
        _ => bail!("the server returned malformed session data"),
    }
}

fn random_b64() -> String {
    let mut bytes = [0_u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn pkce_pair() -> (String, String) {
    let verifier = random_b64();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn authorize_url(host: &str, challenge: &str, state: &str, daemon_url: &str) -> Result<Url> {
    let redirect = format!("{daemon_url}/auth/callback?state={state}");
    let mut url = endpoint(host, "/auth/v1/authorize")?;
    url.query_pairs_mut()
        .append_pair("provider", "google")
        .append_pair("redirect_to", &redirect)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "s256");
    Ok(url)
}

/// Google's page for this sign-in. Supabase always asks Google for `profile` too, so its address
/// passes through here before a browser opens it.
async fn google_url(authorize: Url) -> Result<Url> {
    let response = crate::client()
        .get(authorize)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| Unfinished::Offline)?;
    let status = response.status();
    if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
        bail!(Unfinished::Busy);
    }
    let location = response.headers().get(LOCATION);
    let url = location
        .and_then(|value| Url::parse(value.to_str().ok()?).ok())
        .filter(|url| url.scheme() == "https" && url.host_str() == Some(GOOGLE))
        .ok_or(Unfinished::Failed)?;
    let mut narrow = url.clone();
    narrow
        .query_pairs_mut()
        .clear()
        .extend_pairs(url.query_pairs().filter(|(key, _)| key != "scope"))
        .append_pair("scope", SCOPE);
    Ok(narrow)
}

pub async fn open_browser(url: &Url) -> Result<()> {
    let mut command = if cfg!(target_os = "macos") {
        Command::new("open")
    } else {
        Command::new("xdg-open")
    };
    let status = command
        .arg(url.as_str())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    match tokio::time::timeout(REQUEST_TIMEOUT, status).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        _ => bail!(Unfinished::Browser),
    }
}

/// What the callback handed to the waiting sign-in. The daemon ends the wait without a line when it
/// stops.
fn parse_arrival(line: &str) -> Result<String> {
    let arrival: Value = serde_json::from_str(line.trim()).unwrap_or_default();
    match (arrival["code"].as_str(), arrival["error"].as_str()) {
        (Some(code), None) if !code.is_empty() => Ok(code.to_owned()),
        (None, Some("access_denied")) => bail!(Unfinished::Cancelled),
        (None, Some("timed_out")) => bail!(Unfinished::TimedOut),
        _ => bail!(Unfinished::Failed),
    }
}

/// Signs in with Google in the browser. Dropping it cancels the sign-in. What went wrong is an
/// [`Unfinished`], if it was not this computer.
pub async fn sign_in(open: impl AsyncFn(&Url) -> Result<()>) -> Result<Session> {
    crate::ensure_daemon().await?;
    sign_in_at(SUPABASE_URL, crate::daemon_url(), open).await
}

async fn sign_in_at(
    host: &str,
    daemon_url: &str,
    open: impl AsyncFn(&Url) -> Result<()>,
) -> Result<Session> {
    let (verifier, challenge) = pkce_pair();
    let state = random_b64();
    let url = google_url(authorize_url(host, &challenge, &state, daemon_url)?).await?;

    let mut wait = endpoint(daemon_url, "/auth/wait")?;
    wait.query_pairs_mut().append_pair("state", &state);
    let ended = |error: reqwest::Error| match error.is_timeout() {
        true => Unfinished::TimedOut,
        false => Unfinished::Failed,
    };
    let wait = crate::transport::api(daemon_url)
        .get(wait)
        .timeout(SIGN_IN_TIMEOUT)
        .send()
        .await
        .and_then(Response::error_for_status)
        .map_err(ended)?;
    open(&url).await?;
    let code = parse_arrival(&wait.text().await.map_err(ended)?)?;

    let body = json!({ "auth_code": code, "code_verifier": verifier });
    let response = token(host, "pkce", &body)
        .await
        .map_err(|_| Unfinished::Offline)?;
    let status = response.status();
    if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
        bail!(Unfinished::Busy);
    }
    if !status.is_success() {
        bail!(Unfinished::Failed);
    }
    let session = token_session(response)
        .await
        .map_err(|_| Unfinished::Failed)?;
    with_session_lock(|| save_session(&session)).await?;
    Ok(session)
}

/// Signs somebody at a terminal in, unless they are. Returns whether that is new.
pub async fn signed_in() -> Result<(Session, bool)> {
    if let Some(session) = load_session().await? {
        return Ok((session, false));
    }
    if !std::io::stdin().is_terminal() {
        bail!("fern: sign in first. Run fern login in an interactive terminal.");
    }
    let session = sign_in(async |url: &Url| {
        println!("\n  fern sign in\n");
        println!("  {SIGN_IN_NOTICE}\n  Privacy: {PRIVACY_URL}\n");
        println!("  Sign in with your Google account. Your browser is opening.");
        println!("  If it does not, open this link:\n  {url}\n");
        // The link above still works without a browser on this computer.
        let _ = open_browser(url).await;
        Ok(())
    })
    .await
    .map_err(|error| match error.is::<Unfinished>() {
        true => anyhow!("fern: {error} Run fern login to try again."),
        false => error,
    })?;
    Ok((session, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test(flavor = "current_thread")]
    async fn preferences_round_trip_and_forget_sharing() -> Result<()> {
        assert!(load_pref(false).await?.is_none());
        let pref = json!({"version":2,"harness":"codex","model":"gpt-test"});
        for old in [
            json!({"harness":"codex","model":"gpt-test"}),
            json!({"version":2,"harness":"codex","model":"gpt-test","share_failures":true}),
        ] {
            fs::write(pref_path(), old.to_string()).await?;
            assert_eq!(load_pref(false).await?, Some(pref.clone()));
            assert_eq!(fs::read_to_string(pref_path()).await?, old.to_string());
        }
        save_pref(&pref).await?;
        assert_eq!(load_pref(true).await?, Some(pref));
        let mode = fs::metadata(pref_path()).await?.permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        for bad in [
            json!({"version":2,"harness":"codex","model":null}),
            json!({"version":2,"harness":"codex","model":"gpt-test","extra":true}),
        ] {
            assert!(parse_pref(&bad).is_err());
        }
        Ok(())
    }

    #[test]
    fn a_challenge_belongs_to_its_verifier_and_arrivals_name_how_it_ended() {
        let (verifier, challenge) = pkce_pair();
        assert_eq!((verifier.len(), challenge.len()), (43, 43));
        let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, hash);
        assert_eq!(parse_arrival("\n{\"code\":\"fake\"}\n").unwrap(), "fake");
        for (line, reason) in [
            (r#"{"error":"access_denied"}"#, Unfinished::Cancelled),
            (r#"{"error":"timed_out"}"#, Unfinished::TimedOut),
            (r#"{"error":"refused"}"#, Unfinished::Failed),
            (r#"{"code":""}"#, Unfinished::Failed),
            ("", Unfinished::Failed),
        ] {
            let error = parse_arrival(line).unwrap_err();
            assert_eq!(error.downcast_ref(), Some(&reason), "{line}");
        }
    }
}

#[cfg(test)]
mod integration;
