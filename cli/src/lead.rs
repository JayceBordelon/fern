//! The Orchestrator's client: one process, its stream and the thread it works on. Whoever drives it
//! gets presentation events, never an unrestricted JSON-RPC endpoint.
mod activity;
mod agy;
mod claude;
mod images;
pub mod inventory;
mod permissions;
pub(crate) use agy::called as agy_called;
pub(crate) use permissions::{identifier, unseen};
pub(crate) use stderr::Tail;
mod progress;
mod show;
mod stderr;
mod stream;
#[cfg(test)]
mod tests;
use futures_util::TryStreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fmt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    process::Command,
    sync::mpsc,
    task::JoinHandle,
    time,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
pub const GONE: &str = "The client closed the connection.";
pub(crate) const LIMIT: usize = 128 * 1024;
/// Room for the note that Heldout can add below a message of the user.
const NOTE: usize = 4096;
/// The daemon bounds a whole JSON record, including its message.
pub const MAX_ROW: usize = 8 * 1024 * 1024;
const SERVER_PAGES: usize = 32;
const SERVER_ROWS: usize = 512;
const OPEN_PROMPTS: usize = 256;
const CATALOG: &str = include_str!("../models.json");

pub fn models() -> Vec<Value> {
    serde_json::from_str::<Value>(CATALOG).unwrap()["routes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["available"] != false)
        .map(|m| {
            json!({
                "id":m["id"],"name":crate::commands::model_name(m["id"].as_str().unwrap()),
                "harness":m["harness"],"efforts":m["efforts"],"defaultEffort":m["defaultEffort"]
            })
        })
        .collect()
}

/// Where the clients and the engine are. Without an explicit client the newest installed one runs.
pub struct Tools {
    pub codex: Option<PathBuf>,
    pub claude: Option<PathBuf>,
    pub agy: Option<PathBuf>,
    pub heldout: PathBuf,
    pub path: OsString,
}

impl Tools {
    /// What the daemon itself was started with.
    pub(crate) fn installed() -> Result<Self> {
        Ok(Self {
            codex: None,
            claude: None,
            agy: None,
            heldout: std::env::current_exe().map_err(|_| "Cannot find the heldout executable.")?,
            path: std::env::var_os("PATH").unwrap_or_default(),
        })
    }

    pub fn exe(&self, harness: &str) -> Option<&Path> {
        match harness {
            "codex" => self.codex.as_deref(),
            "claude" => self.claude.as_deref(),
            "agy" => self.agy.as_deref(),
            _ => None,
        }
    }

    pub async fn harness(
        &self,
        name: &str,
        model: &str,
        cwd: &Path,
    ) -> Result<crate::harness::DesktopHarness> {
        crate::harness::desktop_harness(name, model, self.exe(name), &self.path, cwd)
            .await
            .map_err(|e| sentence(&e))
    }
}

#[derive(Deserialize, Debug)]
pub struct Open {
    pub workspace: PathBuf,
    pub model: String,
    pub driver: String,
    pub thread: Option<Uuid>,
    pub run: Option<String>,
    /// Works alone, without the tools for agents.
    #[serde(skip)]
    pub solo: bool,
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

pub async fn drive(
    tools: Tools,
    options: &Open,
    run: &str,
    rx: mpsc::Receiver<Action>,
    emit: &(impl Fn(Value) + Sync),
) -> Result<()> {
    if options.driver != "codex" {
        return stream::drive(&tools, options, run, rx, emit).await;
    }
    let mut command = crate::harness::desktop_codex(
        tools.codex.as_deref(),
        &tools.heldout,
        &options.workspace,
        run,
        &tools.path,
        !options.solo,
    )
    .await
    .map_err(|error| {
        if error.is::<time::error::Elapsed>() || error.is::<crate::harness::NotInstalled>() {
            sentence(&error)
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
    emit(json!({"type":"process","pid":child.id()}));
    let mut stderr = stderr::Stderr::drain(&mut child, "codex")?;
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

/// Whether the client says that it has no session with this ID.
pub(crate) fn lost(message: &str) -> bool {
    let agy = |line: &str| {
        line.strip_prefix("error: conversation \"")
            .and_then(|rest| rest.strip_suffix("\" not found"))
            .is_some_and(|id| !id.contains('"'))
    };
    message.contains("No conversation found with session ID")
        || message.contains("no rollout found for thread id")
        || message.lines().any(agy)
}

/// Whether the client says that it has no login, in its answer or in its error output. Codex only says
/// so when it is asked, see `no_login`.
pub(crate) fn signed_out(driver: &str, message: &str, errors: &str) -> bool {
    message == crate::harness::signed_out(driver)
        || match driver {
            "claude" => message.starts_with("Not logged in"),
            "agy" => errors.lines().any(|line| {
                let line = line.to_ascii_lowercase();
                line.starts_with("error: authentication required")
            }),
            _ => false,
        }
}

/// The error of Claude Code with a command that works here, if it asks for `/login`, which only its own
/// terminal has.
fn asks_login(driver: &str, message: &str) -> Option<String> {
    let ask = "un /login";
    (driver == "claude" && message.contains(ask))
        .then(|| message.replace(ask, "un claude auth login in a terminal"))
}

/// Whether a failed Codex turn was refused for its credentials.
fn unauthorized(error: &Value) -> bool {
    let info = &error["codexErrorInfo"];
    let mut kinds = info
        .as_object()
        .into_iter()
        .flat_map(|kinds| kinds.values());
    info == "unauthorized" || kinds.any(|kind| kind["httpStatusCode"] == 401)
}

/// Whether Codex answers `account/read` with no account although its provider needs one. A custom
/// provider needs none.
fn no_login(account: &Value) -> bool {
    account["account"].is_null() && account["requiresOpenaiAuth"] == true
}

/// An error of the harness code as a sentence for the chat.
pub(crate) fn sentence(error: &anyhow::Error) -> String {
    let error = error.to_string();
    let mut message = error.trim_start_matches("heldout: ").to_owned();
    if let Some(first) = message.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    if !message.ends_with(['.', '!', '?']) {
        message.push('.');
    }
    message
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
    .map_err(|_| "The client stopped reading its input.")?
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
    text.starts_with("<heldout source=\"workers\">\n") && text.ends_with("\n</heldout>")
}

// A relay carries one full daemon record plus its sender and answering instructions.
/// Why this client cannot take a message, before anything is stored or sent.
pub(crate) fn check_input(driver: &str, text: &str, images: &[String]) -> Result<()> {
    if text.len() > LIMIT {
        return Err("Keep the message under 128 KiB.".into());
    }
    match driver {
        "codex" => images::codex(text, images),
        "claude" => images::claude(text, images),
        _ => images::agy(text, images),
    }
    .map(drop)
}

fn input_fits(text: &str, images: &[String]) -> bool {
    text.len() <= LIMIT + NOTE
        || (images.is_empty() && text.len() <= MAX_ROW + 4096 && worker_relay(text))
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
        let mut servers = crate::connections::codex_page(&self.data);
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

// `ok` means the turn took the message in. Codex drops one that it only acknowledged when Stop ends the turn.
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
    run: &str,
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
                && let Some(mut view) = permissions::prompt(message, changes.as_ref(), run)
            {
                view["type"] = "approval".into();
                view["request"] = token.into();
                pending.insert(token, Pending::Approval(message.clone(), changes));
                emit(view);
                return None;
            }
            emit(if full {
                json!({"type":"notice","message":"Heldout declined a request because too many others are waiting. Answer those first."})
            } else {
                json!({"type":"notice","approval":true,"message":permissions::decline_reason(message, duplicate, run)})
            });
            permissions::decide(message, None, false, &HashMap::new(), run)
        }
        "item/tool/requestUserInput" => {
            let qs = p["questions"].as_array().map_or(&[][..], Vec::as_slice);
            if duplicate
                || full
                || qs.is_empty()
                || qs
                    .iter()
                    .any(|q| q["isSecret"] == true || !q["id"].is_string())
            {
                emit(
                    json!({"type":"notice","approval":true,"message":"Heldout cannot show a question from Codex and returned no answer. Reply in the chat instead."}),
                );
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
                json!({"id":id,"error":{"code":-32601,"message":"Request unsupported by the Heldout app"}}),
            );
        }
    };
    Some(json!({"id":id,"result":result}))
}

fn answer(action: Action, run: &str, pending: &mut HashMap<u64, Pending>) -> Option<Value> {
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
                    permissions::decide_choice(&message, changes, choice.as_str(), &answers, run)
                }
                _ => permissions::decide(&message, changes, allow, &answers, run),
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
    let mut lines = crate::wire::Rows::of(input);
    let mut pending = HashMap::new();
    let mut next = 10_u64;
    let mut thread = String::new();
    let mut turn = String::new();
    let mut items = TurnItems::default();
    let mut progress = progress::Progress::default();
    let mut quiet = progress::Quiet::new();
    let mut servers = Servers::default();
    let mut listing = Some(3);
    let mut starting = None;
    let mut steering: Option<Steer> = None;
    // This turn's messages, with the ID of each steer, until Codex echoes them.
    let mut said: Vec<(Option<String>, String)> = Vec::new();
    // The error that ends this turn, until the turn says so itself.
    let mut fault: Option<Value> = None;
    // The end of a refused turn, until Codex says whether it has a login.
    let mut refused: Option<(u64, Value)> = None;
    let mut stop = false;
    let mut stopping = false;
    // Stop waits for a compaction, because the next message would need it again.
    let mut compaction: Option<String> = None;
    let mut deferred = false;
    let mut deadline = time::Instant::now() + Duration::from_secs(45);
    write(&mut out,request(1,"initialize",json!({"capabilities":{"requiredHumanApproval":true,"experimentalApi":true,"requestAttestation":false,"extensions":{"openai/form":{}}},"clientInfo":{"name":"heldout_desktop","title":"Heldout","version":crate::VERSION}}))).await?;
    loop {
        tokio::select! {
            _=time::sleep_until(deadline),if thread.is_empty() || starting.is_some() || stopping || refused.is_some()=>{
                if let Some((_,done))=refused.take() {emit(done);continue;}
                return Err("Codex timed out.".into());
            }
            _=time::sleep_until(quiet.due()),if !turn.is_empty() && !quiet.told=>emit(quiet.tell()),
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
                        match stream::deliver(&mut out,start,&mut rx,deadline,emit).await? {
                            stream::Delivery::Closed=>return Ok(()),
                            stream::Delivery::Stopped=>return Err("Stopped while sending.".into()),
                            stream::Delivery::Sent{..}=>{}
                        }
                    }
                    Action::Steer{text,images,turn:expected,id}=>{
                        // An open prompt needs its own answer, and Stop always wins. A request that an earlier turn
                        // left open blocks nothing.
                        let live=!turn.is_empty() && expected==turn && !stop && !deferred && pending.is_empty()
                            && steering.as_ref().is_none_or(|s|s.turn!=turn);
                        let input=images::codex(&text,&images).ok().filter(|_|
                            live && (!text.trim().is_empty() || !images.is_empty()) && input_fits(&text,&images) && permissions::identifier(&id));
                        let Some(input)=input else {emit(steered(&id,&expected,false));continue;};
                        next+=1;
                        let echo=user_text(input.as_array().unwrap());
                        write(&mut out,request(next,"turn/steer",json!({"threadId":thread,"expectedTurnId":expected,"clientUserMessageId":id,"input":input}))).await?;
                        said.push((Some(id.clone()),echo));
                        steering=Some(Steer{request:next,id,turn:expected});
                    }
                    Action::Stop|Action::Interrupt if compaction.is_some() && !deferred && !stop=>{
                        deferred=true;
                        emit(json!({"type":"stopping","after":"compaction"}));
                    }
                    Action::Stop|Action::Interrupt=> {stop=starting.is_some() || !turn.is_empty();}
                    answer_action=> {
                        if let Some(reply)=answer(answer_action,run,&mut pending){ write(&mut out,reply).await?; }
                    }
                }
            }
            line=lines.try_next()=>{
                let Ok(Some(raw))=line else {
                    if let Some((_,done))=refused.take() {emit(done);}
                    if let Some(message)=fault.take() {emit(json!({"type":"notice","message":message}));}
                    return Err(GONE.into());
                };
                if let Some(event)=quiet.heard() {emit(event);}
                if raw.trim().is_empty(){continue;}
                let msg:Value=serde_json::from_str(&raw).map_err(|_|"Invalid Codex response.")?;
                let p=&msg["params"];
                let method=msg["method"].as_str().unwrap_or("");
                let active=!stopping && !turn.is_empty() && p["threadId"]==thread && p["turnId"]==turn
                    && p.get("turn").is_none_or(|t| t["id"]==turn);
                if !method.is_empty() && msg.get("id").is_some(){
                    let token=crate::request_number();
                    let changes=if method==permissions::EDIT {
                        if active {items.take(p,token)} else {None}
                    } else if p["threadId"].as_str().is_some_and(|id|id!=thread) || p["turnId"].as_str().is_some_and(|id|id!=turn) {
                        write(&mut out,json!({"id":msg["id"],"error":{"code":-32602,"message":"Wrong conversation"}})).await?;
                        continue;
                    } else {None};
                    if let Some(reply)=ask(&msg,changes,token,run,&mut pending,emit){
                        write(&mut out,reply).await?;
                    }
                    continue;
                }
                if let Some(id)=msg["id"].as_u64() {
                    if let Some(steer)=steering.take_if(|s|s.request==id) {
                        // A rejection leaves the running turn as it was. An acknowledged message waits for its
                        // echo, which cannot come once the turn is over.
                        let ok=msg["error"].is_null() && msg["result"]["turnId"]==steer.turn;
                        if !ok || steer.turn!=turn {
                            said.retain(|(client,_)|client.as_ref()!=Some(&steer.id));
                            emit(steered(&steer.id,&steer.turn,false));
                        }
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
                    if let Some((_,mut done))=refused.take_if(|(asked,_)|*asked==id) {
                        let gone=no_login(&msg["result"]);
                        if gone {done["message"]=crate::harness::signed_out("codex").into();}
                        emit(done);
                        // A running Codex does not notice a later login, so the next message needs a new one.
                        if gone {return Ok(());}
                        continue;
                    }
                    if let Some(reason)=msg.pointer("/error/message").and_then(Value::as_str) {
                        if stopping {return Err("Interrupt failed.".into());}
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
                            return Err("Codex resumed a different session.".into());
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
                        if p["item"]["type"]=="contextCompaction" {
                            if method=="item/started" {compaction=item_id.map(str::to_owned);}
                            else if method=="item/completed" {
                                compaction=None;
                                stop|=std::mem::take(&mut deferred);
                            }
                        }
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
                            // Codex drops what the turn did not take in, so it waits again. An open request still
                            // gets its answer.
                            for (id,_) in said.drain(..) {
                                if let Some(id)=id.filter(|id|steering.as_ref().is_none_or(|s|s.id!=*id)) {
                                    emit(steered(&id,&turn,false));
                                }
                            }
                            let error=&p["turn"]["error"];
                            let mut done=json!({"type":"done","status":p["turn"]["status"],"message":error["message"],"accepted":accepted});
                            if let Some(message)=fault.take() {
                                if done["status"]!="failed" {emit(json!({"type":"notice","message":message}));}
                                else if done["message"].is_null() {done["message"]=message;}
                            }
                            if done["status"]=="failed" && unauthorized(error) {
                                next+=1;
                                deadline=time::Instant::now()+Duration::from_secs(5);
                                write(&mut out,request(next,"account/read",json!({"refreshToken":false}))).await?;
                                refused=Some((next,done));
                            } else {emit(done);}
                            pending.clear();
                            items=TurnItems::default();
                            turn.clear();
                            starting=None; stop=false; stopping=false;
                            compaction=None; deferred=false;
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
                                && let Some(reply)=answer(Action::Decide{request,allow:false,choice:None,answers:HashMap::new()},run,&mut pending) {
                                emit(json!({"type":"resolved","request":request}));
                                write(&mut out,reply).await?;
                            }
                            if method=="item/fileChange/patchUpdated"{continue;}
                            if method=="item/completed" && !stop && !stopping {
                                show::completed(&p["item"],emit);
                            }
                            if method=="item/completed" && p["item"]["server"]=="heldout" && p["item"]["tool"]=="handoff" && !stop && !stopping {
                                emit(json!({"type":"handoff_request","source":msg}));
                            }
                            if let Some(mut item)=display_item(&p["item"]) {
                                if item["role"]=="user" {
                                    // Codex echoes a message only once the turn takes it in.
                                    let client=p["item"]["clientId"].as_str();
                                    let echo=said.iter().position(|(id,text)|method=="item/completed"
                                        && client.map_or(item["text"]==*text,|c|id.as_deref()==Some(c)));
                                    if let Some(id)=echo.and_then(|n|said.remove(n).0) {
                                        // The echo answers the request too, and can come before its reply.
                                        steering.take_if(|s|s.id==id);
                                        emit(steered(&id,&turn,true));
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
                            let message=&p["error"]["message"];
                            // The end of the turn repeats it.
                            if turn.is_empty() {emit(json!({"type":"notice","message":message}));}
                            else {fault=Some(message.clone());}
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
