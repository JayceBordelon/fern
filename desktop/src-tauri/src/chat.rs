//! A desktop conversation owns one Codex stdio connection and one Fern run.
//! The webview gets presentation events, never an unrestricted JSON-RPC endpoint.
mod activity;
mod agy;
mod claude;
mod images;
pub(crate) mod inventory;
mod permissions;
mod progress;
pub mod reference;
mod show;
mod stderr;
mod stream;
#[cfg(test)]
mod tests;
use crate::paths::Tools;
use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    env, fmt,
    path::PathBuf,
    process::Stdio,
    time::Duration,
};
use tauri::{Emitter, State, WebviewWindow};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    process::Command,
    sync::{Mutex, mpsc},
    task::JoinHandle,
    time,
};
use tokio_util::codec::{FramedRead, LinesCodec};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
const GONE: &str = "Chat disconnected. Reopen the chat to continue.";
const LIMIT: usize = 128 * 1024;
const SERVER_PAGES: usize = 32;
const SERVER_ROWS: usize = 512;
const OPEN_PROMPTS: usize = 256;
const CATALOG: &str = include_str!("../../../cli/models.json");

pub(crate) fn models() -> Vec<Value> {
    serde_json::from_str::<Value>(CATALOG).unwrap()["routes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["available"] != false)
        .map(|m| {
            json!({
                "id":m["id"],"name":fern::commands::model_name(m["id"].as_str().unwrap()),
                "harness":m["harness"],"efforts":m["efforts"],"defaultEffort":m["defaultEffort"]
            })
        })
        .collect()
}

#[tauri::command]
pub fn chat_info() -> Value {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    let workspace = args
        .windows(2)
        .find(|w| w[0] == "--workspace")
        .map(|w| PathBuf::from(&w[1]))
        .filter(|p| p.is_absolute() && p.is_dir());
    let attach = crate::live::attachment(args.iter().cloned(), None);
    json!({"models":models(),"workspace":workspace,"attach":attach,"problem":Tools::find().err(),
    "solo":args.iter().any(|a|a=="--no-orchestrator"),
    "handoff":{
        "declined":include_str!("../../../prompts/handoff-report-declined.txt"),
        "reply":include_str!("../../../prompts/handoff-report-reply.txt")
    }})
}

#[tauri::command]
pub async fn choose_workspace() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Choose a workspace")
        .pick_folder()
        .await?
        .path()
        .to_str()
        .map(str::to_owned)
}

#[derive(Deserialize, Debug)]
pub struct Open {
    key: u64,
    workspace: PathBuf,
    model: String,
    driver: String,
    thread: Option<Uuid>,
    run: Option<String>,
}

impl Open {
    fn prepare(&mut self) -> Result<String> {
        if !self.workspace.is_absolute() || !self.workspace.is_dir() {
            return Err("Choose an existing workspace folder.".into());
        }
        self.workspace = self
            .workspace
            .canonicalize()
            .map_err(|_| "Cannot open this workspace.")?;
        if !fern::router::driver_model(&self.driver, &self.model) {
            return Err("Choose an available model for this harness.".into());
        }
        match (&self.thread, &self.run) {
            (Some(_), Some(run))
                if run.len() == 33
                    && run.starts_with('r')
                    && run[1..].bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                Ok(run.clone())
            }
            (_, None) => Ok(format!("r{}", Uuid::new_v4().simple())),
            _ => Err("Invalid saved conversation.".into()),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Send {
        text: String,
        #[serde(default)]
        images: Vec<String>,
        model: String,
        effort: String,
    },
    Steer {
        text: String,
        #[serde(default)]
        images: Vec<String>,
        turn: String,
        id: String,
    },
    Stop,
    Interrupt,
    Decide {
        request: u64,
        allow: bool,
        #[serde(default)]
        choice: Option<String>,
        #[serde(default)]
        answers: HashMap<String, String>,
    },
    Respond {
        request: u64,
        answers: HashMap<String, String>,
    },
}

// Prompts, answers and raw images must never reach a log.
impl fmt::Debug for Action {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Action")
    }
}

#[derive(Default)]
pub struct Chat(Mutex<Option<Session>>);
struct Session {
    run: String,
    key: u64,
    scope: String,
    desk: std::sync::Arc<std::sync::Mutex<fern::handoff::Desk>>,
    capture: Option<std::sync::Arc<crate::capture::Capture>>,
    workspace: PathBuf,
    tx: mpsc::Sender<Action>,
    task: JoinHandle<()>,
}
impl Chat {
    pub(crate) async fn workspace(&self, run: &str, key: Option<u64>) -> Result<Option<PathBuf>> {
        let current = self.0.lock().await;
        match current.as_ref() {
            Some(s) if s.run == run && key.is_none_or(|k| k == s.key) => {
                Ok(Some(s.workspace.clone()))
            }
            None if key.is_none()
                && crate::live::attachment(env::args_os(), None).as_deref() == Some(run) =>
            {
                Ok(None)
            }
            _ => Err("Reopen this chat to view files.".into()),
        }
    }

