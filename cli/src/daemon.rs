//! A single serialized log boundary between ingestion, replay and live publication.
use crate::{
    VERSION, account, callback::Callbacks, ingest::Ingest, now_ms, store::Store, usage::Usage,
    workers::Workers,
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    os::unix::fs::DirBuilderExt,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    sync::{Mutex, broadcast},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

type App = Arc<Daemon>;
type Params = HashMap<String, String>;
type Reply = std::result::Result<Response, (StatusCode, String)>;
fn bad(e: impl ToString) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, e.to_string())
}
fn header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers.get(key)?.to_str().ok().filter(|s| !s.is_empty())
}
fn reply(v: Value) -> Response {
    ([("cache-control", "no-store")], Json(v)).into_response()
}

pub(crate) mod messages;
mod relay;
pub(crate) use relay::Connection;
mod files;
pub(crate) mod folders;
pub(crate) mod notes;
mod signals;
mod task_list;
use crate::{store::tasks::Task, tasks::LEAD};
use signals::Turn;

struct Log {
    ingest: Ingest,
    milestones: BTreeMap<(String, String), Value>,
    tasks: BTreeMap<(String, String), task_list::Task>,
    turns: BTreeMap<(String, String), Turn>,
}
pub(crate) struct Daemon {
    pub(crate) instance: String,
    log: Mutex<Log>,
    /// The runs as the log last knew them, so a slow database never holds up `/status`.
    live: std::sync::Mutex<Vec<Value>>,
    /// Held while agents of an earlier daemon are restored. Every call but `/health` waits.
    pub(crate) restoring: Arc<tokio::sync::RwLock<()>>,
    pub(crate) refused: std::sync::Mutex<crate::tasks::Refused>,
    pub(crate) queue_wake: Arc<tokio::sync::Notify>,
    decoding: Arc<Mutex<()>>,
    pub(crate) store: Store,
    publish: broadcast::Sender<Arc<Value>>,
    callbacks: Callbacks,
    pub(crate) workers: Workers,
    pub(crate) usage: Usage,
    pub(crate) session: crate::session::Gate,
    pub(crate) awake: crate::awake::Awake,
    requests: AtomicUsize,
    relays: relay::Relays,
    files: files::Watches,
    folders: folders::Folders,
    note: Option<String>,
    pub(crate) stop: CancellationToken,
}

