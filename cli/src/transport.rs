//! Clients for the private daemon API. No redirects or proxies for local requests.
use crate::{VERSION, daemon_url, state_dir};
use anyhow::{Context, Result, bail, ensure};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsStr,
    fs,
    io::Write,
    os::unix::{ffi::OsStringExt, fs::OpenOptionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::time::{Instant, sleep};

pub(crate) fn api(_base: &str) -> reqwest::Client {
    // The in-process fixtures supply their own listener.
    #[cfg(test)]
    if _base != daemon_url() {
        return crate::client().clone();
    }
    crate::local::http()
}

async fn get(base: &str, path: &str) -> Result<Value> {
    Ok(api(base)
        .get(format!("{base}/{path}"))
        .timeout(Duration::from_millis(800))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}
fn launch(mut command: Command) -> Result<()> {
    let dir = state_dir();
    fs::create_dir_all(&dir)?;
    let path = dir.join("daemon.log");
    if path.metadata().is_ok_and(|m| m.len() > 1024 * 1024) {
        fs::rename(&path, dir.join("daemon.log.1"))?
    }
    let log = fs::OpenOptions::new()
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .append(true)
        .create(true)
        .open(path)?;
    command
        .arg("daemon")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log);
    // SAFETY: setsid is async-signal-safe and runs in the new child just before exec.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = command.spawn().context("could not start the Fern daemon")?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Marks that the user stopped the daemon. It stays until the next daemon starts, so a crash
/// leaves none.
fn stop_mark() -> PathBuf {
    state_dir().join("stopped")
}
pub(crate) fn mark_stopped() {
    if let Err(error) = fs::write(stop_mark(), "") {
        eprintln!("fern: could not mark the daemon as stopped: {error}");
    }
}
/// The app starts no daemon then, until the user asks for one.
pub fn stopped() -> bool {
    stop_mark().exists()
}
/// The user asks for Fern again.
pub fn clear_stopped() {
    let _ = fs::remove_file(stop_mark());
}

/// The state folder as a stop names it, the same for every spelling of its path. Two folders can use the
/// same ports, so a daemon stops only for its own. One before 1.1.0 stops for everybody.
pub(crate) fn home() -> Vec<u8> {
    let dir = state_dir();
    let dir = dir.canonicalize().unwrap_or(dir);
    dir.into_os_string().into_vec()
}

fn version(v: &str) -> Option<[u64; 3]> {
    v.split('.')
        .map(|s| s.parse().ok())
        .collect::<Option<Vec<_>>>()?
        .try_into()
        .ok()
}
fn older(v: &str) -> bool {
    version(v).zip(version(VERSION)).is_some_and(|(a, b)| a < b)
}

async fn retire(base: &str, v: &str) -> Result<bool> {
    let s = get(base, "status").await?;
    let workers = s["workers"].as_array().context("Missing worker status.")?;
    ensure!(
        workers
            .iter()
            .all(|w| w["status"].is_string() && w.get("pid").is_some()),
        "Missing worker status."
    );
    if !workers.iter().all(|w| {
        w.get("pid") == Some(&Value::Null)
            && matches!(w["status"].as_str(), Some("idle" | "failed" | "stopped"))
    }) {
        return Ok(false);
    }
    let reply = api(base)
        .post(format!("{base}/stop"))
        .timeout(Duration::from_secs(1))
        .header("x-fern-stop", "1")
        .header("x-fern-home", home())
        .header("x-fern-if-idle", v)
        .send()
        .await?;
    match reply.status().as_u16() {
        204 => Ok(true),
        409 => Ok(false), // A worker may have started since /status.
        _ => bail!("The old Fern daemon declined the upgrade."),
    }
}

async fn verify(health: &Value) -> Result<()> {
    ensure!(
        health["fern"] == VERSION
            && health["protocol"] == crate::local::PROTOCOL
            && crate::local::ready().await,
        "Fern daemon version or home mismatch. Finish active work, then restart with the matching CLI and FERN_HOME."
    );
    Ok(())
}

pub async fn ensure_daemon() -> Result<Value> {
    let ms = env::var("FERN_DAEMON_TIMEOUT_MS").map_or(3000, |s| s.parse::<u64>().unwrap_or(0));
    let health = ensure_at(daemon_url(), ms, false, || {
        launch(Command::new(env::current_exe()?))
    })
    .await?;
    verify(&health).await?;
    Ok(health)
}

/// A busy older daemon can still open the session when it speaks the same protocol.
/// An agent may need the user's answer before the update can proceed.
pub async fn ensure_desktop_daemon(engine: &Path, path: &OsStr) -> Result<bool> {
    let health = ensure_at(daemon_url(), 3750, true, || {
        ensure!(!stopped(), "The user stopped Fern.");
        let mut command = Command::new(engine);
        command.env("PATH", path);
        launch(command)
    })
    .await?;
    desktop_ready(health).await
}

async fn desktop_ready(health: Value) -> Result<bool> {
    if health["fern"].as_str().is_some_and(older) {
        if health["protocol"] != crate::local::PROTOCOL {
            return Ok(false);
        }
        let local = crate::local::request("health", json!({})).await?;
        ensure!(
            local["fern"] == health["fern"] && local["protocol"] == health["protocol"],
            "The older daemon does not match this Fern home."
        );
        return Ok(true);
    }
    verify(&health).await?;
    Ok(true)
}

pub const OLDER_DAEMON: &str = "An older Fern is still running. Finish its agents, then run fern stop with the older CLI and reopen the app.";

/// Only the owner socket identifies a daemon in this home. Either socket can outlive its server.
async fn health(base: &str) -> Result<Option<Value>> {
    let probe = async || {
        get(base, "health")
            .await
            .ok()
            .filter(|h| h["fern"].is_string())
    };
    let health = probe().await;
    if health.is_none()
        && base == daemon_url()
        && let Ok(local) = crate::local::request("health", json!({})).await
        && local["fern"].is_string()
    {
        // A new daemon could have started between the two probes.
        return Ok(Some(probe().await.context(OLDER_DAEMON)?));
    }
    Ok(health)
}

async fn ensure_at(
    base: &str,
    ms: u64,
    desktop: bool,
    start: impl Fn() -> Result<()>,
) -> Result<Value> {
    ensure!(
        (1..=9_007_199_254_740_991).contains(&ms),
        "FERN_DAEMON_TIMEOUT_MS must be a positive integer."
    );
    tokio::time::timeout(Duration::from_millis(ms), async {
        let mut launched = false;
        let mut retiring = false;
        loop {
            if let Some(health) = health(base).await?
                && let Some(v) = health["fern"].as_str()
            {
                if !older(v) || !desktop && health.get("protocol").is_some() {
                    return Ok(health);
                }
                if !retiring {
                    retiring = match retire(base, v).await {
                        Ok(stopped) => stopped,
                        Err(error) if desktop => return Err(error),
                        Err(_) => return Ok(health),
                    };
                    if !retiring {
                        return Ok(health);
                    }
                }
            } else if !launched {
                start()?;
                launched = true;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .with_context(|| {
        format!("the Fern daemon did not answer within {ms} ms. Check ports 4318 and 4319.")
    })?
}

async fn callback_open() -> bool {
    tokio::net::TcpStream::connect(("127.0.0.1", crate::ports().http))
        .await
        .is_ok()
}

pub async fn stop() -> Result<()> {
    let Some(health) = health(daemon_url()).await? else {
        ensure!(
            !callback_open().await,
            "the service on port {} does not answer in {}, so it keeps running.",
            crate::ports().http,
            String::from_utf8_lossy(&home())
        );
        mark_stopped();
        println!("  Nothing running.");
        return Ok(());
    };
    let state = get(daemon_url(), "status").await.unwrap_or_default();
    let working = state["workers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w["status"] == "working" || w["pid"].is_number())
        .count();
    let response = crate::local::http()
        .post(format!("{}/stop", daemon_url()))
        .header("x-fern-stop", "1")
        .header("x-fern-home", home())
        .timeout(Duration::from_secs(3))
        .send()
        .await?;
    ensure!(
        response.status() != 421,
        "the daemon on port {} belongs to another folder than {}, so it keeps running. Set FERN_HOME, \
         FERN_HTTP_PORT and FERN_OTLP_PORT as for the daemon you want to stop.",
        crate::ports().http,
        String::from_utf8_lossy(&home())
    );
    ensure!(response.status() == 204, "the daemon refused to stop");
    // An older daemon does not do it, and the app may wait for its end.
    mark_stopped();
    let deadline = Instant::now() + Duration::from_secs(5);
    // The browser listener and private API shut down independently. A new daemon
    // needs the port even while the previous one is still cleaning up agents.
    while get(daemon_url(), "health").await.is_ok() || callback_open().await {
        if Instant::now() > deadline {
            bail!("the daemon is still running")
        }
        sleep(Duration::from_millis(50)).await;
    }
    println!(
        "  Stopped daemon, {working} agents and {} viewers.",
        health["viewers"].as_u64().unwrap_or(0)
    );
    Ok(())
}

/// `agent` names the worker whose Claude process ran the hook. The Orchestrator has none.
pub async fn hook(run: &str, agent: Option<&str>) -> Result<()> {
    let body = crate::wire::single(tokio::io::stdin()).await?;
    let msg: Value = serde_json::from_str(&body)?;
    if msg["tool_name"] == "mcp__fern__milestones" {
        if msg["agent_id"].is_string() && msg["tool_input"].get("agent").is_none() {
            let mut input = msg["tool_input"].as_object().cloned().unwrap_or_default();
            input.insert("agent".into(), msg["agent_id"].clone());
            // The client goes on without the answer, so a closed output is no failure.
            let _ = writeln!(
                std::io::stdout(),
                "{}",
                json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":input}})
            );
        }
    } else {
        let mut request = crate::local::http().post(format!("{}/hook", daemon_url()));
        if let Some(agent) = agent {
            request = request.header("x-fern-agent", agent);
        }
        request
            .header("x-fern-run", run)
            .header("content-type", "application/json")
            .body(body)
            .timeout(Duration::from_secs(2))
            .send()
            .await?
            .error_for_status()?;
    }
    Ok(())
}
pub async fn statusline() -> Result<()> {
    let data = crate::wire::single(tokio::io::stdin()).await?;
    let msg: Value = serde_json::from_str(&data)?;
    let mut rows = Vec::new();
    for (key, window) in [("five_hour", "5h"), ("seven_day", "week")] {
        let limit = &msg["rate_limits"][key];
        if let Some(used) = limit["used_percentage"].as_f64() {
            let resets = limit["resets_at"]
                .as_f64()
                .and_then(|s| chrono::DateTime::from_timestamp_millis((s * 1000.) as i64))
                .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            rows.push(json!({"plan":"Claude","window":window,"used":used.round().clamp(0.,100.) as i64,"resets_at":resets}));
        }
    }
    if !rows.is_empty() {
        let _ = crate::local::http()
            .post(format!("{}/usage", daemon_url()))
            .header("x-fern-claude", "1")
            .timeout(Duration::from_secs(2))
            .json(&json!({"version":1,"rows":rows}))
            .send()
            .await;
    }
    println!(
        "{}",
        msg["model"]["display_name"].as_str().unwrap_or_default()
    );
    Ok(())
}

enum Credentials {
    Fixed(String),
    Lead(tokio::sync::Mutex<crate::local::Registration>),
}

async fn send_rpc(
    url: &str,
    run: &str,
    agent: Option<&str>,
    worker_cwd: &str,
    credentials: &Credentials,
    mut msg: Value,
) -> Option<Value> {
    if agent.is_none()
        && msg["method"] == "tools/call"
        && msg["params"]["name"] == "task_queue"
        && let Some(Value::Array(tasks)) = msg.pointer_mut("/params/arguments/tasks")
    {
        // A long-lived daemon may have started in a different repository.
        // Resolve relative overrides beside the lead as well.
        for task in tasks.iter_mut().filter(|t| t.is_object()) {
            task["cwd"] = match task["cwd"].as_str() {
                Some(path) => json!(std::path::Path::new(worker_cwd).join(path)),
                None => worker_cwd.into(),
            };
        }
    }
    let id = msg.get("id");
    let send = async |secret: &str| {
        let mut request = api(url)
            .post(format!("{url}/mcp"))
            .header("x-fern-run", run)
            .header("x-fern-token", secret);
        if let Some(w) = agent {
            request = request.header("x-fern-agent", w);
        }
        request
            .json(&msg)
            .send()
            .await
            .context("Could not reach the Fern daemon.")
    };
    let exchange = async {
        let (token, instance) = match credentials {
            Credentials::Fixed(token) => (token.clone(), None),
            Credentials::Lead(state) => {
                let lead = state.lock().await;
                (lead.token.clone(), Some(lead.instance.clone()))
            }
        };
        let mut response = send(&token).await?;
        if response.status() == reqwest::StatusCode::FORBIDDEN {
            let denied = response.json::<Value>().await.unwrap_or_default();
            // A rejected call never reached dispatch. Do not replay an ambiguous
            // network failure or a refusal from the original daemon.
            let renewed = match credentials {
                Credentials::Lead(state)
                    if denied["instance"].is_string()
                        && denied["instance"].as_str() != instance.as_deref() =>
                {
                    let mut lead = state.lock().await;
                    if lead.token == token {
                        *lead = crate::local::lead(run, lead.desktop.then_some(worker_cwd)).await?;
                    }
                    lead.token.clone()
                }
                _ => bail!(
                    "{}",
                    denied["reason"]
                        .as_str()
                        .unwrap_or("The daemon refused this relay.")
                ),
            };
            response = send(&renewed).await?;
        }
        ensure!(
            response.status().is_success(),
            "The Fern daemon returned {}.",
            response.status()
        );
        if id.is_none() {
            return Ok::<_, anyhow::Error>(Value::Null);
        }
        response
            .json::<Value>()
            .await
            .context("Invalid reply from the Fern daemon.")
    }
    .await;
    let id = id?;
    Some(exchange.unwrap_or_else(
        |e| json!({"id":id,"jsonrpc":"2.0","error":{"code":-32000,"message":e.to_string()}}),
    ))
}
fn resolve_worker_cwd(path: Option<&str>) -> Result<String> {
    Ok(std::path::absolute(path.unwrap_or("."))?
        .to_str()
        .context("the workspace must be UTF-8")?
        .to_owned())
}

pub async fn relay(
    run: &str,
    agent: Option<&str>,
    worker_cwd: Option<&str>,
    channel: bool,
) -> Result<()> {
    ensure!(
        !channel || (agent.is_none() && worker_cwd.is_none()),
        "Only a terminal Orchestrator can enable --claude-channel."
    );
    let root = resolve_worker_cwd(worker_cwd)?;
    let credentials = if agent.is_some() {
        Credentials::Fixed(env::var("FERN_WORKER_TOKEN").context("Missing worker identity.")?)
    } else {
        ensure!(
            env::var_os("FERN_WORKER_TOKEN").is_none(),
            "Workers cannot register as the Orchestrator."
        );
        let lead = crate::local::lead(run, worker_cwd.map(|_| root.as_str())).await?;
        Credentials::Lead(tokio::sync::Mutex::new(lead))
    };
    relay_io(
        tokio::io::stdin(),
        channel,
        |msg| send_rpc(daemon_url(), run, agent, &root, &credentials, msg),
        |reply| {
            let mut output = std::io::stdout().lock();
            writeln!(output, "{reply}")?;
            output.flush()
        },
    )
    .await
}

fn batch(reply: &Value) -> Result<Vec<Value>> {
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .context("Missing batch")?;
    Ok(serde_json::from_str(text)?)
}

async fn relay_io<F: Future<Output = Option<Value>>>(
    input: impl tokio::io::AsyncRead + Unpin,
    channel: bool,
    send: impl Fn(Value) -> F,
    mut emit: impl FnMut(Value) -> std::io::Result<()>,
) -> Result<()> {
    use futures_util::{StreamExt, stream::FuturesUnordered};
    use tokio_util::sync::CancellationToken;
    let mut lines = crate::wire::lines(input);
    let mut requests = FuturesUnordered::new();
    let mut acknowledgements = FuturesUnordered::new();
    let mut acknowledged = CancellationToken::new();
    acknowledged.cancel();
    let mut active = std::collections::HashMap::<Value, CancellationToken>::new();
    let mut waiting_id = None;
    let mut capable = false;
    let mut initialized = false;
    let send = &send;
    let notifications = async_stream::stream! {
        let wait = json!({"jsonrpc":"2.0","id":"channel","method":"tools/call",
            "params":{"name":"worker_wait","arguments":{"timeout_s":20}}});
        loop {
            let response = send(wait.clone()).await.unwrap_or_default();
            match batch(&response) {
                Ok(rows) if !rows.is_empty() => {
                    let notification = json!({"jsonrpc":"2.0","method":"notifications/claude/channel",
                        "params":{"content":serde_json::to_string(&rows).unwrap()}});
                    yield (notification, rows)
                },
                Ok(_) => {},
                // An upgrade can interrupt a poll before the next daemon is ready.
                Err(_) => sleep(Duration::from_secs(1)).await,
            }
        }
    };
    tokio::pin!(notifications);
    loop {
        let (mut reply, rows) = tokio::select! {
            biased;
            line=lines.try_next(),if requests.len()<64=>{
                // EOF drops every forwarded request, including an outstanding long poll.
                let Some(line) = line? else {return Ok(())};
                if line.trim().is_empty() {continue}
                let Ok(mut msg) = serde_json::from_str::<Value>(&line) else {
                    emit(json!({"id":null,"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"}}))?;
                    continue;
                };
                match msg["method"].as_str() {
                    Some("initialize") => {
                        capable = channel && msg["params"]["capabilities"]["experimental"]["claude/channel"].is_object();
                    }
                    Some("notifications/initialized") => initialized = capable,
                    Some("notifications/cancelled") => {
                        if let Some(cancel) = active.get(&msg["params"]["requestId"]) {
                            cancel.cancel();
                        }
                    }
                    Some("fern/ack") => continue,
                    _ => {}
                }
                // Describe the delivery mode only when negotiated. This metadata
                // changes instructions and tool visibility, never authorization.
                if matches!(msg["method"].as_str(), Some("initialize" | "tools/list"))
                    && (msg["params"].is_null() || msg["params"].is_object())
                    && (msg["params"]["_meta"].is_null() || msg["params"]["_meta"].is_object())
                {
                    msg["params"]["_meta"]["fern/push"] = (if msg["method"] == "initialize" { capable } else { initialized }).into();
                }
                let waiting = msg["method"] == "tools/call" && msg["params"]["name"] == "worker_wait";
                let cancel = CancellationToken::new();
                let id = msg.get("id").cloned();
                if waiting {
                    if initialized || waiting_id.is_some() {
                        emit(json!({"id":id,"jsonrpc":"2.0","error":{"code":-32000,"message":"This Orchestrator already has an inbox consumer."}}))?;
                        continue
                    }
                    waiting_id = id.clone();
                }
                if let Some(id) = &id {
                    active.insert(id.clone(), cancel.clone());
                }
                let ready = acknowledged.clone();
                requests.push(async move {
                    let reply = tokio::select! {
                        biased;
                        _ = cancel.cancelled() => None,
                        reply = async {
                            if waiting {
                                ready.cancelled().await;
                            }
                            send(msg).await
                        } => reply,
                    };
                    (id, waiting, reply)
                });
                continue
            },
            Some((id,waiting,reply))=requests.next(),if !requests.is_empty()=>{
                if let Some(id) = id {
                    active.remove(&id);
                }
                if waiting {
                    waiting_id = None;
                }
                let Some(reply) = reply else {continue};
                let rows = if waiting {batch(&reply).unwrap_or_default()} else {Vec::new()};
                (reply, rows)
            },
            Some(())=acknowledgements.next(),if !acknowledgements.is_empty()=>continue,
            row=notifications.next(),if initialized && waiting_id.is_none() && acknowledged.is_cancelled()=>match row {
                Some(row) => row,
                None => { initialized = false; continue; }
            },
        };
        if channel && reply["result"]["protocolVersion"].is_string() {
            reply["result"]["capabilities"]["experimental"]["claude/channel"] = json!({});
        }
        emit(reply)?;
        if let Some(last) = rows.last() {
            // Failed output or a cancelled request never reaches this point.
            let ack = json!({"jsonrpc":"2.0","id":"ack","method":"fern/ack","params":{"through":last["seq"]}});
            // Retrying this cursor is idempotent. Pause only inbox reads,
            // leaving the rest of the lead's tools and EOF responsive.
            acknowledged = CancellationToken::new();
            let ready = acknowledged.clone();
            acknowledgements.push(async move {
                loop {
                    let reply =
                        tokio::time::timeout(Duration::from_secs(5), send(ack.clone())).await;
                    if matches!(reply, Ok(Some(ref m)) if m["result"].is_object()) {
                        ready.cancel();
                        break;
                    }
                    sleep(Duration::from_secs(1)).await;
                }
            });
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(start_paused = true)]
    async fn slow_and_failed_acks_pause_only_the_inbox() {
        use tokio::io::AsyncWriteExt;
        let (input, mut client) = tokio::io::duplex(512);
        let (tx, mut output) = tokio::sync::mpsc::unbounded_channel();
        let (attempt, mut attempts) = tokio::sync::mpsc::unbounded_channel();
        let relay = tokio::spawn(async move {
            let count = std::sync::atomic::AtomicUsize::new(0);
            relay_io(
                input,
                false,
                |msg| {
                    let count = &count;
                    let attempt = &attempt;
                    async move {
                        match msg["method"].as_str().unwrap() {
                            "tools/call" if msg["id"] == 1 => Some(
                                json!({"id":1,"result":{"content":[{"text":"[{\"seq\":7}]"}]}}),
                            ),
                            "tools/call" => {
                                assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 3);
                                Some(json!({"id":3,"result":{"content":[{"text":"[]"}]}}))
                            }
                            "fern/ack" => {
                                assert_eq!(msg["params"]["through"], 7);
                                let n = count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                                attempt.send(n).unwrap();
                                match n {
                                    1 => std::future::pending().await,
                                    2 => Some(json!({"error":{}})),
                                    _ => Some(json!({"result":{}})),
                                }
                            }
                            "ping" => Some(json!({"id":2,"result":{}})),
                            _ => unreachable!(),
                        }
                    }
                },
                |row| {
                    tx.send(row).unwrap();
                    Ok(())
                },
            )
            .await
            .unwrap()
        });
        let wait = |id| {
            format!(
                "{}\n",
                json!({"id":id,"method":"tools/call","params":{"name":"worker_wait"}})
            )
        };
        client.write_all(wait(1).as_bytes()).await.unwrap();
        assert_eq!(output.recv().await.unwrap()["id"], 1);
        assert_eq!(attempts.recv().await, Some(1));
        client.write_all(wait(3).as_bytes()).await.unwrap();
        client
            .write_all(b"{\"id\":2,\"method\":\"ping\"}\n")
            .await
            .unwrap();
        assert_eq!(output.recv().await.unwrap()["id"], 2);
        assert!(attempts.try_recv().is_err());
        assert_eq!(attempts.recv().await, Some(2));
        assert_eq!(attempts.recv().await, Some(3));
        assert_eq!(output.recv().await.unwrap()["id"], 3);
        drop(client);
        relay.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn channel_requires_opt_in_and_initialization_and_ends_on_eof() {
        use tokio::io::AsyncWriteExt;
        for (enabled, declared) in [(false, true), (true, false), (true, true)] {
            let (input, mut client) = tokio::io::duplex(512);
            let (tx, mut output) = tokio::sync::mpsc::unbounded_channel();
            let relay = tokio::spawn(async move {
                let polls = std::sync::atomic::AtomicUsize::new(0);
                relay_io(input, enabled, |msg| {
                    let polls = &polls;
                    async move {
                    match msg["method"].as_str().unwrap() {
                        "initialize" => {
                            assert_eq!(msg["params"]["_meta"]["fern/push"], enabled && declared);
                            Some(json!({"id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}))
                        },
                        "notifications/initialized" => None,
                        "fern/ack" => {
                            assert_eq!(msg["params"]["through"],2);
                            Some(json!({"result":{}}))
                        }
                        "tools/call" => {
                            assert!(enabled && declared);
                            assert_eq!(msg["params"]["name"],"worker_wait");
                            if polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                                return Some(json!({"error":{"message":"daemon restarting"}}));
                            }
                            tokio::task::yield_now().await;
                            let batch = json!([{"kind":"note","seq":1},{"kind":"question","seq":2}]);
                            Some(json!({"result":{"content":[{"type":"text","text":batch.to_string()}]}}))
                        }
                        _ => unreachable!(),
                    }
                }}, |reply| {tx.send(reply).unwrap(); Ok(())}).await.unwrap()
            });
            client
                .write_all(if declared {
                    br#"{"id":1,"method":"initialize","params":{"capabilities":{"experimental":{"claude/channel":{}}}}}
"#
                } else {
                    br#"{"id":1,"method":"initialize"}
"#
                })
                .await
                .unwrap();
            let init = output.recv().await.unwrap();
            assert_eq!(
                init["result"]["capabilities"]["experimental"]["claude/channel"].is_object(),
                enabled
            );
            // Keep stdin open and let the notification future run. Immediate
            // EOF wins the biased select and would mask an unauthorized poll.
            let quiet = Duration::from_secs(2);
            assert!(tokio::time::timeout(quiet, output.recv()).await.is_err());
            client
                .write_all(b"{\"method\":\"notifications/initialized\"}\n")
                .await
                .unwrap();
            if enabled && declared {
                let row = tokio::time::timeout(quiet, output.recv())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row["method"], "notifications/claude/channel");
                assert!(row.get("id").is_none());
                let batch: Vec<Value> =
                    serde_json::from_str(row["params"]["content"].as_str().unwrap()).unwrap();
                assert_eq!(batch.len(), 2);
                assert_eq!(batch[1]["kind"], "question");
            } else {
                assert!(tokio::time::timeout(quiet, output.recv()).await.is_err());
            }
            drop(client);
            tokio::time::timeout(Duration::from_secs(1), relay)
                .await
                .unwrap()
                .unwrap();
            if !enabled || !declared {
                assert!(output.recv().await.is_none());
            }
        }
        assert!(relay("r", Some("w1"), None, true).await.is_err());
        assert!(relay("r", None, Some("/workspace"), true).await.is_err());
    }

    #[tokio::test]
    async fn cancelled_and_unflushed_waits_survive_and_idle_upgrade_ends_a_poll() -> Result<()> {
        use crate::{
            daemon::{self, messages::message},
            store::Store,
        };
        use tokio::io::AsyncWriteExt;
        let app = daemon::Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            Default::default(),
            None,
        );
        let lead = app.connect_lead("r", false, std::process::id() as i32)?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let router = daemon::routes(app.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let watch = |n: usize| {
            let url = &url;
            async move {
                while get(url, "health").await.unwrap()["viewers"] != n {
                    sleep(Duration::from_millis(10)).await;
                }
            }
        };
        let poll = |id: i32| {
            format!(
                "{}\n",
                json!({"id":id,"method":"tools/call","params":{"name":"worker_wait","arguments":{"timeout_s":600}}})
            )
        };
        let auth = Credentials::Fixed(lead.secret.clone());
        let send = |msg| send_rpc(&url, "r", None, ".", &auth, msg);
        let (input, mut client) = tokio::io::duplex(512);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let exchange = relay_io(input, false, send, |row| {
            tx.send(row).unwrap();
            Ok(())
        });
        let caller = async {
            client.write_all(poll(1).as_bytes()).await?;
            watch(1).await;
            client
                .write_all(
                    b"{\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":1}}\n",
                )
                .await?;
            watch(0).await;
            app.record(|_| Ok(vec![message("r", "w1", "lead", "question", "still here")]))
                .await?;
            let (broken, mut caller) = tokio::io::duplex(512);
            caller.write_all(poll(2).as_bytes()).await?;
            let failed = relay_io(broken, false, send, |_| {
                Err(std::io::ErrorKind::BrokenPipe.into())
            })
            .await;
            assert!(failed.is_err());
            client.write_all(poll(3).as_bytes()).await?;
            let received = rx.recv().await.unwrap();
            assert_eq!(received["id"], 3);
            assert_eq!(batch(&received)?[0]["text"], "still here");
            client.write_all(poll(4).as_bytes()).await?;
            watch(1).await;
            assert!(
                app.store
                    .pending_messages("r".into(), crate::now_ms())
                    .await?
                    .0
                    .is_empty()
            );
            assert!(retire(&url, VERSION).await?);
            let ended = rx.recv().await.unwrap();
            assert_eq!(ended["id"], 4);
            assert!(batch(&ended)?.is_empty());
            drop(client);
            Ok::<_, anyhow::Error>(())
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::try_join!(exchange, caller)
        })
        .await??;
        server.abort();
        app.store.close().await
    }

    #[tokio::test]
    async fn a_restarted_daemon_renews_one_lead_for_concurrent_calls() -> Result<()> {
        use crate::{daemon, local, store::Store};
        let cwd = tempfile::tempdir()?;
        let path = cwd.path().to_str().unwrap();
        let first = daemon::Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            Default::default(),
            None,
        );
        let old = tokio::spawn(local::serve(local::listen(&state_dir())?, first.clone()));
        let auth = Credentials::Lead(tokio::sync::Mutex::new(local::lead("r", Some(path)).await?));
        first.stop.cancel();
        old.abort();
        first.store.close().await?;

        let app = daemon::Daemon::new(
            Store::open(":memory:".as_ref()).await?,
            Default::default(),
            None,
        );
        let ipc = tokio::spawn(local::serve(local::listen(&state_dir())?, app.clone()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let server = tokio::spawn(axum::serve(listener, daemon::routes(app.clone())).into_future());
        let call = |id| {
            send_rpc(
                &url,
                "r",
                None,
                path,
                &auth,
                json!({"id":id,"method":"ping"}),
            )
        };
        let (a, b) = tokio::join!(call(1), call(2));
        assert_eq!(a.unwrap()["result"], json!({}));
        assert_eq!(b.unwrap()["result"], json!({}));
        let Credentials::Lead(state) = &auth else {
            unreachable!()
        };
        {
            let mut lead = state.lock().await;
            assert_eq!(lead.instance, app.instance);
            assert!(lead.desktop);
            lead.token = "revoked".into();
        }
        let refused = call(3).await.unwrap();
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("no longer registered"),
            "{refused}"
        );
        server.abort();
        ipc.abort();
        app.stop.cancel();
        app.store.close().await
    }

    #[tokio::test]
    async fn relay_attaches_scope_and_handles_notifications() {
        use axum::{Json, Router, http::HeaderMap, routing::post};
        let app = Router::new().route(
            "/mcp",
            post(|h: HeaderMap, Json(msg): Json<Value>| async move {
                assert_eq!(h["x-fern-run"], "r1");
                assert_eq!(h["x-fern-agent"], "w2");
                assert_eq!(h["x-fern-token"], "worker");
                Json(json!({"id":msg["id"],"result":{}}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        assert_eq!(
            send_rpc(
                &url,
                "r1",
                Some("w2"),
                ".",
                &Credentials::Fixed("worker".into()),
                json!({"id":"a"})
            )
            .await
            .unwrap()["id"],
            "a"
        );
        assert!(
            send_rpc(
                &url,
                "r1",
                Some("w2"),
                ".",
                &Credentials::Fixed("worker".into()),
                json!({})
            )
            .await
            .is_none()
        );
        server.abort();
    }

    #[tokio::test]
    async fn terminal_and_desktop_task_queues_use_the_lead_directory() {
        use axum::{Json, Router, routing::post};
        let app = Router::new().route("/mcp", post(|msg: Json<Value>| async move { msg }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let auth = Credentials::Fixed("key".into());
        let send = |msg: &Value, agent, cwd| send_rpc(&url, "r1", agent, cwd, &auth, msg.clone());
        let mut start = json!({
            "id":7, "jsonrpc":"2.0", "method":"tools/call",
            "params":{"name":"task_queue","arguments":{"tasks":[
                {"title":"Edit","prompt":"Fix this","kind":"implement"}
            ]}}
        });
        let local = resolve_worker_cwd(None).unwrap();
        assert_eq!(std::path::Path::new(&local), env::current_dir().unwrap());
        let chat = resolve_worker_cwd(Some("/another chat/文")).unwrap();
        for cwd in [local.as_str(), chat.as_str()] {
            let mut expected = start.clone();
            expected["params"]["arguments"]["tasks"][0]["cwd"] = cwd.into();
            assert_eq!(send(&start, None, cwd).await.unwrap(), expected);
        }
        let cwd = "/chat";
        assert_eq!(send(&start, Some("w2"), cwd).await.unwrap(), start);
        for path in ["/other worktree", "../sibling"] {
            start["params"]["arguments"]["tasks"][0]["cwd"] = path.into();
            let mut expected = start.clone();
            expected["params"]["arguments"]["tasks"][0]["cwd"] =
                json!(std::path::Path::new(cwd).join(path));
            assert_eq!(send(&start, None, cwd).await.unwrap(), expected);
        }
        start["params"]["arguments"] = json!([]);
        assert_eq!(send(&start, None, cwd).await.unwrap(), start);
        start["params"] = json!({"name":"worker_send","arguments":{"worker":"w2","message":"Go"}});
        assert_eq!(send(&start, None, cwd).await.unwrap(), start);
        server.abort();
    }
}

#[cfg(test)]
mod startup {
    use super::*;
    use axum::{
        Json, Router,
        extract::State,
        http::{HeaderMap, StatusCode},
        routing::{get, post},
    };
    use std::sync::{Arc, Mutex};
    struct Service {
        version: Option<&'static str>,
        workers: Value,
        stops: usize,
        launches: usize,
        protocol: bool,
        /// How often it still answers after a stop.
        leaving: Option<usize>,
    }
    type Shared = Arc<Mutex<Service>>;

    #[tokio::test]
    async fn replace_only_older_verified_idle_daemons() {
        let state = Arc::new(Mutex::new(Service {
            version: Some("0.9.0"),
            workers: Value::Null,
            stops: 0,
            launches: 0,
            protocol: false,
            leaving: None,
        }));
        let app = Router::new()
            .route(
                "/health",
                get(|State(s): State<Shared>| async move {
                    let mut service = s.lock().unwrap();
                    // One that was stopped still answers for a moment.
                    if let Some(left) = service.leaving {
                        service.leaving = left.checked_sub(1);
                        if left == 0 {
                            service.version = None;
                        }
                    }
                    service
                        .version
                        .map(|v| {
                            let mut health = json!({"fern":v,"viewers":2});
                            if service.protocol {
                                health["protocol"] = crate::local::PROTOCOL.into();
                            }
                            Json(health)
                        })
                        .ok_or(StatusCode::SERVICE_UNAVAILABLE)
                }),
            )
            .route(
                "/status",
                get(|State(s): State<Shared>| async move {
                    Json(json!({"workers":s.lock().unwrap().workers}))
                }),
            )
            .route(
                "/stop",
                post(|State(s): State<Shared>, headers: HeaderMap| async move {
                    assert_eq!(headers["x-fern-stop"], "1");
                    assert_eq!(headers["x-fern-if-idle"], "0.9.0");
                    let mut service = s.lock().unwrap();
                    if service.protocol && !service.workers.as_array().unwrap().is_empty() {
                        // Work began between the status check and the guarded stop.
                        service.workers = json!([]);
                        return StatusCode::CONFLICT;
                    }
                    service.stops += 1;
                    service.leaving = Some(2);
                    StatusCode::NO_CONTENT
                }),
            )
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let launch = || {
            let mut s = state.lock().unwrap();
            assert!(s.version.is_none());
            s.launches += 1;
            s.version = Some(VERSION);
            Ok(())
        };
        for workers in [
            Value::Null,
            json!([{}]),
            json!([{"status":"working","pid":null}]),
            json!([{"status":"idle","pid":7}]),
        ] {
            state.lock().unwrap().workers = workers;
            assert_eq!(
                ensure_at(&base, 2000, false, launch).await.unwrap()["fern"],
                "0.9.0"
            );
        }
        state.lock().unwrap().workers = json!([{"status":"idle","pid":null}]);
        for version in [VERSION, "999.0.0", "unknown"] {
            state.lock().unwrap().version = Some(version);
            assert_eq!(
                ensure_at(&base, 2000, false, launch).await.unwrap()["viewers"],
                2
            );
        }
        assert_eq!(state.lock().unwrap().stops, 0);
        state.lock().unwrap().version = Some("0.9.0");
        assert_eq!(
            ensure_at(&base, 2000, false, launch).await.unwrap()["fern"],
            VERSION
        );
        {
            let mut s = state.lock().unwrap();
            assert_eq!((s.stops, s.launches), (1, 1));
            // An old Desktop daemon can speak the same IPC protocol.
            s.protocol = true;
            s.version = Some("0.9.0");
            s.workers = json!([{"status":"working","pid":7}]);
        }
        assert_eq!(
            ensure_at(&base, 2000, true, launch).await.unwrap()["fern"],
            "0.9.0"
        );
        {
            let mut s = state.lock().unwrap();
            s.workers = json!([{"status":"waiting","pid":null}]);
        }
        let health = ensure_at(&base, 2000, true, launch).await.unwrap();
        assert_eq!(health["fern"], "0.9.0");
        let listener = crate::local::listen(&state_dir()).unwrap();
        let answer = health.clone();
        let ipc = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut client, _) = listener.accept().await.unwrap();
            let mut body = vec![0; client.read_u32().await.unwrap() as usize];
            client.read_exact(&mut body).await.unwrap();
            let reply = json!({"ok":true,"data":answer}).to_string();
            client.write_u32(reply.len() as u32).await.unwrap();
            client.write_all(reply.as_bytes()).await.unwrap();
        });
        assert!(
            desktop_ready(health).await.unwrap(),
            "open the waiting session"
        );
        ipc.await.unwrap();
        assert_eq!(state.lock().unwrap().stops, 1);
        state.lock().unwrap().workers = json!([{"status":"idle","pid":null}]);
        assert_eq!(
            ensure_at(&base, 2000, true, launch).await.unwrap()["fern"],
            "0.9.0"
        );
        assert_eq!(state.lock().unwrap().launches, 1);
        assert_eq!(
            ensure_at(&base, 2000, true, launch).await.unwrap()["fern"],
            VERSION
        );
        let s = state.lock().unwrap();
        assert_eq!((s.stops, s.launches), (2, 2));
        server.abort();
    }

    #[tokio::test]
    async fn startup_timeout_launches_once_and_never_stops_unrelated_service() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/health", get(|| async { Json(json!({"ok":true})) }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let count = std::cell::Cell::new(0);
        let launch = || {
            count.set(count.get() + 1);
            Ok(())
        };
        assert!(ensure_at(&base, 0, false, launch).await.is_err());
        let err = ensure_at(&base, 250, false, launch).await.unwrap_err();
        assert!(err.to_string().contains("within 250 ms"));
        assert_eq!(count.get(), 1);
        server.abort();
    }
}