    pub async fn shutdown(&self) {
        let _ = time::timeout(Duration::from_millis(500), async {
            let session = self.0.lock().await.take();
            if let Some(mut session) = session {
                session.task.abort();
                let _ = (&mut session.task).await;
            }
        })
        .await;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tauri::command]
pub async fn chat_open(
    chat: State<'_, Chat>,
    code: State<'_, crate::code::Code>,
    window: WebviewWindow,
    mut options: Open,
) -> Result<()> {
    let (run, tools) = match options
        .prepare()
        .and_then(|run| Tools::find().map(|t| (run, t)))
    {
        Ok(pair) => pair,
        Err(reason) => {
            crate::diagnostics::record(&options.driver, "setup", "invalid_workspace_or_tools")
                .await;
            return Err(reason);
        }
    };
    let key = options.key;
    let workspace = options.workspace.clone();
    let code = code.inner().clone();
    let mut session = chat.0.lock().await;
    let (tx, rx) = mpsc::channel(16);
    let local_scope =
        fern::local::workspace_id(&workspace).map_err(|_| "Cannot identify workspace.")?;
    let scope = local_scope.clone();
    let trouble = window.clone();
    let capture=crate::capture::Capture::new(&workspace,&run,&options.driver,&options.model,move||{
        let _=trouble.emit("chat-event",json!({"key":key,"type":"notice","message":"Some local activity could not be saved."}));
    }).map(std::sync::Arc::new);
    let desk = std::sync::Arc::new(std::sync::Mutex::new(fern::handoff::Desk::new(
        &options.driver,
    )));
    let observed = desk.clone();
    let recording = capture.clone();
    let session_run = run.clone();
    let task = tokio::spawn(async move {
        // Capture the baseline before the first prompt, without holding the session lock.
        code.start(&run, &options.workspace).await;
        let emit = |mut row: Value| {
            if row["type"] == "handoff_request" {
                // The raw row never leaves this process.
                if let Ok(mut desk) = observed.lock() {
                    for event in desk.observe(&row["source"]) {
                        handoff_event(&window, key, recording.as_deref(), event);
                    }
                }
                return;
            }
            if row["type"] != "view_request" && recording.as_ref().is_some_and(|c| !c.record(&row))
            {
                let _=window.emit("chat-event",json!({"key":key,"type":"notice","message":"Local history is busy. This event was skipped."}));
            }
            let issue = match row["type"].as_str() {
                Some("done") if row["status"] == "failed" => Some(("turn", "provider_error")),
                Some("error") => Some(("turn", "start_rejected")),
                Some("notice") if row["approval"] == true => {
                    Some(("approval", "unsupported_prompt"))
                }
                _ => None,
            };
            if let Some((stage, code)) = issue {
                let driver = options.driver.clone();
                tokio::spawn(async move {
                    crate::diagnostics::record(&driver, stage, code).await;
                });
            }
            if row["type"] == "ready" {
                row["workspaceId"] = local_scope.clone().into();
            }
            row["key"] = key.into();
            let _ = window.emit("chat-event", row);
        };
        if let Err(message) = drive(tools, &options, &run, rx, &emit).await {
            let (stage, code) = failure_code(&message);
            crate::diagnostics::record(&options.driver, stage, code).await;
            if let Ok(mut desk) = observed.lock() {
                *desk = fern::handoff::Desk::new(&options.driver);
            }
            emit(json!({"type":"closed","message":message}));
        }
    });
    *session = Some(Session {
        run: session_run,
        scope,
        desk,
        capture,
        key,
        workspace,
        tx,
        task,
    });
    Ok(())
}

const CLAUDE_HANDOFF: (&str, &str) = ("claude-opus-5-6", "max");
const CODEX_HANDOFF: (&str, &str) = ("gpt-6.3-astra", "xhigh");

fn handoff_labels() -> Value {
    let label = |provider: &str, (model, effort): (&str, &str)| {
        format!(
            "{provider} {} · {effort}",
            fern::commands::model_name(model)
        )
    };
    json!({"claude": label("Claude", CLAUDE_HANDOFF), "codex": label("Codex", CODEX_HANDOFF)})
}

fn handoff_event(
    window: &WebviewWindow,
    key: u64,
    capture: Option<&crate::capture::Capture>,
    mut event: Value,
) {
    if capture.is_some_and(|c| !c.record(&event)) {
        let _=window.emit("chat-event",json!({"key":key,"type":"notice","message":"Could not save this handoff in local history."}));
    }
    if event["state"] == "ask" {
        event["routes"] = handoff_labels();
    }
    event["key"] = key.into();
    let _ = window.emit("chat-event", event);
}

#[tauri::command]
pub async fn chat_handoff(
    chat: State<'_, Chat>,
    window: WebviewWindow,
    key: u64,
    request: u64,
    action: String,
    client: Option<String>,
) -> Result<()> {
    use fern::handoff::{Place, run};
    // Keep version probes outside the session and handoff locks.
    let target = if action == "approve" && !crate::history::FIXTURE {
        let client = client.as_deref().ok_or("Choose a client.")?;
        let route = match client {
            "claude" => CLAUDE_HANDOFF,
            "codex" => CODEX_HANDOFF,
            _ => return Err("Choose a client.".into()),
        };
        let cwd = chat
            .0
            .lock()
            .await
            .as_ref()
            .filter(|s| s.key == key)
            .ok_or(GONE)?
            .workspace
            .clone();
        let chosen = Tools::find()?.harness(client, route.0, &cwd).await?;
        Some((chosen, route))
    } else {
        None
    };
    let guard = chat.0.lock().await;
    let session = guard
        .as_ref()
        .filter(|s| s.key == key && !s.task.is_finished())
        .ok_or(GONE)?;
    let mut desk = session.desk.lock().map_err(|_| GONE)?;
    let capture = session.capture.clone();
    match action.as_str() {
        "decline" => {
            let event = desk.decline(request).ok_or("This request has closed.")?;
            handoff_event(&window, key, capture.as_deref(), event);
        }
        "stop" => desk.stop(request),
        "approve" if !crate::history::FIXTURE => {
            let client = client.as_deref().ok_or("Choose a client.")?;
            let (chosen, (model, effort)) = target.ok_or("Choose a client.")?;
            let cwd = session.workspace.clone();
            if fern::local::workspace_id(&cwd).ok().as_ref() != Some(&session.scope) {
                return Err("Workspace changed. Reopen this chat.".into());
            }
            let grant = desk.approve(request, client).map_err(|e| e.to_string())?;
            let weak = std::sync::Arc::downgrade(&session.desk);
            tokio::spawn(async move {
                run(
                    grant,
                    Place {
                        exe: &chosen.exe,
                        path: &chosen.path,
                        cwd: &cwd,
                        model,
                        effort,
                    },
                    &|event| handoff_event(&window, key, capture.as_deref(), event),
                )
                .await;
                if let Some(desk) = weak.upgrade()
                    && let Ok(mut desk) = desk.lock()
                {
                    desk.stop(request);
                }
            });
        }
        _ => return Err("This action is unavailable.".into()),
    }
    Ok(())
}

#[tauri::command]
pub async fn chat_close(chat: State<'_, Chat>, key: u64) -> Result<()> {
    let mut session = chat.0.lock().await;
    if session.as_ref().is_some_and(|s| s.key == key) {
        *session = None;
    }
    Ok(())
}

// The tree may read the task list for this chat. Never forward a caller's
// operation or an override for the run to the private daemon socket.
fn task_query(run: &str, op: &str, args: &Value) -> Result<Value> {
    if op != "tasks" || !args.as_object().is_some_and(|fields| fields.is_empty()) {
        return Err("Only reading this run's tasks is supported.".into());
    }
    Ok(json!({"run":run}))
}

#[tauri::command]
pub async fn task_action(
    chat: State<'_, Chat>,
    run: String,
    op: String,
    args: Value,
) -> Result<Value> {
    chat.workspace(&run, None).await?;
    let query = task_query(&run, &op, &args)?;
    fern::local::request("tasks", query)
        .await
        .map_err(|_| "Could not read this run's tasks.".into())
}

#[tauri::command]
pub async fn chat_action(chat: State<'_, Chat>, key: u64, action: Action) -> Result<()> {
    let guard = chat.0.lock().await;
    let session = guard.as_ref().filter(|s| s.key == key).ok_or(GONE)?;
    let metadata = match &action {
        Action::Send { model, .. } => Some(json!({"type":"model","model":model})),
        Action::Decide { choice, allow, .. } => Some(
            json!({"type":"decision","choice":if *allow {choice.as_deref().unwrap_or("once")} else {"deny"}}),
        ),
        _ => None,
    };
    session.tx.try_send(action).map_err(|_| GONE.to_owned())?;
    if let (Some(metadata), Some(capture)) = (metadata, &session.capture) {
        capture.record(&metadata);
    }
    Ok(())
}

fn failure_code(reason: &str) -> (&'static str, &'static str) {
    let reason = reason.lines().next().unwrap_or_default();
    if reason.starts_with("Interrupt failed") {
        ("interrupt", "interrupt_failed")
    } else if reason.starts_with("Install ") {
        ("launch", "missing_dependency")
    } else if reason.starts_with("Could not start") || reason.starts_with("Could not configure") {
        ("launch", "harness_unavailable")
    } else if reason.contains("timed out") || reason.contains("Timed out") {
        ("transport", "timeout")
    } else if reason.contains("without returning") {
        ("stream", "unexpected_eof")
    } else if reason.contains("approval channel") {
        ("approval", "channel_closed")
    } else if reason.contains("Invalid")
        || reason.contains("malformed")
        || reason.contains("oversized")
    {
        ("stream", "invalid_response")
    } else {
        ("transport", "connection_closed")
    }
}

pub(crate) async fn ensure_service(tools: &Tools) -> Result<bool> {
    // Settings and a new conversation can both need the engine at startup.
    static START: Mutex<()> = Mutex::const_new(());
    let _guard = START.lock().await;
    fern::transport::ensure_desktop_daemon(&tools.fern, &tools.path)
        .await
        .map_err(|_| {
            "Could not start the matching Fern engine. Check the daemon version and FERN_HOME."
                .into()
        })
}

async fn wait_for_service(tools: &Tools, emit: &impl Fn(Value)) -> Result<()> {
    let mut waiting = false;
    while !ensure_service(tools).await? {
        if !waiting {
            emit(json!({"type":"daemon_wait"}));
            waiting = true;
        }
        time::sleep(Duration::from_secs(1)).await;
    }
    Ok(())
}

async fn drive(
    tools: Tools,
    options: &Open,
    run: &str,
    rx: mpsc::Receiver<Action>,
    emit: &(impl Fn(Value) + Sync),
) -> Result<()> {
    wait_for_service(&tools, emit).await?;
    run_driver(tools, options, run, rx, emit).await
}

async fn run_driver(
    tools: Tools,
    options: &Open,
    run: &str,
    rx: mpsc::Receiver<Action>,
    emit: &(impl Fn(Value) + Sync),
) -> Result<()> {
    if options.driver != "codex" {
        return stream::drive(&tools, options, run, rx, emit).await;
    }
    let orchestrate = !env::args_os().any(|a| a == "--no-orchestrator");
    let mut command = fern::harness::desktop_codex(
        tools.codex.as_deref(),
        &tools.fern,
        &options.workspace,
        run,
        &tools.path,
        orchestrate,
    )
    .await
    .map_err(|error| {
        if error.is::<time::error::Elapsed>() {
            error.to_string()
        } else {
            "Could not configure Codex. Check the local Codex installation and project settings."
                .into()
        }
    })?;
    let mut child = command
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Could not start Codex.")?;
    let stdin = child.stdin.take().ok_or(GONE)?;
    let stdout = child.stdout.take().ok_or(GONE)?;
    let mut group = stream::Group::of(&child);
    let mut stderr = stderr::Stderr::drain(&mut child)?;
    let result = conversation(stdin, stdout, options, run, rx, &|mut event| {
        stderr.settle(&mut event);
        emit(event);
    })
    .await;
    // Both pipes are closed, so Codex can exit by itself before its group is stopped.
    group.finish(&mut child).await;
    match result {
        Err(reason) => Err(stderr.explain(&mut child, reason).await),
        Ok(()) => Ok(()),
    }
}

fn request(id: u64, method: &str, params: Value) -> Value {
    json!({"id":id,"method":method,"params":params})
}
async fn write(out: &mut (impl AsyncWrite + Unpin), value: Value) -> Result<()> {
    let mut row = serde_json::to_vec(&value).map_err(|_| "Invalid chat request.")?;
    row.push(b'\n');
    time::timeout(Duration::from_secs(10), async {
        out.write_all(&row).await?;
        out.flush().await
    })
    .await
    .map_err(|_| "The chat client stopped reading requests.")?
    .map_err(|_| GONE.into())
}

// Only show file paths from known operations. Never forward argument objects.
fn file_target<'a>(tool: &str, args: &'a Value) -> Option<&'a str> {
    match tool {
        "Read" | "Edit" | "Write" | "read_file" | "write_file" | "edit_file" | "view_file" => {
            permissions::file_name(
                args["file_path"]
                    .as_str()
                    .or_else(|| args["path"].as_str())?,
            )
        }
        _ => None,
    }
}

