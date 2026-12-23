use anyhow::{Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::{RngCore, rngs::OsRng};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    io::IsTerminal,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{fs, io::AsyncWriteExt, process::Command, time::sleep};
use url::Url;

pub const NOTICE_VERSION: i64 = 4;
#[cfg(not(test))]
pub const SUPABASE_URL: &str = "https://wslkrrkrytprygitaksv.supabase.co";
const SUPABASE_PUBLISHABLE_KEY: &str = "sb_publishable_J2JvEhSMklJlMFRN8euUZA_L9DWzOuv";
#[cfg(test)]
pub const SUPABASE_URL: &str = "http://127.0.0.1:0";
const PREF_VERSION: i64 = 2;
const EARLY_SECONDS: i64 = 60;
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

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

fn validate_session(value: &Value) -> Result<()> {
    let object = value
        .as_object()
        .ok_or_else(|| anyhow!("expected a JSON object"))?;
    for field in ["access_token", "refresh_token", "user_id", "email"] {
        if !object.get(field).is_some_and(Value::is_string) {
            bail!("{field} is missing");
        }
    }
    if !object
        .get("expires_at")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite)
    {
        bail!("expires_at is missing");
    }
    if let Some(notice) = object.get("notice_version")
        && !notice.as_f64().is_some_and(f64::is_finite)
    {
        bail!("notice_version is invalid");
    }
    Ok(())
}

fn has_current_notice(session: &Value) -> bool {
    session
        .get("notice_version")
        .and_then(Value::as_f64)
        .is_some_and(|version| version == NOTICE_VERSION as f64)
}

pub async fn load_session() -> Result<Option<Value>> {
    let path = session_path();
    let text = match fs::read_to_string(&path).await {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let value: Value = serde_json::from_str(&text).map_err(|error| {
        anyhow!(
            "fern: {} is not a valid session ({error}). Run fern logout, then fern login.",
            path.display()
        )
    })?;
    validate_session(&value).map_err(|error| {
        anyhow!(
            "fern: {} is not a valid session ({error}). Run fern logout, then fern login.",
            path.display()
        )
    })?;
    Ok(Some(value))
}

async fn save_session(session: &Value) -> Result<()> {
    validate_session(session)?;
    prepare_config_dir().await?;
    let mut bytes = serde_json::to_vec_pretty(session)?;
    bytes.push(b'\n');
    write_private(&session_path(), &bytes).await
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

pub async fn renew_session(within: i64) -> Result<Option<Value>> {
    renew_at(SUPABASE_URL, within).await
}

async fn renew_at(host: &str, within: i64) -> Result<Option<Value>> {
    with_session_lock(|| async move {
        let Some(session) = load_session().await? else {
            return Ok(None);
        };
        let expires_at = session
            .get("expires_at")
            .and_then(Value::as_f64)
            .ok_or_else(|| anyhow!("fern: saved session is invalid"))?;
        let now = crate::now_ms() as f64 / 1000.0;
        if expires_at - within as f64 > now {
            return Ok(Some(session));
        }
        let renewed = refresh_session(host, &session).await?;
        match &renewed {
            Some(value) if value != &session => save_session(value).await?,
            None => match fs::remove_file(session_path()).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            },
            _ => {}
        }
        Ok(renewed)
    })
    .await
}

pub async fn logout() -> Result<()> {
    match fs::remove_file(session_path()).await {
        Ok(()) => println!("Signed out. Run fern login to sign in again."),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => println!("Not signed in."),
        Err(error) => return Err(error.into()),
    }
    Ok(())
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
        "share_failures": false,
    }))
}