impl Daemon {
    pub(crate) fn new(store: Store, windows: HashMap<String, i64>, note: Option<String>) -> App {
        let app = Arc::new(Self {
            instance: uuid::Uuid::new_v4().to_string(),
            decoding: Arc::default(),
            refused: Default::default(),
            live: std::sync::Mutex::default(),
            restoring: Arc::default(),
            queue_wake: Arc::default(),
            log: Mutex::new(Log {
                ingest: Ingest::new(windows),
                milestones: BTreeMap::new(),
                tasks: BTreeMap::new(),
                turns: BTreeMap::new(),
            }),
            publish: broadcast::channel(8192).0,
            callbacks: Callbacks::default(),
            workers: Workers::default(),
            usage: Usage::default(),
            session: Default::default(),
            awake: Default::default(),
            store,
            requests: AtomicUsize::new(0),
            relays: relay::Relays::default(),
            files: files::Watches::default(),
            folders: folders::Folders::new(),
            note,
            stop: CancellationToken::new(),
        });
        app.start_dispatcher();
        app
    }
    /// Runs a pass when something wakes the queue, and every minute to retry what was refused.
    /// A pass that broke off is tried again sooner. One that waits for a slow start holds up no other.
    fn start_dispatcher(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (wake, stop) = (self.queue_wake.clone(), self.stop.clone());
        let app = Arc::downgrade(self);
        runtime.spawn(async move {
            const MINUTE: Duration = Duration::from_secs(60);
            let mut passes = FuturesUnordered::new();
            let mut retry: Option<Instant> = None;
            let mut pause = Duration::from_secs(1);
            loop {
                #[cfg(test)]
                {
                    *crate::tasks::RESTS.lock().unwrap() = passes.is_empty().then_some(retry);
                }
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = wake.notified() => {}
                    _ = tokio::time::sleep_until(retry.unwrap_or_else(Instant::now)), if retry.is_some() => {}
                    // A panic ends its own pass, not the queue.
                    Some(pass) = passes.next() => {
                        let pass: Result<Result<bool>, _> = pass;
                        let wait = match pass.unwrap_or_else(|_| Err(anyhow::anyhow!("internal error"))) {
                            Ok(again) => {
                                pause = Duration::from_secs(1);
                                again.then_some(MINUTE)
                            }
                            Err(error) => {
                                eprintln!("fern: could not start queued tasks: {error}");
                                let now = pause;
                                pause = (pause * 2).min(MINUTE);
                                Some(now)
                            }
                        };
                        let next = wait.map(|wait| Instant::now() + wait);
                        retry = retry.into_iter().chain(next).min();
                        continue;
                    }
                }
                retry = None;
                let Some(app) = app.upgrade() else { break };
                passes.push(tokio::spawn(async move { app.dispatch().await }));
            }
        });
    }
    pub(crate) async fn record(
        &self,
        make: impl FnOnce(&mut Ingest) -> Result<Vec<Value>>,
    ) -> Result<Option<i64>> {
        self.record_with(Vec::new(), make).await
    }
    /// Stores rows together with the tasks they change, so a daemon that is killed leaves neither
    /// an agent without its claim nor a finished task without its result.
    pub(crate) async fn record_with(
        &self,
        mut tasks: Vec<Task>,
        make: impl FnOnce(&mut Ingest) -> Result<Vec<Value>>,
    ) -> Result<Option<i64>> {
        let now = now_ms();
        for task in &mut tasks {
            task.updated_ms = now;
        }
        let runs: std::collections::BTreeSet<_> = tasks.iter().map(|t| t.run.clone()).collect();
        let mut changed: Vec<_> = tasks.iter().map(|t| json!({"task":t.wire()})).collect();
        let mut log = self.log.lock().await;
        let messages = make(&mut log.ingest)?;
        *self.live.lock().unwrap() = log.ingest.live_runs();
        if messages.is_empty() && tasks.is_empty() {
            return Ok(None);
        }
        let mut message_seq = None;
        let written = self.store.write_with(messages, tasks).await?;
        // A viewer meets an agent before the task it claimed, and a finished task before its result.
        let mut rows = Vec::with_capacity(written.len() + changed.len());
        for m in written {
            if m.get("msg").is_some() || m["event"]["kind"] == "agent_end" {
                rows.append(&mut changed);
            }
            rows.push(m);
        }
        rows.append(&mut changed);
        for m in rows {
            if let Some(message) = m.get("msg")
                && message.get("copy_of").is_none()
                && m.get("again").is_none()
            {
                message_seq = message["seq"].as_i64();
            }
            log.observe_task(&m);
            if let Some(step) = m.get("milestone") {
                log.milestones.insert(
                    (
                        step["run_id"].as_str().unwrap_or_default().into(),
                        step["agent_id"].as_str().unwrap_or_default().into(),
                    ),
                    m.clone(),
                );
            }
            if let Some(event) = m.get("event") {
                self.workers.observe(event);
                log.turn(event);
            }
            self.session.ring(&m);
            let _ = self.publish.send(Arc::new(m));
        }
        drop(log);
        for run in runs {
            self.publish_queue(&run).await;
        }
        Ok(message_seq)
    }
    /// Repeats a write until the ledger takes it. What an agent did must not be lost to a lock or a
    /// full disk, so whoever saves it waits. A daemon that stops gives up and resumes later.
    pub(crate) async fn persist<T, F: Future<Output = Result<T>>>(
        &self,
        mut write: impl FnMut() -> F,
    ) -> Result<T> {
        let mut pause = Duration::from_millis(100);
        loop {
            let error = match write().await {
                Err(error) if crate::store::unavailable(&error) => error,
                result => return result,
            };
            eprintln!("fern: the ledger is unavailable: {error}");
            tokio::select! {
                _ = self.stop.cancelled() => return Err(error),
                _ = tokio::time::sleep(pause) => {}
            }
            pause = (pause * 2).min(Duration::from_secs(5));
        }
    }
    /// Flags a question for the viewers, which show it as waiting on the user.
    pub(crate) async fn refer_to_user(&self, run: &str, args: &Value) -> Result<Value> {
        signals::only(args, &["agent", "seq"])?;
        let agent = args["agent"]
            .as_str()
            .context("Name the agent that asked.")?;
        let seq = args["seq"]
            .as_i64()
            .context("Set seq to the question sequence.")?;
        let _log = self.log.lock().await;
        let rows = self
            .store
            .refer_question(run.into(), agent.into(), seq)
            .await?;
        for row in rows {
            let _ = self.publish.send(Arc::new(row));
        }
        Ok(json!({"agent":agent,"seq":seq,"referred":true}))
    }
    /// Tells the viewers that the user replied to these questions. They stay open for who asked.
    pub(crate) async fn end_referrals(&self, run: &str, asked: Vec<i64>) -> Result<()> {
        let _log = self.log.lock().await;
        for row in self.store.end_referrals(run.into(), asked).await? {
            let _ = self.publish.send(Arc::new(row));
        }
        Ok(())
    }
    pub(crate) async fn publish_row(&self, row: Value) {
        let _log = self.log.lock().await;
        let _ = self.publish.send(Arc::new(row));
    }
    /// The live details of one agent: route, workspace, progress, stage and cost.
    pub(crate) async fn agent_row(&self, run: &str, id: &str) -> Option<Value> {
        let worker = self.workers.resolved_row(run, id)?;
        Some(self.log.lock().await.agent_row(run, worker))
    }
    pub(crate) async fn restore_milestone(&self, run: &str, agent: &str, progress: &Value) {
        let mut row = progress.clone();
        row["run_id"] = run.into();
        row["agent_id"] = agent.into();
        let mut log = self.log.lock().await;
        log.milestones
            .insert((run.into(), agent.into()), json!({"milestone":row}));
    }
    pub(crate) async fn restore_task(&self, agent: Value) {
        let mut log = self.log.lock().await;
        log.observe_task(&json!({"agent":agent}));
    }
    pub(crate) async fn driver(&self, run: &str) -> Value {
        self.log.lock().await.ingest.driver_of(run)
    }
    async fn sweep(&self) -> Result<()> {
        let keep = self
            .workers
            .list()
            .into_iter()
            .filter(|w| {
                matches!(w["status"].as_str(), Some("working" | "waiting")) || !w["pid"].is_null()
            })
            .filter_map(|w| w["run"].as_str().map(String::from))
            .chain(self.session.run())
            .chain(self.connected_runs())
            .collect();
        let mut log = self.log.lock().await;
        let now = now_ms();
        let expired: HashSet<_> = self.store.prune(now, keep).await?.into_iter().collect();
        log.ingest.prune(now, &expired);
        *self.live.lock().unwrap() = log.ingest.live_runs();
        self.workers.prune(&expired);
        log.milestones.retain(|(id, _), _| !expired.contains(id));
        log.tasks.retain(|(id, _), _| !expired.contains(id));
        log.turns.retain(|(id, _), _| !expired.contains(id));
        drop(log);
        let root = crate::workspace::root()?;
        let active = |run: &str| {
            self.lead_connected(run)
                || self.session.run().as_deref() == Some(run)
                || self.workers.list().iter().any(|w| {
                    w["run"] == run && matches!(w["status"].as_str(), Some("waiting" | "working"))
                })
        };
        let now = std::time::SystemTime::now();
        for retained in crate::workspace::prune(&root, now, active, self).await? {
            eprintln!("fern: kept {retained}");
        }
        crate::session::command::sweep(self).await?;
        Ok(())
    }
    fn status(&self) -> Value {
        let workers = self.workers.list();
        let mut runs = self.live.lock().unwrap().clone();
        let busy: Vec<_> = workers
            .iter()
            .filter(|w| matches!(w["status"].as_str(), Some("working" | "waiting")))
            .collect();
        // After a restart an agent can work before its run has any telemetry.
        for w in &busy {
            if !runs.iter().any(|r| r["run_id"] == w["run"]) {
                runs.push(json!({"run_id":w["run"]}));
            }
        }
        for r in &mut runs {
            let active = r["last_ms"].as_i64().unwrap_or_default() >= now_ms() - 300_000
                || busy.iter().any(|w| w["run"] == r["run_id"]);
            let orchestrator = r["run_id"].as_str().is_some_and(|run| self.led(run));
            *r = json!({"run":r["run_id"],"model":r["model"],"harness":r["harness"],
                "status":if active{"active"}else{"idle"},"orchestrator":orchestrator});
        }
        json!({"runs":runs,"workers":workers})
    }
    async fn refresh(&self) -> Result<Value> {
        self.usage.refresh().await?;
        let current = self.usage.current().await;
        let _ = self.publish.send(Arc::new(json!({"usage":current})));
        Ok(current)
    }
}

fn filter_live_event(msg: &mut Arc<Value>, run_filtered: bool) {
    if let Some(event) = msg.get("event")
        && (run_filtered || event.get("estimated_usd").is_some())
        && let Some(fields) = Arc::make_mut(msg)["event"].as_object_mut()
    {
        if run_filtered {
            fields.retain(|key, _| !key.starts_with("tok_"));
        } else {
            fields.remove("estimated_usd");
        }
    }
}

/// Streams across every run leave out what was asked and answered.
fn drop_text(row: &mut Value) {
    if let Some(task) = row.get_mut("task").and_then(Value::as_object_mut) {
        task.remove("brief");
        task.remove("result");
        task.remove("folder");
        task.remove("rubric");
    }
}