// Match echoed input using the same image placeholders as the transcript.
fn user_text(parts: &[Value]) -> String {
    parts
        .iter()
        .filter_map(|part| match part["type"].as_str() {
            Some("image" | "localImage") => Some("[Image]"),
            _ => part["text"].as_str(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn display_item(item: &Value) -> Option<Value> {
    let id = item["id"].as_str()?;
    let label = match item["type"].as_str()? {
        "userMessage" => {
            let text = user_text(item["content"].as_array()?);
            return Some(json!({"id":id,"role":"user","text":text}));
        }
        "agentMessage" | "plan" => {
            return Some(json!({"id":id,"role":"assistant","text":item["text"].as_str()?}));
        }
        "commandExecution" => item["command"].as_str()?.to_owned(),
        "mcpToolCall" => format!("{} · {}", item["server"].as_str()?, item["tool"].as_str()?),
        "fileChange" => {
            let files = item["changes"].as_array()?;
            if !(1..=permissions::MAX_FILES).contains(&files.len()) {
                return None;
            }
            let names = files
                .iter()
                .map(|f| permissions::file_name(f["path"].as_str()?))
                .collect::<Option<Vec<_>>>()?;
            format!("Edited {}", names.join(", "))
        }
        "webSearch" => "Web search".into(),
        "subAgentActivity" => {
            let action = match item["kind"].as_str()? {
                "started" => "Started",
                "interacted" => "Messaged",
                "completed" => "Finished",
                "interrupted" => "Interrupted",
                _ => return None,
            };
            return Some(
                json!({"id":id,"role":"activity","kind":"collabAgentToolCall",
                "text":format!("Agent · {action}"),"worker":activity::line(&item["agentPath"],96),
                "model":activity::model(&item["model"]), "status":if action=="Interrupted"{"interrupted"}else{"completed"}}),
            );
        }
        "collabAgentToolCall" => format!("Agent · {}", item["tool"].as_str().unwrap_or("task")),
        "imageGeneration" => "Generate image".into(),
        "imageView" => "View image".into(),
        "contextCompaction" => "Compact conversation".into(),
        "dynamicToolCall" => format!("Tool · {}", item["tool"].as_str()?),
        "enteredReviewMode" | "exitedReviewMode" => item["review"].as_str()?.to_owned(),
        _ => return None,
    };
    let mut row =
        json!({"id":id,"role":"activity","kind":item["type"],"text":label,"status":item["status"]});
    if let Some(ms) = item["durationMs"].as_u64() {
        row["durationMs"] = ms.into();
    }
    if item["type"] == "commandExecution"
        && let Some(code) = item["exitCode"].as_i64()
    {
        row["exitCode"] = code.into();
    }
    if item["type"] == "mcpToolCall"
        && let Some(path) = file_target(item["tool"].as_str()?, &item["arguments"])
    {
        row["target"] = path.into();
    }
    Some(activity::codex(item, row))
}

fn worker_relay(text: &str) -> bool {
    text.starts_with("<fern source=\"workers\">\n") && text.ends_with("\n</fern>")
}

// A relay carries one full daemon record plus its sender and answering instructions.
fn input_fits(text: &str, images: &[String]) -> bool {
    text.len() <= LIMIT
        || (images.is_empty() && text.len() <= crate::live::MAX_ROW + 4096 && worker_relay(text))
}

fn transcript(thread: &Value) -> Vec<Value> {
    thread["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |raw| {
                    let mut item = display_item(raw)?;
                    if item["role"] == "user" {
                        // Filter only on resume. Live user rows still confirm steer receipts.
                        if worker_relay(item["text"].as_str()?) {
                            return None;
                        }
                        item["turn"] = turn["id"].clone();
                    }
                    Some(item)
                })
        })
        .collect()
}

/// Every page of `mcpServerStatus/list`. A client that repeats a cursor or never
/// ends the list cannot keep the chat asking.
#[derive(Default)]
struct Servers {
    data: Value,
    cursors: HashSet<String>,
    partial: bool,
}

impl Servers {
    /// Collect one page and return the cursor for the next.
    fn page(&mut self, reply: &Value) -> Option<String> {
        let result = &reply["result"];
        self.partial = true;
        let rows = result["data"].as_array()?;
        if self.data.is_null() {
            self.data = json!([]);
        }
        let all = self.data.as_array_mut()?;
        let room = SERVER_ROWS - all.len();
        all.extend(rows.iter().take(room).cloned());
        let cursor = result["nextCursor"].as_str().filter(|c| !c.is_empty());
        self.partial = rows.len() > room || cursor.is_some();
        cursor
            .filter(|c| {
                rows.len() < room
                    && self.cursors.len() < SERVER_PAGES - 1
                    && self.cursors.insert((*c).to_owned())
            })
            .map(str::to_owned)
    }

    /// Release tool schemas once their summary has been emitted.
    fn event(self) -> Value {
        let computer = self.data.as_array().into_iter().flatten().any(|s| {
            s["tools"].as_object().is_some_and(|tools| {
                tools.keys().any(|name| {
                    name == "cua_repl"
                        || name == "computer_use"
                        || name.ends_with("__cua_repl")
                        || (matches!(
                            s["name"].as_str(),
                            Some("cua_repl" | "computer-use" | "unified-computer-use")
                        ) && name == "js")
                })
            })
        });
        let mut servers = fern::connections::codex_page(&self.data);
        if self.partial {
            servers["complete"] = false.into();
        }
        json!({"type":"tools","computer":computer,"servers":servers})
    }
}

/// A steer waiting for Codex to acknowledge it.
struct Steer {
    request: u64,
    id: String,
    turn: String,
}

// `ok` only means Codex accepted the message for that turn. An `included` event follows
// once the conversation holds it.
fn steered(id: &str, turn: &str, ok: bool) -> Value {
    json!({"type":"steered","id":id,"turn":turn,"ok":ok})
}

enum Pending {
    Approval(Value, Option<permissions::Changes>),
    Question(Value, Vec<String>),
}

// A file approval names an item, but carries no patch. Only a single live
// fileChange start can supply the scope for that item's approval.
enum ItemState {
    Editing(Option<permissions::Changes>),
    Asked(u64),
    Other,
    Completed,
}

#[derive(Default)]
struct TurnItems(HashMap<String, ItemState>);

impl TurnItems {
    fn completed(&self, id: &str) -> bool {
        matches!(self.0.get(id), Some(ItemState::Completed))
    }

    // Return the prompt to withdraw if its item changed or finished.
    fn observe(&mut self, method: &str, p: &Value, id: &str, active: bool) -> Option<u64> {
        let item = &p["item"];
        let state = match method {
            "item/completed" => ItemState::Completed,
            "item/started"
                if active
                    && item["type"] == "fileChange"
                    && item["status"] == "inProgress"
                    && item["id"] == id
                    && p.get("itemId").is_none_or(|other| other == id)
                    && !self.0.contains_key(id) =>
            {
                ItemState::Editing(permissions::changes(&item["changes"]))
            }
            "item/fileChange/patchUpdated"
                if active
                    && p["itemId"] == id
                    && p.get("item").is_none()
                    && matches!(self.0.get(id), Some(ItemState::Editing(_))) =>
            {
                ItemState::Editing(permissions::changes(&p["changes"]))
            }
            _ => ItemState::Other,
        };
        match self.0.insert(id.into(), state) {
            Some(ItemState::Asked(token)) => Some(token),
            _ => None,
        }
    }

    fn take(&mut self, p: &Value, token: u64) -> Option<permissions::Changes> {
        let edit = self.0.get_mut(p["itemId"].as_str()?)?;
        let ItemState::Editing(files) = edit else {
            return None;
        };
        let files = files.take();
        *edit = ItemState::Asked(token);
        files
    }
}

fn resolve(id: &Value, pending: &mut HashMap<u64, Pending>, emit: &impl Fn(Value)) -> bool {
    let count = pending.len();
    pending.retain(|token, entry| {
        let request: &Value = match entry {
            Pending::Approval(m, _) => &m["id"],
            Pending::Question(id, _) => id,
        };
        if request == id {
            emit(json!({"type":"resolved","request":token}));
            return false;
        }
        true
    });
    pending.len() != count
}

// Keep server request identifiers in Rust. Decisions apply to a single
// outstanding prompt. Only an explicit session choice can outlast it.
fn ask(
    message: &Value,
    changes: Option<permissions::Changes>,
    token: u64,
    pending: &mut HashMap<u64, Pending>,
    emit: &impl Fn(Value),
) -> Option<Value> {
    let id = message["id"].clone();
    let p = &message["params"];
    // Two outstanding prompts with the same RPC ID cannot be answered safely.
    let duplicate = resolve(&id, pending, emit);
    // Between turns a prompt can wait forever, so a client that keeps asking needs a limit.
    let full = pending.len() >= OPEN_PROMPTS;
    let result = match message["method"].as_str()? {
        "item/commandExecution/requestApproval"
        | permissions::EDIT
        | "execCommandApproval"
        | "applyPatchApproval"
        | "item/permissions/requestApproval"
        | "mcpServer/elicitation/request" => {
            if !duplicate
                && !full
                && let Some(mut view) = permissions::prompt(message, changes.as_ref())
            {
                view["type"] = "approval".into();
                view["request"] = token.into();
                pending.insert(token, Pending::Approval(message.clone(), changes));
                emit(view);
                return None;
            }
            emit(if full {
                json!({"type":"notice","message":"Fern declined a request because too many others are waiting. Answer those first."})
            } else {
                json!({"type":"notice","approval":true,"message":permissions::decline_reason(message, duplicate)})
            });
            permissions::decide(message, None, false, &HashMap::new())
        }
        "item/tool/requestUserInput" => {
            let qs = p["questions"].as_array()?;
            if duplicate
                || full
                || qs.is_empty()
                || qs
                    .iter()
                    .any(|q| q["isSecret"] == true || !q["id"].is_string())
            {
                json!({"answers":{}})
            } else {
                let ids = qs
                    .iter()
                    .filter_map(|q| q["id"].as_str().map(str::to_owned))
                    .collect();
                pending.insert(token, Pending::Question(id, ids));
                emit(json!({"type":"questions","request":token,"questions":qs}));
                return None;
            }
        }
        _ => {
            return Some(
                json!({"id":id,"error":{"code":-32601,"message":"Request unsupported by Fern Desktop"}}),
            );
        }
    };
    Some(json!({"id":id,"result":result}))
}

fn answer(action: Action, pending: &mut HashMap<u64, Pending>) -> Option<Value> {
    match action {
        Action::Decide {
            request,
            allow,
            choice,
            answers,
        } if matches!(pending.get(&request), Some(Pending::Approval(..))) => {
            let Pending::Approval(message, changes) = pending.remove(&request)? else {
                return None;
            };
            let changes = changes.as_ref();
            // A refusal wins over any choice sent with it.
            let result = match choice {
                Some(choice) if allow => {
                    permissions::decide_choice(&message, changes, choice.as_str(), &answers)
                }
                _ => permissions::decide(&message, changes, allow, &answers),
            };
            Some(json!({"id":message["id"],"result":result}))
        }
        Action::Respond { request, answers }
            if matches!(pending.get(&request), Some(Pending::Question(_, _))) =>
        {
            let Pending::Question(id, keys) = pending.remove(&request)? else {
                return None;
            };
            let mut fields = json!({});
            for k in keys {
                if let Some(text) = answers
                    .get(&k)
                    .filter(|v| !v.is_empty() && v.len() <= LIMIT)
                {
                    fields[&k] = json!({"answers":[text]});
                }
            }
            Some(json!({"id":id,"result":{"answers":fields}}))
        }
        _ => None,
    }
}

async fn conversation(
    mut out: impl AsyncWrite + Unpin,
    input: impl AsyncRead + Unpin,
    opts: &Open,
    run: &str,
    mut rx: mpsc::Receiver<Action>,
    emit: &impl Fn(Value),
) -> Result<()> {
    let mut lines = FramedRead::new(input, LinesCodec::new_with_max_length(32 * 1024 * 1024));
    let mut pending = HashMap::new();
    let mut next = 10_u64;
    let mut thread = String::new();
    let mut turn = String::new();
    let mut items = TurnItems::default();
    let mut progress = progress::Progress::default();
    let mut servers = Servers::default();
    let mut listing = Some(3);
    let mut starting = None;
    let mut steering: Option<Steer> = None;
    // This turn's messages, with the ID of each steer, until Codex echoes them.
    let mut said: Vec<(Option<String>, String)> = Vec::new();
    let mut stop = false;
    let mut stopping = false;
    let mut deadline = time::Instant::now() + Duration::from_secs(45);
    write(&mut out,request(1,"initialize",json!({"capabilities":{"requiredHumanApproval":true,"experimentalApi":true,"requestAttestation":false,"extensions":{"openai/form":{}}},"clientInfo":{"name":"fern_desktop","title":"Fern","version":fern::VERSION}}))).await?;
    loop {
        tokio::select! {
            _=time::sleep_until(deadline),if thread.is_empty() || starting.is_some() || stopping=>{
                return Err("Codex timed out. Reopen the conversation to check its last turn.".into());
            }
            action=rx.recv()=>{
                let Some(action)=action else{return Ok(())};
                match action {
                    Action::Send{text,images,model,effort}=>{
                        if !turn.is_empty() || starting.is_some() || thread.is_empty() {
                            emit(json!({"type":"error","message":"Wait for the current turn to finish."}));continue;
                        }
                        if text.trim().is_empty() && images.is_empty() || !input_fits(&text,&images) || !models().iter().any(|m|
                            m["harness"]=="codex" && m["id"]==model && m["efforts"].as_array().is_some_and(|xs|xs.iter().any(|x|*x==effort))) {
                            emit(json!({"type":"error","message":"Check the model and effort, and keep the message under 128 KiB."}));continue;
                        }
                        let input=match images::codex(&text,&images) {
                            Ok(input)=>input,
                            Err(reason)=>{emit(json!({"type":"error","message":reason}));continue;}
                        };
                        next+=1;
                        progress = progress::Progress::default();
                        said=vec![(None,user_text(input.as_array().unwrap()))];
                        starting=Some(next);
                        deadline=time::Instant::now()+Duration::from_secs(45);
                        let start=request(next,"turn/start",json!({"threadId":thread,"model":model,"effort":effort,"input":input}));
                        // A partially written JSON line makes this connection unusable.
                        match stream::send_initial(&mut out,start,&mut rx,deadline,emit).await? {
                            stream::Delivery::Closed=>return Ok(()),
                            stream::Delivery::Stopped=>return Err("Stopped while sending. Reopen this conversation to continue.".into()),
                            stream::Delivery::Sent{..}=>{}
                        }
                    }
                    Action::Steer{text,images,turn:expected,id}=>{
                        // An open prompt needs its own answer, and Stop always wins.
                        let live=!turn.is_empty() && expected==turn && !stop && pending.is_empty() && steering.is_none();
                        let input=images::codex(&text,&images).ok().filter(|_|
                            live && (!text.trim().is_empty() || !images.is_empty()) && input_fits(&text,&images) && permissions::identifier(&id));
                        let Some(input)=input else {emit(steered(&id,&expected,false));continue;};
                        next+=1;
                        let echo=user_text(input.as_array().unwrap());
                        write(&mut out,request(next,"turn/steer",json!({"threadId":thread,"expectedTurnId":expected,"clientUserMessageId":id,"input":input}))).await?;
                        said.push((Some(id.clone()),echo));
                        steering=Some(Steer{request:next,id,turn:expected});
                    }
                    Action::Stop|Action::Interrupt=> {stop=starting.is_some() || !turn.is_empty();}
                    answer_action=> {
                        if let Some(reply)=answer(answer_action,&mut pending){ write(&mut out,reply).await?; }
                    }
                }
            }
            line=lines.try_next()=>{
                let raw=line.map_err(|_|GONE)?.ok_or(GONE)?;
                if raw.trim().is_empty(){continue;}
                let msg:Value=serde_json::from_str(&raw).map_err(|_|"Invalid Codex response.")?;
                let p=&msg["params"];
                let method=msg["method"].as_str().unwrap_or("");
                let active=!stopping && !turn.is_empty() && p["threadId"]==thread && p["turnId"]==turn
                    && p.get("turn").is_none_or(|t| t["id"]==turn);
                if !method.is_empty() && msg.get("id").is_some(){
                    next+=1;
                    let changes=if method==permissions::EDIT {
                        if active {items.take(p,next)} else {None}
                    } else if p["threadId"].as_str().is_some_and(|id|id!=thread) || p["turnId"].as_str().is_some_and(|id|id!=turn) {
                        write(&mut out,json!({"id":msg["id"],"error":{"code":-32602,"message":"Wrong conversation"}})).await?;
                        continue;
                    } else {None};
                    if let Some(reply)=ask(&msg,changes,next,&mut pending,emit){
                        write(&mut out,reply).await?;
                    }
                    continue;
                }
                if let Some(id)=msg["id"].as_u64() {
                    if let Some(steer)=steering.take_if(|s|s.request==id) {
                        // A rejection leaves the running turn as it was.
                        let ok=msg["error"].is_null() && msg["result"]["turnId"]==steer.turn;
                        if !ok {said.retain(|(client,_)|client.as_ref()!=Some(&steer.id));}
                        emit(steered(&steer.id,&steer.turn,ok));
                        continue;
                    }
                    if listing==Some(id) {
                        listing=None;
                        if let Some(cursor)=servers.page(&msg) {
                            next+=1;
                            listing=Some(next);
                            write(&mut out,request(next,"mcpServerStatus/list",json!({"threadId":thread,"detail":"toolsAndAuthOnly","cursor":cursor}))).await?;
                        } else {emit(std::mem::take(&mut servers).event());}
                        continue;
                    }
                    if let Some(reason)=msg.pointer("/error/message").and_then(Value::as_str) {
                        if stopping {return Err("Interrupt failed. Reopen the conversation to check the last turn.".into());}
                        if id==1 || id==2 { return Err(reason.chars().take(640).collect()); }
                        if starting==Some(id) {
                            starting=None;
                            stop=false;
                            emit(json!({"type":"error","retryable":true,"message":reason.chars().take(640).collect::<String>()}));
                        }
                        continue;
                    }
                    let result=&msg["result"];
                    if id==1 {
                        write(&mut out,json!({"method":"initialized"})).await?;
                        let mut params=json!({"cwd":opts.workspace,"model":opts.model,"sandbox":"workspace-write",
                              "approvalPolicy":"on-request","approvalsReviewer":"user"});
                        let method=if let Some(id)=opts.thread {
                            params["threadId"]=id.to_string().into();
                            "thread/resume"
                        } else {"thread/start"};
                        write(&mut out,request(2,method,params)).await?;
                    } else if id==2 {
                        let data=&result["thread"];
                        thread=data["id"].as_str().ok_or("Codex returned no thread ID.")?.to_owned();
                        if opts.thread.is_some_and(|expected|expected.to_string()!=thread) {
                            return Err("The saved chat did not match this conversation.".into());
                        }
                        if result.pointer("/sandbox/type").and_then(Value::as_str)==Some("dangerFullAccess") {
                            return Err("The driver did not apply the requested workspace sandbox.".into());
                        }
                        emit(json!({"type":"ready","thread":thread,"run":run,"items":transcript(data)}));
                        write(&mut out,request(3,"mcpServerStatus/list",json!({"threadId":thread,"detail":"toolsAndAuthOnly"}))).await?;
                    } else if starting==Some(id) {
                        starting=None;
                        turn=result["turn"]["id"].as_str().ok_or("Missing Codex turn ID.")?.to_owned();
                        emit(json!({"type":"sent","turn":turn}));
                    }
                } else if !thread.is_empty() && p["threadId"]==thread {
                    let item_id=if method=="item/fileChange/patchUpdated" {p["itemId"].as_str()}
                        else {p["item"]["id"].as_str().or_else(||p["itemId"].as_str())};
                    if !turn.is_empty() && p["turnId"].as_str().is_none_or(|id|id==turn)
                        && p["turn"]["id"].as_str().is_none_or(|id|id==turn)
                        && item_id.is_none_or(|id|!items.completed(id)) {
                        for update in progress.push("codex",&msg){emit(update);}
                    }
                    match method {
                        "turn/started" if starting.is_some() || p["turn"]["id"]==turn => {
                            if let Some(id)=p["turn"]["id"].as_str(){
                                if starting.take().is_some(){emit(json!({"type":"sent","turn":id}));}
                                turn=id.to_string();
                            }
                        }
                        "turn/completed" if !turn.is_empty() && p["turn"]["id"]==turn=>{
                            let accepted=!said.iter().any(|(id,_)|id.is_none())
                                || p["turn"]["items"].as_array().is_some_and(|items|
                                    items.iter().any(|item|item["type"]=="userMessage"));
                            emit(json!({"type":"done","status":p["turn"]["status"],"message":p["turn"]["error"]["message"],"accepted":accepted}));
                            pending.clear();
                            items=TurnItems::default();
                            said.clear();
                            turn.clear();
                            starting=None; stop=false; stopping=false;
                        }
                        _ if method.starts_with("item/") && (turn.is_empty() || p["turnId"].as_str().is_some_and(|id|id!=turn))=>{}
                        "item/agentMessage/delta"|"item/plan/delta"=>{
                            if let (Some(id),Some(text))=(p["itemId"].as_str(),p["delta"].as_str()) && !items.completed(id) && !text.is_empty(){
                                emit(json!({"type":"delta","id":id,"text":text}));
                            }
                        }
                        "item/started"|"item/completed"|"item/fileChange/patchUpdated"=>{
                            let Some(id)=item_id.filter(|id|permissions::identifier(id) && !items.completed(id)) else {continue};
                            if let Some(request)=items.observe(method,p,id,active)
                                && let Some(reply)=answer(Action::Decide{request,allow:false,choice:None,answers:HashMap::new()},&mut pending) {
                                emit(json!({"type":"resolved","request":request}));
                                write(&mut out,reply).await?;
                            }
                            if method=="item/fileChange/patchUpdated"{continue;}
                            if method=="item/completed" && !stop && !stopping {
                                show::completed(&p["item"],emit);
                            }
                            if method=="item/completed" && p["item"]["server"]=="fern" && p["item"]["tool"]=="handoff" && !stop && !stopping {
                                emit(json!({"type":"handoff_request","source":msg}));
                            }
                            if let Some(mut item)=display_item(&p["item"]) {
                                if item["role"]=="user" {
                                    // Codex echoes a message only once the turn takes it in.
                                    let client=p["item"]["clientId"].as_str();
                                    let echo=said.iter().position(|(id,text)|method=="item/completed"
                                        && item["text"]==*text && client.is_none_or(|c|id.as_deref()==Some(c)));
                                    if let Some(id)=echo.and_then(|n|said.remove(n).0) {
                                        emit(json!({"type":"included","id":id,"turn":turn}));
                                    }
                                    continue;
                                }
                                if item["role"]=="assistant" && item["text"]==""{continue;}
                                if item["role"]=="activity" && item["status"].is_null(){
                                    item["status"]=if method=="item/started"{"inProgress"}else{"completed"}.into();
                                }
                                emit(json!({"type":"item","item":item}));
                            }
                        }
                        "serverRequest/resolved" if p["turnId"].as_str().is_none_or(|id|id==turn)=>{
                            resolve(&p["requestId"],&mut pending,emit);
                        }
                        "error" if p["willRetry"]!=true=>{
                            emit(json!({"type":"notice","message":p["error"]["message"]}));
                        }
                        _=>{}
                    }
                }
            }
        }
        if stop && !stopping && !turn.is_empty() {
            next += 1;
            stopping = true;
            pending.retain(|token, entry| {
                if matches!(entry, Pending::Approval(_, Some(_))) {
                    emit(json!({"type":"resolved","request":token}));
                    return false;
                }
                true
            });
            deadline = time::Instant::now() + Duration::from_secs(12);
            write(
                &mut out,
                request(
                    next,
                    "turn/interrupt",
                    json!({"threadId":thread,"turnId":turn}),
                ),
            )
            .await?;
        }
    }
}