pub fn parse_pref(input: &Value) -> Result<Value> {
    let object = input
        .as_object()
        .ok_or_else(|| anyhow!("fern: preferences.json: expected a JSON object"))?;
    for key in object.keys() {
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
    let share_failures = object
        .get("share_failures")
        .and_then(Value::as_bool)
        .ok_or_else(|| anyhow!("fern: preferences.json: share_failures must be a boolean"))?;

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
        "share_failures": share_failures,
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

/// The failure sharing choice saved on this machine. Anything else reads as off.
pub async fn saved_share_failures() -> bool {
    load_pref(false)
        .await
        .ok()
        .flatten()
        .is_some_and(|pref| pref["share_failures"] == true)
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

fn required_string<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("malformed sign-in response"))
}

fn token_session(reply: &Value, notice_version: Option<Value>) -> Result<Value> {
    let root = reply
        .as_object()
        .ok_or_else(|| anyhow!("malformed sign-in response"))?;
    let user = root
        .get("user")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("malformed sign-in response"))?;
    let access_token = required_string(root, "access_token")?;
    let refresh_token = required_string(root, "refresh_token")?;
    let expires_at = root
        .get("expires_at")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| anyhow!("malformed sign-in response"))?;
    let user_id = required_string(user, "id")?;
    let email = match user.get("email") {
        Some(Value::String(email)) => email.as_str(),
        None | Some(Value::Null) => "",
        _ => return Err(anyhow!("malformed sign-in response")),
    };
    let mut session = json!({
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": expires_at,
        "user_id": user_id,
        "email": email,
    });
    if let Some(notice_version) = notice_version
        && let Some(object) = session.as_object_mut()
    {
        object.insert("notice_version".to_owned(), notice_version);
    }
    Ok(session)
}

async fn refresh_session(host: &str, session: &Value) -> Result<Option<Value>> {
    let refresh_token = session
        .get("refresh_token")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("fern: saved session is invalid"))?;
    let response = match crate::client()
        .post(token_url(host, "refresh_token")?)
        .header("apikey", SUPABASE_PUBLISHABLE_KEY)
        .json(&json!({ "refresh_token": refresh_token }))
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => return Ok(Some(session.clone())),
    };
    if response.status().is_client_error() {
        return Ok(None);
    }
    if !response.status().is_success() {
        bail!(
            "fern: could not refresh the sign-in ({}).",
            response.status()
        );
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| anyhow!("fern: sign-in server returned malformed session data."))?;
    let notice_version = session.get("notice_version").cloned();
    token_session(&value, notice_version)
        .map(Some)
        .map_err(|_| anyhow!("fern: sign-in server returned malformed session data."))
}

fn parse_remote_pref(value: &Value) -> Result<Value> {
    let object = value
        .as_object()
        .ok_or_else(|| anyhow!("fern: server returned malformed preferences."))?;
    let updated_at = object
        .get("updated_at")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("fern: server returned malformed preferences."))?;
    if chrono::DateTime::parse_from_rfc3339(updated_at).is_err() {
        bail!("fern: server returned malformed preferences.");
    }
    let document = object
        .get("document")
        .ok_or_else(|| anyhow!("fern: server returned malformed preferences."))?;
    parse_pref(document).map_err(|_| anyhow!("fern: server returned malformed preferences."))
}

async fn get_remote_pref(host: &str, session: &Value) -> Result<Option<Value>> {
    let access_token = session
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("fern: saved session is invalid"))?;
    let response = crate::client()
        .get(endpoint(host, "/functions/v1/api/v1/preferences")?)
        .bearer_auth(access_token)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| anyhow!("fern: could not read your preferences."))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        bail!(
            "fern: could not read your preferences ({}).",
            response.status()
        );
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| anyhow!("fern: server returned malformed preferences."))?;
    parse_remote_pref(&value).map(Some)
}

async fn put_remote_pref(host: &str, session: &Value, pref: &Value) -> Result<()> {
    let clean = parse_pref(pref)?;
    let access_token = session
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("fern: saved session is invalid"))?;
    let response = crate::client()
        .put(endpoint(host, "/functions/v1/api/v1/preferences")?)
        .bearer_auth(access_token)
        .json(&clean)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| anyhow!("fern: could not save your preferences."))?;
    if !response.status().is_success() {
        bail!(
            "fern: could not save your preferences ({}).",
            response.status()
        );
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| anyhow!("fern: server returned malformed preferences."))?;
    parse_remote_pref(&value)?;
    Ok(())
}

pub async fn push_pref(pref: &Value) -> Result<()> {
    const LOGIN: &str = "fern: run fern login to sign in and accept the current data notice.";
    let local = load_session().await?;
    if !local.as_ref().is_some_and(has_current_notice) {
        bail!(LOGIN);
    }
    let session = renew_session(EARLY_SECONDS)
        .await?
        .ok_or_else(|| anyhow!(LOGIN))?;
    if !has_current_notice(&session) {
        bail!(LOGIN);
    }
    put_remote_pref(SUPABASE_URL, &session, pref).await
}