async fn stream(State(app): State<App>, Query(params): Query<Params>) -> Reply {
    let run = params.get("run").cloned();
    let to = params.get("to").cloned();
    if let Some(id) = to.as_deref()
        && id != "lead"
        && id != "*"
        && !id
            .strip_prefix('w')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(bad("Expected to=lead or a worker id."));
    }
    // Worker ids repeat between runs.
    if to.as_deref().is_some_and(|id| id != "*") && run.is_none() {
        return Err(bad("Specify the run for this inbox."));
    }
    let after = params
        .get("after")
        .map(|s| s.parse::<i64>())
        .transpose()
        .map_err(bad)?
        .unwrap_or(0);
    let subscription = if to.as_deref() == Some("lead") {
        let run = run
            .as_deref()
            .filter(|id| crate::workspace::valid_run(id))
            .ok_or_else(|| bad("Specify a valid run for the Orchestrator inbox."))?;
        Some(
            app.subscribe_lead(run)
                .map_err(|e| (StatusCode::CONFLICT, e.to_string()))?,
        )
    } else {
        None
    };
    let plans = to.is_none() && params.contains_key("usage");
    let files = to.is_none() && params.get("files").is_some_and(|v| v == "1");
    let mark = params.contains_key("snapshot");
    // Register the receiver and establish a high water mark under the same lock as writes.
    let log = app.log.lock().await;
    let mut live = app.publish.subscribe();
    let (runs, agents, last) = app.store.replay_start(run.clone()).await.map_err(bad)?;
    let milestones: Vec<_> = log
        .milestones
        .iter()
        .filter(|((id, _), _)| run.as_ref().is_none_or(|r| r == id))
        .map(|(_, m)| m.clone())
        .collect();
    let mut queued = Vec::new();
    if to.is_none() {
        if mark
            && after > 0
            && let Some(run) = &run
        {
            queued.extend(
                app.store
                    .question_updates(run.clone(), after)
                    .await
                    .map_err(bad)?,
            );
        }
        let tasks = app.store.tasks(run.clone()).await.map_err(bad)?;
        queued.extend(tasks.iter().map(|t| json!({"task":t.wire()})));
        for run in tasks.chunk_by(|a, b| a.run == b.run) {
            queued.push(app.queue_row(&run[0].run).await.map_err(bad)?);
        }
        if run.is_none() {
            queued.iter_mut().for_each(drop_text);
        }
    }
    let states: Vec<_> = log
        .turns
        .iter()
        .filter(|((id, _), _)| run.as_ref().is_none_or(|r| r == id))
        .filter_map(|(_, turn)| turn.state().cloned())
        .collect();
    drop(log);
    let mut usage = if plans {
        app.usage.current().await
    } else {
        Value::Null
    };
    let stream = async_stream::stream! {
        let _subscription = subscription;
        let initial=if mark{json!({"snapshot":"begin"}).to_string()}else if plans{json!({"usage":usage}).to_string()}else{String::new()};
        yield Ok::<_,std::io::Error>(format!("{initial}\n"));
        let mut refresh=tokio::time::interval(Duration::from_secs(300));
        refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        if to.is_none() {
            for row in runs {yield Ok(format!("{}\n",json!({"run":row})))}
            for row in agents {yield Ok(format!("{}\n",json!({"agent":row})))}
            for row in queued {yield Ok(format!("{row}\n"))}
        }
        let mut seq=after;
        while seq<last && !app.stop.is_cancelled(){
            match app.store.stream_page(seq,last,run.clone(),files).await {
                Ok(page) if page.is_empty()=>break,
                Ok(page) => for row in page {
                    seq = row["seq"].as_i64().unwrap_or(last);
                    if row.get("to").is_some() {
                        if messages::addressed(&row, to.as_deref()) {
                            yield Ok(format!("{}\n", json!({"msg":row})));
                        }
                    } else if to.is_none() {
                        let key = if row.get("path").is_some() {"file"} else {"event"};
                        yield Ok(format!("{}\n", json!({key:row})));
                    }
                },
                Err(e)=>{yield Err(std::io::Error::other(e));return}
            }
        }
        if to.is_none() {
            for m in milestones.into_iter().chain(states) {yield Ok(format!("{m}\n"))}
        }
        if mark {yield Ok(format!("{}\n",json!({"snapshot":"end"})))}
        loop{
            tokio::select!{
                _=app.stop.cancelled()=>break,
                _=refresh.tick(),if plans=>{
                    let server=app.clone();
                    tokio::spawn(async move{let _=server.refresh().await;});
                },
                msg=live.recv()=>match msg{
                    Ok(mut msg)=>{
                        if msg.get("again").is_some() {
                            // A changed question. Inboxes already have it.
                            if to.is_some() || run.as_ref().is_some_and(|r| msg["msg"]["run"] != *r) { continue }
                            if let Some(row) = Arc::make_mut(&mut msg).as_object_mut() {
                                row.remove("again");
                            }
                        } else if let Some(m) = msg.get("msg") {
                            if run.as_ref().is_some_and(|r| m["run"] != *r)
                                || !messages::addressed(m, to.as_deref())
                                || m["seq"].as_i64().is_some_and(|n| n <= seq) { continue }
                        } else if to.is_some() {
                            continue
                        } else if let Some(v)=msg.get("usage"){
                            if !plans || usage==*v {continue}
                            usage=v.clone();
                        } else {
                            if run.as_ref().is_some_and(|r|msg.as_object().and_then(|o|o.values().next()).is_none_or(|m|m["run_id"]!=*r)){continue}
                            if msg["event"]["seq"].as_i64().or_else(||msg["file"]["seq"].as_i64()).is_some_and(|n|n<=seq){continue}
                            filter_live_event(&mut msg, run.is_some());
                            if run.is_none() && msg.get("task").is_some() {
                                drop_text(Arc::make_mut(&mut msg));
                            }
                        }
                        yield Ok(format!("{msg}\n"));
                    },
                    Err(e)=>{yield Err(std::io::Error::other(e));break}
                }
            }
        }
    };
    Ok((
        [
            ("content-type", "application/x-ndjson"),
            ("cache-control", "no-store"),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}
async fn otlp(
    State(app): State<App>,
    axum::Extension(key): axum::Extension<Arc<str>>,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    let received = now_ms();
    let gzip = header(&headers, "content-encoding") == Some("gzip");
    // One decoded batch at a time, in arrival order. Keep the permit with the
    // blocking work even if the HTTP client disconnects before it finishes.
    let slot = app.decoding.clone().lock_owned().await;
    let (_slot, records) =
        tokio::task::spawn_blocking(move || (slot, crate::ingest::decode_logs(&body, gzip)))
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let records = records.map_err(bad)?;
    if !records.authorized(&key) {
        return Err((StatusCode::FORBIDDEN, String::new()));
    }
    app.record(|ingest| Ok(ingest.apply_logs(records, received)))
        .await
        .map_err(bad)?;
    Ok(reply(json!({})))
}
async fn hook(State(app): State<App>, headers: HeaderMap, Json(body): Json<Value>) -> Reply {
    let run = header(&headers, "x-fern-run");
    let worker = header(&headers, "x-fern-agent");
    app.record(|i| i.hook_from(&body, run, worker, now_ms()))
        .await
        .map_err(bad)?;
    Ok(reply(json!({})))
}
fn native_caller(headers: &HeaderMap) -> bool {
    !headers.contains_key("origin")
        && header(headers, "host").is_some_and(|host| {
            host.split_once(':').is_some_and(|(name, port)| {
                matches!(name, "127.0.0.1" | "localhost") && port.parse::<u16>().is_ok()
            })
        })
}
async fn require_native(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    if !native_caller(request.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}
async fn restored(
    State(app): State<App>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    drop(app.restoring.read().await);
    next.run(request).await
}
async fn rpc(State(app): State<App>, mut headers: HeaderMap, Json(msg): Json<Value>) -> Response {
    let registration = match app.authorize(&mut headers) {
        Ok(lead) => lead,
        Err(e) => {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({"instance":app.instance, "reason":e.to_string()})),
            )
                .into_response();
        }
    };
    // A long poll owns its subscription only while the client is connected.
    if msg["method"] == "tools/call" && msg["params"]["name"] == "worker_wait" {
        drop(registration);
        return dispatch(app, headers, msg).await;
    }
    // A disconnected client must not strand a child between spawn and monitor registration.
    tokio::spawn(async move {
        // Keep the run reserved until any worker started by this call is registered.
        let _registration = registration;
        dispatch(app, headers, msg).await
    })
    .await
    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
async fn dispatch(app: App, headers: HeaderMap, msg: Value) -> Response {
    struct Running<'a>(&'a AtomicUsize);
    impl Drop for Running<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, SeqCst);
        }
    }
    if app.stop.is_cancelled() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let waiting = msg["method"] == "tools/call" && msg["params"]["name"] == "worker_wait";
    let _guard = (!waiting).then(|| {
        app.requests.fetch_add(1, SeqCst);
        Running(&app.requests)
    });
    let run = header(&headers, "x-fern-run");
    let agent = header(&headers, "x-fern-agent");
    let desktop =
        run.is_some() && agent.is_none() && header(&headers, "x-fern-desktop") == Some("1");
    let params = &msg["params"];
    let Some(id) = msg.get("id") else {
        if let Some(run) = run
            && agent.is_none()
            && !desktop
            && msg["method"] == "notifications/cancelled"
        {
            app.cancel_wait(run, &params["requestId"]);
        }
        return StatusCode::ACCEPTED.into_response();
    };
    let push = desktop || params["_meta"]["fern/push"] == true;
    let instructions = || {
        let common = include_str!("../../prompts/driver.txt")
            .split_once("\n\n")
            .unwrap()
            .0;
        let delivery = if push {
            include_str!("../../prompts/driver-push.txt")
        } else {
            include_str!("../../prompts/driver-wait.txt")
        };
        let text = format!("{common} {delivery}");
        if desktop {
            format!("{text} {}", crate::harness::DESKTOP_PROMPT.trim())
        } else {
            text
        }
    };
    let result = match msg["method"].as_str() {
        Some("initialize") => {
            if let (Some(run), Some(id)) = (run, agent)
                && let Err(e) = app.workers.prepare_caches(run, id)
            {
                return bad(e).into_response();
            }
            let mut init = json!({"protocolVersion":params["protocolVersion"].as_str().unwrap_or("2025-06-18"),"capabilities":{"tools":{}},"serverInfo":{"name":"fern","version":VERSION}});
            if agent.is_none() {
                let notes = match run {
                    Some(run) if !desktop => app.standing_notes(run).await,
                    _ => String::new(),
                };
                init["instructions"] = (instructions() + &notes).into();
            }
            init
        }
        Some("ping") => json!({}),
        Some("fern/ack") if agent.is_none() && !desktop => {
            let (Some(run), Some(seq)) = (run, params["through"].as_i64()) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            if app
                .store
                .ack_messages(run.into(), seq, now_ms())
                .await
                .is_err()
            {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            json!({})
        }
        Some("tools/list") => {
            let queues = match (run, agent) {
                (Some(run), Some(id)) => app.below_depth(run, id).await,
                _ => false,
            };
            let mut tools = crate::prompts::offered(crate::prompts::Caller {
                run: run.is_some(),
                agent: agent.is_some(),
                queues,
                push,
                desktop,
            });
            for tool in &mut tools {
                // The Orchestrator also needs the standing instructions where it queues work.
                if tool["name"] == "task_queue" && agent.is_none() {
                    tool["description"] = format!(
                        "{} {}",
                        instructions(),
                        tool["description"].as_str().unwrap()
                    )
                    .into();
                }
            }
            json!({"tools":tools})
        }
        Some("tools/call") => {
            let args = &params["arguments"];
            let name = params["name"].as_str().unwrap_or_default();
            let result = if waiting {
                app.wait_for_lead(
                    run.unwrap_or_default(),
                    header(&headers, "x-fern-token").unwrap_or_default(),
                    id,
                    args,
                )
                .await
            } else if desktop && name == "handoff" {
                crate::handoff::acknowledge(args)
            } else if desktop && name == "show" {
                crate::view::acknowledge(args)
            } else {
                call(&app, run, agent, name, args).await
            };
            let failed = result.is_err();
            let text = match result {
                Ok(Value::String(s)) => s,
                Ok(v) => serde_json::to_string_pretty(&v).unwrap(),
                Err(e) => e.to_string(),
            };
            let mut response = json!({"content":[{"type":"text","text":text}]});
            if failed {
                response["isError"] = true.into()
            }
            response
        }
        _ => {
            return reply(
                json!({"id":id,"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"}}),
            );
        }
    };
    reply(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
const TASK_TOOLS: [&str; 10] = [
    "task_queue",
    "task_list",
    "task_release",
    "task_retry",
    "task_cancel",
    "task_claim",
    "task_grade",
    "task_amend",
    "task_done",
    "queue_extend",
];

async fn call(
    app: &App,
    run: Option<&str>,
    agent: Option<&str>,
    name: &str,
    args: &Value,
) -> Result<Value> {
    if name == "roles_list" {
        let roles: Value = serde_json::from_str(include_str!("../../defaults/roles.default.json"))?;
        let roles: Vec<_> = roles["roles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| json!({"name":r["name"],"purpose":r["purpose"]}))
            .collect();
        return Ok(json!({"roles":roles}));
    }
    let run = run.context("No run. Launch the harness with fern.")?;
    if name == "milestones" {
        let who = agent
            .or_else(|| args["agent"].as_str())
            .context("Name the agent.")?;
        let (Some(done), Some(total)) = (args["done"].as_u64(), args["total"].as_u64()) else {
            anyhow::bail!("Invalid milestone counts")
        };
        ensure!(total > 0 && done <= total, "Invalid milestone counts");
        let label = args["label"].as_str().unwrap_or("");
        let title = args["title"]
            .as_str()
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .map(|s| crate::tasks::cut(s, crate::tasks::MAX_TITLE))
            .filter(|s| !s.is_empty());
        app.record(|i|{
            ensure!(i.has_agent(run,who),"No agent in this run. Use a worker id from task_queue.");
            let mut msgs=if let Some(title)=title.as_deref(){
                app.workers.retitle(run,who,title);
                i.retitle(run,who,title)
            }else{Vec::new()};
            msgs.push(json!({"milestone":{"run_id":run,"agent_id":who,"done":done,"total":total,"label":label}}));
            Ok(msgs)
        }).await?;
        let progress = json!({"done":done,"total":total,"label":label});
        app.keep_progress(run, who, progress, title).await?;
        return Ok(format!("{who}: {done}/{total}").into());
    }
    if name == "commit" {
        let who = agent.context("Only a worker can commit.")?;
        let message = args["message"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
            .context("Supply a nonempty commit message.")?;
        ensure!(
            args.as_object().is_some_and(|o| o.len() == 1),
            "Supply only a commit message."
        );
        return app.workers.commit(run, who, message).await;
    }
    if name == "tell_worker" {
        let who = agent.context("Only a worker can use tell_worker.")?;
        signals::only(args, &["to", "kind", "text", "re"])?;
        return app.tell_worker(run, who, args).await;
    }
    if name == "tell_parent" {
        let who = agent.context("Only a worker can use tell_parent.")?;
        return app.tell_parent(run, who, args).await;
    }
    if name == "say" || name == "worker_state" {
        let who = agent.with_context(|| format!("Only a worker can use {name}."))?;
        return app.signal(run, who, name, args).await;
    }
    if TASK_TOOLS.contains(&name) {
        if let Some(who) = agent {
            // The same answer as for a tool that does not exist.
            ensure!(
                !matches!(name, "queue_extend" | "task_grade" | "task_amend"),
                "Only the Orchestrator can use {name}."
            );
            ensure!(
                app.workers.running(run, who),
                "Only a running worker can use {name}."
            );
        }
        return app.task_call(run, agent.unwrap_or(LEAD), name, args).await;
    }
    if name == "worker_status"
        && let Some(who) = agent
    {
        ensure!(
            args["worker"]
                .as_str()
                .is_some_and(|child| app.workers.child_of(run, child, who)),
            "Ask about an agent working on a task you queued."
        );
        return app.worker_call(run, name, args).await;
    }
    if name == "routing_guide" {
        ensure!(
            args.is_null() || args.as_object().is_some_and(|o| o.is_empty()),
            "{name} takes no arguments."
        );
        if let Some(who) = agent {
            ensure!(
                app.workers.running(run, who) && app.below_depth(run, who).await,
                "Only an agent that can queue tasks can use {name}."
            );
        }
        return app
            .routing_guide(run, agent.unwrap_or(LEAD))
            .await
            .map(Value::String);
    }
    if name == "note_search" {
        return app.note_call(run, name, args).await;
    }
    ensure!(agent.is_none(), "Only the Orchestrator can use {name}.");
    if matches!(name, "note_save" | "note_delete") {
        return app.note_call(run, name, args).await;
    }
    if name == "rubric_guide" {
        let tallies = app.tally(run, false).await;
        return crate::rubric::guide(args, &tallies).map(Value::String);
    }
    if name == "refer_to_user" {
        return app.refer_to_user(run, args).await;
    }
    if name == "worker_wait" {
        return app.worker_wait(run, args).await;
    }
    app.worker_call(run, name, args).await
}
async fn stop(State(app): State<App>, headers: HeaderMap) -> StatusCode {
    if header(&headers, "x-fern-stop") != Some("1") {
        return StatusCode::NOT_FOUND;
    }
    // Fern before 1.1.0 names no folder.
    let home = headers.get("x-fern-home");
    if home.is_some_and(|home| home.as_bytes() != crate::transport::home()) {
        return StatusCode::MISDIRECTED_REQUEST;
    }
    let update = header(&headers, "x-fern-if-idle");
    if let Some(wanted) = update
        && (wanted != VERSION
            || app.requests.load(SeqCst) != 0
            || app.session.busy.load(SeqCst)
            || app.session.commanding.load(SeqCst)
            || app
                .workers
                .list()
                .iter()
                .any(|w| w["status"] == "working" || !w["pid"].is_null()))
    {
        return StatusCode::CONFLICT;
    }
    // A newer Fern starts its own daemon next. Anyone else wants none.
    if update.is_none() {
        crate::transport::mark_stopped();
    }
    app.stop.cancel();
    StatusCode::NO_CONTENT
}
async fn note_usage(State(app): State<App>, headers: HeaderMap, body: Bytes) -> StatusCode {
    // Older status lines send JSON as plain text.
    let Ok(value) = serde_json::from_slice(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    if header(&headers, "x-fern-claude") != Some("1") || !app.usage.note_claude(&value).await {
        return StatusCode::BAD_REQUEST;
    }
    let _ = app
        .publish
        .send(Arc::new(json!({"usage":app.usage.current().await})));
    StatusCode::NO_CONTENT
}
async fn refresh_usage(State(app): State<App>, headers: HeaderMap) -> Response {
    if header(&headers, "x-fern-refresh") != Some("1") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match app.refresh().await {
        Ok(value) => reply(value),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}
async fn callback(State(app): State<App>, Query(q): Query<Params>) -> Response {
    app.callbacks.arrive(&q)
}
async fn health(State(app): State<App>) -> Response {
    reply(
        json!({"fern":VERSION,"protocol":crate::local::PROTOCOL,"note":app.note,"viewers":app.publish.receiver_count()}),
    )
}
pub(crate) fn routes(app: App) -> Router {
    Router::new()
        .route(
            "/status",
            get(|State(a): State<App>| async move { reply(a.status()) }),
        )
        .route("/stop", post(stop))
        .route("/stream", get(stream))
        .route("/mcp", post(rpc))
        .route(
            "/hook",
            post(hook).layer(DefaultBodyLimit::max(crate::wire::LIMIT)),
        )
        .route(
            "/usage",
            get(|State(a): State<App>| async move { reply(a.usage.current().await) })
                .post(note_usage),
        )
        .route("/usage/refresh", post(refresh_usage))
        .route(
            "/failures",
            get(|State(a): State<App>| async move {
                a.store
                    .failure_counts(now_ms())
                    .await
                    .map(reply)
                    .map_err(bad)
            }),
        )
        .route(
            "/auth/wait",
            get(
                |State(a): State<App>, Query(q): Query<Params>| async move { a.callbacks.wait(&q) },
            ),
        )
        .route_layer(axum::middleware::from_fn_with_state(app.clone(), restored))
        .route("/health", get(health))
        .route_layer(axum::middleware::from_fn(require_native))
        // Browser sign-in has its own state check.
        .route("/auth/callback", get(callback))
        .with_state(app)
}

async fn windows() -> (HashMap<String, i64>, Option<String>) {
    let Ok(mut cmd) = crate::harness::need("codex", "")
        .await
        .and_then(|exe| crate::harness::command(&exe))
    else {
        return (HashMap::new(), None);
    };
    cmd.args(["debug", "models"])
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null());
    let failed = || {
        (
            HashMap::new(),
            Some("codex debug models failed, so Codex fill is not shown".into()),
        )
    };
    let output = match cmd.output().await {
        Ok(out) if out.status.success() => out,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (HashMap::new(), None),
        _ => return failed(),
    };
    let Ok(v) = serde_json::from_slice::<Value>(&output.stdout) else {
        return failed();
    };
    (
        v["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                Some((
                    m["slug"].as_str()?.to_string(),
                    m["context_window"].as_i64()?,
                ))
            })
            .collect(),
        None,
    )
}
/// Waits until no other daemon uses the files in `home`. One that shuts down closes its ports before
/// it has ended its agents and closed the database.
async fn sole(home: &std::path::Path) -> Result<std::fs::File> {
    const LIMIT: Duration = Duration::from_secs(10);
    let path = home.join("daemon.lock");
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(home)?;
    let lock = crate::lock_file(&path, LIMIT).await;
    let lock = lock.with_context(|| format!("could not lock {}", path.display()))?;
    lock.with_context(|| {
        format!(
            "another Fern daemon still uses {} and did not exit within {} seconds. End that process, \
             then start Fern again.",
            home.join("fern.db").display(),
            LIMIT.as_secs()
        )
    })
}

/// The daemon outlives whatever started it. Its start folder can be deleted while it runs, and then
/// nothing that asks for the current folder works any more. An agent's shell can start it too, so this
/// drops what it inherited from that run, before anything else in this process runs.
fn leave_start() -> Result<()> {
    if std::env::var_os("FERN_RUN").is_some() {
        for name in [
            "FERN_RUN",
            "FERN_AGENT",
            "FERN_WORKER_TOKEN",
            crate::process::OWNER,
            "TMPDIR",
            "CLAUDE_CODE_TMPDIR",
        ] {
            // SAFETY: `fern daemon` has one thread until `run` goes on.
            unsafe { std::env::remove_var(name) };
        }
    }
    // Relative folders were meant from there.
    for name in [
        "FERN_HOME",
        "FERN_MEMORY",
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
    ] {
        if let Some(dir) = std::env::var_os(name).filter(|dir| !dir.is_empty()) {
            // SAFETY: as above.
            unsafe { std::env::set_var(name, std::path::absolute(dir)?) };
        }
    }
    // SAFETY: the same.
    unsafe { crate::harness::leave_guard()? };
    Ok(std::env::set_current_dir("/")?)
}

pub async fn run() -> Result<()> {
    leave_start()?;
    // A second start ends here while this daemon runs.
    let logs = TcpListener::bind(("127.0.0.1", crate::ports().logs)).await?;
    let http = TcpListener::bind(("127.0.0.1", crate::ports().http)).await?;
    let home = crate::state_dir();
    // Optional model telemetry must fit inside the daemon readiness deadline,
    // including version discovery when there are multiple copies of Codex.
    let windows = tokio::time::timeout(Duration::from_millis(1500), windows());
    let files = async {
        let lock = sole(&home).await?;
        crate::transport::clear_stopped();
        let api = crate::local::listen_api(&home)?;
        let local = crate::local::listen(&home)?;
        let opened = Store::open_or_replace(&home.join("fern.db"), crate::memory_dir()).await?;
        anyhow::Ok((lock, api, local, opened))
    };
    let (windows, files) = tokio::join!(windows, files);
    // The lock is held until everything below is closed.
    let (_lock, api, local, (store, aside)) = files?;
    let (catalog, note) = windows.unwrap_or_else(|_| {
        (
            HashMap::new(),
            Some("Codex model lookup timed out, so Codex fill is not shown".into()),
        )
    });
    let app = Daemon::new(store, catalog, note);
    app.session.replaced(aside);
    let restoring = app.restoring.clone().write_owned().await;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut term = signal(SignalKind::terminate())?;
    let result = async {
        let restore = async {
            let _restoring = restoring;
            if let Err(error) = app.store.move_notes().await {
                eprintln!(
                    "fern: some notes are not files yet, the next start tries again: {error:#}"
                );
            }
            app.initialize_workers().await
        };
        let browser = Router::new()
            .route("/auth/callback", get(callback))
            .with_state(app.clone());
        let main = serve(app.clone(), logs, api, restore);
        tokio::pin!(main);
        tokio::select! {
            result = &mut main => result,
            result = axum::serve(http,browser).with_graceful_shutdown(app.stop.clone().cancelled_owned()) => {
                app.stop.cancel();
                main.await?;
                Ok(result?)
            }
            result = crate::local::serve(local, app.clone()) => {
                app.stop.cancel();
                main.await?;
                result
            }
        }
    };
    let signal = async {
        tokio::select! {_=term.recv()=>{},_=interrupt.recv()=>{},_=app.stop.cancelled()=>{}}
        app.stop.cancel();
    };
    let (result, _) = tokio::join!(result, signal);
    result
}
/// Answers `/health` at once, because a client that starts the daemon waits only a few seconds.
async fn serve(
    app: App,
    logs: TcpListener,
    api: impl axum::serve::Listener<Addr: std::fmt::Debug>,
    restore: impl Future<Output = Result<()>>,
) -> Result<()> {
    let service = Router::new()
        .route("/v1/logs", post(otlp))
        .layer(axum::Extension(Arc::<str>::from(
            crate::local::telemetry_key()?,
        )))
        .route_layer(axum::middleware::from_fn_with_state(app.clone(), restored))
        .route_layer(axum::middleware::from_fn(require_native))
        .layer(DefaultBodyLimit::max(crate::wire::LIMIT))
        .with_state(app.clone());
    let mut servers = tokio::task::JoinSet::new();
    async fn listen(
        socket: impl axum::serve::Listener<Addr: std::fmt::Debug>,
        router: Router,
        stop: CancellationToken,
    ) -> std::io::Result<()> {
        let result = axum::serve(socket, router)
            .with_graceful_shutdown(stop.clone().cancelled_owned())
            .await;
        stop.cancel();
        result
    }
    servers.spawn(listen(api, routes(app.clone()), app.stop.clone()));
    servers.spawn(listen(logs, service, app.stop.clone()));
    let restored = restore.await;
    if restored.is_err() {
        app.stop.cancel();
    }
    let s = app.clone();
    let renewal = tokio::spawn(async move {
        let mut ticks = tokio::time::interval(Duration::from_secs(300));
        loop {
            tokio::select! {
                _=s.stop.cancelled()=>break,
                _=ticks.tick()=>if let Err(e)=account::renew_session().await{eprintln!("fern: could not renew the sign-in: {e}")},
            }
        }
    });
    let s = app.clone();
    let session = tokio::spawn(async move {
        if let Err(e) = crate::session::run(s).await {
            eprintln!("fern: the session could not start: {e:#}")
        }
    });
    let awake = tokio::spawn(crate::awake::run(app.clone()));
    // Git can take a minute to check an old worktree. Questions and a stop must not wait for it.
    let s = app.clone();
    let sweep = tokio::spawn(async move {
        let mut ticks = tokio::time::interval(Duration::from_secs(600));
        for n in 0u64.. {
            ticks.tick().await;
            if n % 6 == 0
                && let Err(e) = s.sweep().await
            {
                eprintln!("fern: pruning failed: {e}")
            }
            if let Err(e) = s.clean_finished(now_ms()).await {
                eprintln!("fern: could not clean up agents' folders: {e}")
            }
        }
    });
    let mut questions = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            _=app.stop.cancelled()=>break,
            _=questions.tick()=>if let Err(e)=app.escalate_questions(crate::now_ms()).await{eprintln!("fern: could not escalate a question: {e}")},
        }
    }
    for task in [renewal, sweep, awake] {
        task.abort();
        let _ = task.await;
    }
    // It ends its client and stores what the turn had so far.
    let _ = session.await;
    app.usage.stop().await;
    app.shutdown_workers().await;
    let _ = tokio::time::timeout(Duration::from_millis(400), async {
        while let Some(server) = servers.join_next().await {
            if let Ok(Err(e)) = server {
                eprintln!("fern: listener failed: {e}")
            }
        }
    })
    .await;
    servers.shutdown().await;
    app.store.close().await?;
    restored
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn daemon_rejects_foreign_hosts_and_browser_origins() {
        let mut h = HeaderMap::new();
        assert!(!native_caller(&h));
        h.insert("host", "localhost:4318".parse().unwrap());
        assert!(native_caller(&h));
        h.insert("host", "127.0.0.1:4319".parse().unwrap());
        assert!(native_caller(&h));
        h.insert("origin", "null".parse().unwrap());
        assert!(!native_caller(&h));
        h.remove("origin");
        h.insert("host", "external.invalid:4319".parse().unwrap());
        assert!(!native_caller(&h));
    }
    #[tokio::test(start_paused = true)]
    async fn a_daemon_gives_up_on_one_that_never_ends() -> Result<()> {
        let dir = tempfile::tempdir()?;
        // The first start of all creates the folder.
        let home = &dir.path().join("fern");
        let first = sole(home).await?;
        let error = sole(home).await.unwrap_err().to_string();
        let db = home.join("fern.db");
        assert!(error.contains(db.to_str().unwrap()), "{error}");
        drop(first);
        sole(home).await?;
        Ok(())
    }
    async fn fixture() -> App {
        Daemon::new(
            Store::open(":memory:".as_ref()).await.unwrap(),
            HashMap::new(),
            None,
        )
    }
    #[tokio::test]
    async fn reconnect_refreshes_questions_before_the_cursor() -> Result<()> {
        use futures_util::StreamExt;
        let app = fixture().await;
        let question = |who| messages::message("r", who, "lead", "question", "Which?");
        app.record(|_| Ok(vec![question("w1"), question("w2"), question("w3")]))
            .await?;
        for (agent, seq) in [("w1", 1), ("w2", 2)] {
            app.refer_to_user("r", &json!({"agent":agent,"seq":seq}))
                .await?;
        }
        app.end_referrals("r", vec![2]).await?;
        app.store.close_questions("r".into(), "w3".into()).await?;
        let params = Params::from([
            ("run".into(), "r".into()),
            ("snapshot".into(), "1".into()),
            ("after".into(), "3".into()),
        ]);
        let mut lines = stream(State(app), Query(params))
            .await
            .unwrap()
            .into_body()
            .into_data_stream();
        let mut refreshed = Vec::new();
        while let Some(line) = lines.next().await {
            let row: Value = serde_json::from_slice(&line?)?;
            if row["snapshot"] == "end" {
                break;
            }
            if let Some(m) = row.get("msg") {
                refreshed.push((
                    m["seq"].as_i64().unwrap(),
                    m["referred"] == true,
                    m["closed"] == true,
                ));
            }
        }
        assert_eq!(
            refreshed,
            [(1, true, false), (2, false, false), (3, false, true)]
        );
        Ok(())
    }

    async fn streamed_events(app: &App, run: Option<&str>, mut live: Vec<Value>) -> Vec<Value> {
        let params = run.into_iter().map(|r| ("run".into(), r.into())).collect();
        let stream = stream(State(app.clone()), Query(params)).await.unwrap();
        assert_eq!(app.publish.receiver_count(), 1);
        let update = json!({"milestone":{"run_id":"rfixture","agent_id":"w1","done":1,"total":2,"label":"new"}});
        live.push(update.clone());
        app.record(|_| Ok(live)).await.unwrap();
        let mut body = stream.into_body().into_data_stream();
        use futures_util::StreamExt;
        let mut events = Vec::new();
        loop {
            let buf = tokio::time::timeout(Duration::from_secs(1), body.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if buf.as_ref() == b"\n" {
                continue;
            }
            let v: Value = serde_json::from_slice(&buf).unwrap();
            if v == update {
                break;
            }
            if let Some(event) = v.get("event") {
                events.push(event.clone())
            }
        }
        drop(body);
        assert_eq!(app.publish.receiver_count(), 0);
        events
    }

    #[tokio::test]
    async fn worker_costs_match_live_and_replay_across_reruns() {
        let app = fixture().await;
        let agent = |id: &str, model: &str| json!({"agent":{"run_id":"rfixture","agent_id":id,"title":"Review","model":model}});
        let cases = [
            ("w1", "usage", Some(40_000), Some(900), Some(0.356)),
            ("w1", "agent_end", None, None, None),
            ("w2", "usage", Some(272_000), Some(100), Some(0.545)),
            ("w2", "usage", Some(272_001), Some(100), Some(1.089504)),
            ("w1", "agent_start", None, None, None),
            ("w1", "usage", Some(1_000), Some(0), Some(0.008)),
            ("w1", "usage", Some(0), Some(0), Some(0.0)),
            ("w1", "usage", None, Some(1), None),
            ("w1", "usage", Some(1), None, None),
            ("w1", "usage", Some(-1), Some(1), None),
            ("w3", "usage", Some(1), Some(1), None),
        ];
        app.record(|_| Ok(vec![agent("w1", "gpt-6.3-astra")]))
            .await
            .unwrap();
        let mut batch = vec![agent("w2", "gpt-6.2-sol"), agent("w3", "unknown")];
        batch.extend(cases.iter().map(|(id, kind, input, output, _)| {
            json!({"event":{"run_id":"rfixture","agent_id":id,"kind":kind,"harness":"codex",
                "tok_in":input,"tok_out":output,"estimated_usd":99}})
        }));
        let live = streamed_events(&app, Some("rfixture"), batch).await;
        let replay = streamed_events(&app, Some("rfixture"), vec![]).await;
        for events in [live, replay] {
            assert_eq!(events.len(), cases.len());
            for (i, (id, kind, _, _, cost)) in cases.into_iter().enumerate() {
                let event = &events[i];
                assert_eq!(event["seq"], i + 1);
                assert_eq!(event["agent_id"], id);
                assert_eq!(event["kind"], kind);
                assert_eq!(event.get("estimated_usd"), cost.map(Value::from).as_ref());
                for key in ["tok_in", "tok_out", "model"] {
                    assert!(event.get(key).is_none());
                }
            }
        }
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn worker_costs_survive_model_changes_within_and_after_a_batch() {
        let app = fixture().await;
        let agent =
            |model: &str| json!({"agent":{"run_id":"rfixture","agent_id":"w1","model":model}});
        let usage = json!({"event":{"run_id":"rfixture","agent_id":"w1","kind":"usage",
            "harness":"codex","tok_in":40_000,"tok_out":900,"estimated_usd":99}});
        let batch = vec![
            usage.clone(),
            agent("gpt-6.3-astra"),
            usage.clone(),
            agent("gpt-6.2-sol"),
            usage,
        ];
        let live = streamed_events(&app, Some("rfixture"), batch).await;
        app.record(|_| Ok(vec![agent("unknown")])).await.unwrap();
        let replay = streamed_events(&app, Some("rfixture"), vec![]).await;
        for events in [live, replay] {
            assert_eq!(events.len(), 3);
            assert!(events[0].get("estimated_usd").is_none());
            assert_eq!(events[1]["estimated_usd"], 0.356);
            assert_eq!(events[2]["estimated_usd"], 0.089);
        }
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn unfiltered_stream_keeps_its_original_usage_fields() {
        let app = fixture().await;
        let agent = json!({"agent":{"run_id":"rfixture","agent_id":"w1","model":"gpt-6.3-astra"}});
        let usage = json!({"event":{"run_id":"rfixture","agent_id":"w1","kind":"usage",
            "harness":"codex","tok_in":10,"tok_out":5}});
        let live = streamed_events(&app, None, vec![agent, usage]).await;
        let replay = streamed_events(&app, None, vec![]).await;
        assert_eq!(live[0]["tok_in"], 10);
        assert_eq!(live[0]["tok_out"], 5);
        assert!(replay[0].get("tok_in").is_none());
        assert!(replay[0].get("tok_out").is_none());
        assert!(live[0].get("estimated_usd").is_none());
        assert!(replay[0].get("estimated_usd").is_none());
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn task_list_requires_a_bound_run_and_accepts_no_target() {
        let app = fixture().await;
        for (run, args) in [
            (None, json!({})),
            (Some("r1"), json!({"run":"r2"})),
            (Some("r1"), json!({"worker":"w2"})),
            (Some("r1"), json!([])),
        ] {
            assert!(call(&app, run, None, "task_list", &args).await.is_err());
        }
        app.store.close().await.unwrap();
    }

    #[tokio::test]
    async fn the_orchestrator_saves_notes_and_an_agent_only_finds_them() {
        let app = fixture().await;
        let project = tempfile::tempdir().unwrap();
        let _lead = app.connect_lead("r", false, 1).unwrap();
        app.watch_lead("r", project.path().to_str().unwrap(), false)
            .await;
        let ask = async |agent, name, args| {
            let reply = call(&app, Some("r"), agent, name, &args).await;
            reply.map_err(|error| error.to_string())
        };
        let text = "The tests need Node 24.";
        let note = json!({"text":text});
        let refused = ask(Some("w1"), "note_save", note.clone()).await;
        assert_eq!(
            refused,
            Err("Only the Orchestrator can use note_save.".into())
        );
        let query = json!({"query":"Which node runs the tests?"});
        let found = ask(Some("w1"), "note_search", query.clone()).await.unwrap();
        assert_eq!(found, json!({"notes":[]}));

        let saved = ask(None, "note_save", note).await.unwrap();
        // Nobody but the model can tell the user in a terminal.
        assert!(saved["next"].is_string());
        let row = &saved["saved"];
        assert_eq!(
            (&row["text"], &row["author"]),
            (&json!(text), &json!("Orchestrator"))
        );
        let found = ask(Some("w1"), "note_search", query.clone()).await.unwrap();
        assert_eq!(found, json!({"notes":[row]}));
        let id = json!({"id":row["id"]});
        assert!(ask(Some("w1"), "note_delete", id.clone()).await.is_err());
        ask(None, "note_delete", id).await.unwrap();
        let found = ask(None, "note_search", query).await.unwrap();
        assert_eq!(found, json!({"notes":[]}));

        // A client in a terminal gets the notes for every message with its instructions.
        assert_eq!(app.standing_notes("r").await, "");
        let always = json!({"op":"save","text":"Reply in Spanish.","always":true});
        app.notes("r", always).await.unwrap();
        assert!(
            app.standing_notes("r")
                .await
                .contains("\n- Reply in Spanish.\n</fern>")
        );
    }

    #[tokio::test]
    async fn replay_boundary_and_worker_scoping() {
        let app = fixture().await;
        let rows: Vec<Value> = include_str!("../tests/fixtures/run.jsonl")
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        app.record(|_| Ok(rows)).await.unwrap();
        let events = streamed_events(&app, Some("rfixture"), vec![]).await;
        let seq: Vec<_> = events.iter().map(|e| e["seq"].as_i64().unwrap()).collect();
        assert_eq!(seq, (1..=11).collect::<Vec<_>>());
        assert_eq!(events[7]["estimated_usd"], 0.356);
        for event in events {
            if event["kind"] != "usage" || event["agent_id"] == "main" {
                assert!(event.get("estimated_usd").is_none());
            }
        }
        for tool in [
            "task_queue",
            "worker_status",
            "worker_send",
            "worker_stop",
            "worker_wait",
            "report_failure",
            "routing_guide",
            "task_list",
            "note_save",
            "note_delete",
        ] {
            assert!(
                call(&app, Some("rfixture"), Some("w1"), tool, &json!({}))
                    .await
                    .is_err()
            )
        }
        assert!(
            call(
                &app,
                Some("rfixture"),
                None,
                "commit",
                &json!({"message":"bad"})
            )
            .await
            .is_err()
        );
        app.store.close().await.unwrap();
    }
}
#[cfg(test)]
mod integration;
#[cfg(test)]
pub(crate) async fn test_routes() -> Router {
    routes(Daemon::new(
        Store::open(":memory:".as_ref()).await.unwrap(),
        HashMap::new(),
        None,
    ))
}