pub async fn sync_pref(pref: &Value) -> Result<()> {
    let _ = push_pref(pref).await;
    Ok(())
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

async fn open_browser(url: &Url) -> Result<()> {
    let mut command = if cfg!(target_os = "macos") {
        let mut command = Command::new("open");
        command.arg(url.as_str());
        command
    } else if cfg!(target_os = "windows") {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", ""]).arg(url.as_str());
        command
    } else {
        let mut command = Command::new("xdg-open");
        command.arg(url.as_str());
        command
    };
    let status = tokio::time::timeout(
        REQUEST_TIMEOUT,
        command
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status(),
    )
    .await
    .map_err(|_| anyhow!("fern: could not open your browser to sign in."))?
    .map_err(|_| anyhow!("fern: could not open your browser to sign in."))?;
    if !status.success() {
        bail!("fern: could not open your browser to sign in.");
    }
    Ok(())
}

async fn exchange(host: &str, code: &str, verifier: &str) -> Result<Value> {
    let response = crate::client()
        .post(token_url(host, "pkce")?)
        .header("apikey", SUPABASE_PUBLISHABLE_KEY)
        .json(&json!({ "auth_code": code, "code_verifier": verifier }))
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| anyhow!("fern: sign-in could not reach the sign-in server."))?;
    if !response.status().is_success() {
        bail!("fern: sign-in was refused ({}).", response.status());
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| anyhow!("fern: sign-in server returned malformed session data."))?;
    token_session(&value, None)
        .map_err(|_| anyhow!("fern: sign-in server returned malformed session data."))
}

async fn start_daemon() -> Result<()> {
    let _ = crate::ensure_daemon().await?;
    Ok(())
}

fn parse_arrival(value: &Value) -> Result<(String, bool)> {
    let object = value
        .as_object()
        .ok_or_else(|| anyhow!("fern: the Fern daemon returned a malformed sign-in."))?;
    if object.len() == 1 && object.get("error").and_then(Value::as_str).is_some() {
        bail!("fern: Google sign-in did not finish. Run fern login to try again.");
    }
    if object.len() != 2 {
        bail!("fern: the Fern daemon returned a malformed sign-in.");
    }
    let code = object
        .get("code")
        .and_then(Value::as_str)
        .filter(|code| !code.is_empty())
        .ok_or_else(|| anyhow!("fern: the Fern daemon returned a malformed sign-in."))?;
    let consent = object
        .get("consent")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("fern: the running Fern daemon is older than this Fern and cannot record your choice. Run fern stop once its workers finish, then fern login."))?;
    if consent.len() != 1 {
        bail!("fern: the Fern daemon returned a malformed consent choice.");
    }
    let share_failures = consent
        .get("share_failures")
        .and_then(Value::as_bool)
        .ok_or_else(|| anyhow!("fern: the running Fern daemon is older than this Fern and cannot record your choice. Run fern stop once its workers finish, then fern login."))?;
    Ok((code.to_owned(), share_failures))
}

async fn sign_in(
    host: &str,
    daemon_url: &str,
    ready: impl Future<Output = Result<()>>,
    open: impl AsyncFn(&Url) -> Result<()>,
) -> Result<Value> {
    let settings = crate::client()
        .get(format!("{host}/auth/v1/settings"))
        .header("apikey", SUPABASE_PUBLISHABLE_KEY)
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| anyhow!("fern: cannot reach Fern's sign-in server at {host}. The first launch needs a network connection."))?;
    if !settings.status().is_success() {
        bail!(
            "fern: Fern's sign-in server answered {}. Try again shortly.",
            settings.status()
        );
    }

    ready.await?;
    let (verifier, challenge) = pkce_pair();
    let state = random_b64();
    let mut wait_url = endpoint(daemon_url, "/auth/wait")?;
    wait_url.query_pairs_mut().append_pair("state", &state);
    let wait = crate::client()
        .get(wait_url)
        .timeout(SIGN_IN_TIMEOUT)
        .send()
        .await
        .map_err(|_| {
            anyhow!("fern: no sign-in arrived within 5 minutes. Run fern login to try again.")
        })?;
    if wait.status() == reqwest::StatusCode::NOT_FOUND {
        bail!(
            "fern: the running Fern daemon is older than this Fern and cannot take a sign-in. Run fern stop once its workers finish, then fern login."
        );
    }
    if !wait.status().is_success() {
        bail!(
            "fern: the Fern daemon refused the sign-in ({}).",
            wait.status()
        );
    }
    if wait
        .headers()
        .get("x-fern-notice")
        .and_then(|value| value.to_str().ok())
        != Some(&NOTICE_VERSION.to_string())
    {
        bail!(
            "fern: the running Fern daemon has a different consent notice. Restart it once its workers finish, then run fern login."
        );
    }

    let url = authorize_url(host, &challenge, &state, daemon_url)?;
    println!("\n  fern sign in\n");
    println!("  Sign in with your Google account. Your browser is opening.");
    println!("  If it does not, open this link:\n  {url}\n");
    open(&url).await?;
    let text = wait.text().await.map_err(|_| {
        anyhow!("fern: no sign-in arrived within 5 minutes. Run fern login to try again.")
    })?;
    if text.trim().is_empty() {
        bail!("fern: the Fern daemon stopped during sign-in. Run fern login to try again.");
    }
    let arrival: Value = serde_json::from_str(text.trim())
        .map_err(|_| anyhow!("fern: the Fern daemon returned a malformed sign-in."))?;
    let (code, share_failures) = parse_arrival(&arrival)?;
    let exchanged = exchange(host, &code, &verifier).await?;

    let local = load_pref(true).await.ok().flatten();
    let remote = get_remote_pref(host, &exchanged).await?;
    let local_harness = local.as_ref().and_then(|value| value.get("harness"));
    let remote_harness = remote.as_ref().and_then(|value| value.get("harness"));
    let harness = local_harness
        .filter(|value| !value.is_null())
        .or_else(|| remote_harness.filter(|value| !value.is_null()))
        .cloned()
        .unwrap_or(Value::Null);
    let local_model = local.as_ref().and_then(|value| value.get("model"));
    let remote_model = remote.as_ref().and_then(|value| value.get("model"));
    let model = if harness.is_null() {
        Value::Null
    } else {
        local_model
            .filter(|value| !value.is_null())
            .or_else(|| remote_model.filter(|value| !value.is_null()))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let pref = parse_pref(&json!({
        "version": PREF_VERSION,
        "harness": harness,
        "model": model,
        "share_failures": share_failures,
    }))?;
    put_remote_pref(host, &exchanged, &pref).await?;
    save_pref(&pref).await?;

    let mut session = exchanged;
    if let Some(object) = session.as_object_mut() {
        object.insert("notice_version".to_owned(), json!(NOTICE_VERSION));
    }
    save_session(&session).await?;
    let email = session.get("email").and_then(Value::as_str).unwrap_or("");
    println!("  Signed in as {email}");
    println!(
        "  Share failures {}. Change later with fern pref --share-failures on|off.",
        if share_failures { "on" } else { "off" }
    );
    Ok(session)
}

pub async fn signed_in() -> Result<(Value, bool)> {
    let mut session = load_session().await?;
    let stale_notice = session
        .as_ref()
        .is_some_and(|value| !has_current_notice(value));
    if stale_notice {
        session = None;
    }
    if let Some(current) = session.as_ref() {
        let expires_at = current
            .get("expires_at")
            .and_then(Value::as_f64)
            .ok_or_else(|| anyhow!("fern: saved session is invalid"))?;
        let now = crate::now_ms() as f64 / 1000.0;
        if expires_at - EARLY_SECONDS as f64 <= now {
            session = renew_session(EARLY_SECONDS).await?;
            if session.is_none() {
                println!("Your Fern sign-in has ended.");
            }
        }
    }
    if let Some(session) = session {
        return Ok((session, false));
    }
    if !std::io::stdin().is_terminal() {
        if stale_notice {
            bail!(
                "fern: Fern has updated its data notice. Run fern login in an interactive terminal to review it in your browser."
            );
        }
        bail!("fern: sign in first. Run fern login in an interactive terminal.");
    }
    if stale_notice {
        println!("Fern has updated its data notice. Sign in again in your browser to review it.");
    }
    Ok((
        sign_in(
            SUPABASE_URL,
            crate::daemon_url(),
            start_daemon(),
            open_browser,
        )
        .await?,
        true,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "current_thread")]
    async fn the_consent_page_opens_with_the_choice_saved_on_this_machine() -> Result<()> {
        let pref = |share| json!({"version": PREF_VERSION, "harness": null, "model": null, "share_failures": share});
        // Nobody has chosen yet.
        assert!(!saved_share_failures().await);
        save_pref(&pref(true)).await?;
        assert!(saved_share_failures().await);
        save_pref(&pref(false)).await?;
        assert!(!saved_share_failures().await);
        // A file from before the choice existed, or one that cannot be read, never starts on.
        fs::write(pref_path(), br#"{"harness":"codex","model":"gpt-test"}"#).await?;
        assert!(!saved_share_failures().await);
        fs::write(pref_path(), b"not json").await?;
        assert!(!saved_share_failures().await);
        Ok(())
    }
    #[tokio::test(flavor = "current_thread")]
    async fn local_session_preferences_and_pkce_round_trip() -> Result<()> {
        #[cfg(unix)]
        let original_mode = {
            use std::os::unix::fs::PermissionsExt;
            fs::metadata(crate::config_dir())
                .await?
                .permissions()
                .mode()
                & 0o777
        };
        assert!(load_session().await?.is_none());
        assert!(load_pref(false).await?.is_none());
        let legacy = json!({ "harness": "codex", "model": "gpt-test" });
        fs::write(pref_path(), serde_json::to_vec(&legacy)?).await?;
        let upgraded = json!({
            "version": PREF_VERSION,
            "harness": "codex",
            "model": "gpt-test",
            "share_failures": false,
        });
        assert_eq!(load_pref(false).await?, Some(upgraded.clone()));
        assert_eq!(
            fs::read_to_string(pref_path()).await?,
            serde_json::to_string(&legacy)?
        );
        assert_eq!(load_pref(true).await?, Some(upgraded.clone()));
        assert_eq!(load_pref(false).await?, Some(upgraded.clone()));
        assert_eq!(
            parse_pref(&json!({
                "version": 2.0,
                "harness": null,
                "model": null,
                "share_failures": false,
            }))?,
            json!({
                "version": PREF_VERSION,
                "harness": null,
                "model": null,
                "share_failures": false,
            })
        );
        assert!(has_current_notice(&json!({ "notice_version": 4.0 })));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(pref_path()).await?.permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(crate::config_dir())
                    .await?
                    .permissions()
                    .mode()
                    & 0o777,
                original_mode
            );
        }

        assert!(
            parse_pref(&json!({
                "version": PREF_VERSION,
                "harness": "codex",
                "model": null,
                "share_failures": false,
            }))
            .is_err()
        );
        assert!(
            parse_pref(&json!({
                "version": PREF_VERSION,
                "harness": "codex",
                "model": "gpt-test",
                "share_failures": false,
                "extra": true,
            }))
            .is_err()
        );

        let session = json!({
            "access_token": "fake-access-token",
            "refresh_token": "fake-refresh-token",
            "expires_at": 4_000_000_000_i64,
            "user_id": "fake-user",
            "email": "fern-test@example.invalid",
            "notice_version": NOTICE_VERSION,
        });
        save_session(&session).await?;
        assert_eq!(load_session().await?, Some(session.clone()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(session_path()).await?.permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(renew_session(EARLY_SECONDS).await?, Some(session));

        let (verifier, challenge) = pkce_pair();
        assert_eq!(verifier.len(), 43);
        assert_eq!(challenge.len(), 43);
        assert_eq!(
            challenge,
            URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
        );
        let authorize = authorize_url(SUPABASE_URL, &challenge, "state", crate::daemon_url())?;
        assert_eq!(
            authorize
                .query_pairs()
                .find(|(key, _)| key == "provider")
                .unwrap()
                .1,
            "google"
        );
        assert_eq!(
            parse_arrival(&json!({
                "code": "fake-code",
                "consent": { "share_failures": true },
            }))?,
            ("fake-code".to_owned(), true)
        );
        assert!(
            parse_arrival(&json!({
                "code": "fake-code",
                "consent": { "share_failures": true },
                "extra": true,
            }))
            .is_err()
        );

        let clean = json!({
            "version": PREF_VERSION,
            "harness": null,
            "model": null,
            "share_failures": true,
        });
        logout().await?;
        assert!(push_pref(&clean).await.is_err());
        sync_pref(&clean).await?;
        logout().await?;
        assert!(load_session().await?.is_none());
        logout().await?;
        Ok(())
    }
}

#[cfg(test)]
mod integration;
