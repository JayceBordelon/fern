//! Resume by the exact returned session, never "last". Claude can interrupt in place.
mod questions;
use super::*;
use crate::harness::{StreamTurn, desktop_stream};
use crate::wire::Rows;
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio_util::codec::FramedRead;

const START_TIMEOUT: &str = "Timed out waiting for the harness to start.";
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(10);
const START_LIMIT: Duration = Duration::from_secs(90);
// Rows to read before looking for an action.
const BURST: usize = 256;
// Claude repeats its compaction status about every 30 seconds.
const COMPACT_LIMIT: Duration = Duration::from_secs(300);

/// Each harness leads its own process group. The tools in it can outlive the harness,
/// so Stop and failures end the whole group.
pub(super) struct Group(Option<libc::pid_t>);

impl Group {
    pub(super) fn of(child: &Child) -> Self {
        Self(child.id().map(|id| id as libc::pid_t))
    }

    fn signal(&self, signal: i32) -> bool {
        // SAFETY: the ID names the private group created for our own child.
        self.0
            .is_some_and(|id| unsafe { libc::killpg(id, signal) } == 0)
    }

    /// Give the harness time to clean up, then kill what is left.
    async fn stop(&mut self, child: &mut Child) {
        self.signal(libc::SIGTERM);
        let gone = time::timeout(Duration::from_millis(1500), async {
            let _ = child.wait().await;
            while self.signal(0) {
                time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        if gone.is_err() {
            self.signal(libc::SIGKILL);
            let _ = child.wait().await;
        }
        self.0 = None;
    }

    /// Wait for a harness whose input has closed. Keep what it left running on purpose.
    pub(super) async fn finish(&mut self, child: &mut Child) {
        if time::timeout(Duration::from_secs(2), child.wait())
            .await
            .is_err()
        {
            self.stop(child).await;
        }
        self.0 = None;
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.signal(libc::SIGKILL);
    }
}

fn user_message(driver: &str, content: Value) -> Value {
    if driver == "agy" {
        json!({"event":"user","message":{"content":content}})
    } else {
        json!({"type":"user","uuid":Uuid::new_v4(),"message":{"role":"user","content":content},"parent_tool_use_id":null})
    }
}

fn main_thread(row: &Value) -> bool {
    row["parent_tool_use_id"].is_null() && row["agent_id"].is_null()
}

/// Whether this row proves that Claude has the message. Claude names it when it starts the
/// request, in the replay once the model answers, and in the result of a local command.
fn took(row: &Value, id: &str) -> bool {
    if !main_thread(row) {
        return false;
    }
    let names = |list: &Value| {
        list.as_array()
            .is_some_and(|ids| ids.iter().any(|x| x == id))
    };
    if names(&row["user_message_uuids"]) {
        return true;
    }
    // Claude replays tool results and its own notices too, under other IDs.
    let content = &row["message"]["content"];
    row["type"] == "user"
        && row["isReplay"] == true
        && (row["uuid"].is_null() || row["uuid"] == id)
        && (content.is_string()
            || content.as_array().is_some_and(|parts| {
                !parts.is_empty()
                    && parts
                        .iter()
                        .all(|p| p["type"] == "text" || p["type"] == "image")
            }))
}

// A steer outside its live turn goes back to the queue.
fn refuse(action: &Action, emit: &impl Fn(Value)) {
    match action {
        Action::Steer { id, turn, .. } => emit(steered(id, turn, false)),
        Action::Send { .. } => emit(
            json!({"type":"notice","message":"Message not sent. Wait for this turn to finish."}),
        ),
        _ => {}
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Delivery {
    Sent { interrupt: bool },
    Stopped,
    Closed,
}

pub(super) async fn deliver(
    input: &mut (impl AsyncWrite + Unpin),
    message: Value,
    rx: &mut mpsc::Receiver<Action>,
    deadline: time::Instant,
    emit: &impl Fn(Value),
) -> Result<Delivery> {
    // Keep partial writes across unrelated actions. Cancellation discards the pipe.
    // Claude can take an interrupt record as soon as the user record is complete.
    let claude = message["type"] == "user";
    let mut interrupt = false;
    let send = write(input, message);
    tokio::pin!(send);
    loop {
        tokio::select! {
            biased;
            _ = time::sleep_until(deadline) => return Err(START_TIMEOUT.into()),
            action = rx.recv() => match action {
                None => return Ok(Delivery::Closed),
                Some(Action::Interrupt) if claude => interrupt = true,
                Some(Action::Stop | Action::Interrupt) => return Ok(Delivery::Stopped),
                Some(action) => refuse(&action, emit),
            },
            result = &mut send => {
                result?;
                return Ok(Delivery::Sent { interrupt });
            }
        }
    }
}

// Heldout validates its own tool arguments. A handoff only proposes a call and
// still needs a separate, single-use approval before the other client starts.
fn heldout_request(request: &Value) -> bool {
    let Some(tool) = request["tool_name"].as_str() else {
        return false;
    };
    if tool == crate::view::TOOL {
        return crate::view::acknowledge(&request["input"]).is_ok();
    }
    if tool == crate::handoff::TOOL {
        return crate::handoff::acknowledge(&request["input"]).is_ok();
    }
    request["input"].is_object()
        && tool
            .strip_prefix(activity::HELDOUT)
            .is_some_and(permissions::identifier)
}

// Describe one Claude tool call as the matching Codex prompt. The same display filter
// then shows the whole scope or declines it. Raw arguments never reach the webview.
fn approval(request: &Value, run: &str) -> Option<Value> {
    let tool = request["tool_name"].as_str()?;
    let input = &request["input"];
    let args = input.as_object()?;
    let only = |keys: &str| {
        args.keys()
            .all(|k| keys.split(' ').any(|key| key == k))
            .then_some(())
    };
    // Like a Codex patch, an edit names its file and leaves out the text.
    let edit = |op: &str, key: &str| {
        let name = permissions::file_name(input[key].as_str()?)?;
        Some(json!({"kind":"edit","command":format!("{op} {name}"),"path":null,"reason":""}))
    };
    let call = |detail: &str| {
        let schema = json!({"type":"object","properties":{}});
        (
            "mcpServer/elicitation/request",
            json!({"serverName":tool,"mode":"form","message":detail,"requestedSchema":schema}),
        )
    };
    let (method, params) = match tool {
        "Edit" => {
            only("file_path old_string new_string replace_all")?;
            return edit("update", "file_path");
        }
        "Write" => {
            only("file_path content")?;
            return edit("write", "file_path");
        }
        "NotebookEdit" => {
            only("notebook_path cell_id cell_type edit_mode new_source")?;
            return edit("update", "notebook_path");
        }
        "Bash" => {
            only("command description timeout run_in_background dangerouslyDisableSandbox")?;
            let command = input["command"].as_str()?;
            let mut notes = Vec::new();
            for (flag, note) in [
                ("run_in_background", "Keeps running in the background."),
                ("dangerouslyDisableSandbox", "Runs outside the sandbox."),
            ] {
                match &input[flag] {
                    Value::Null | Value::Bool(false) => {}
                    Value::Bool(true) => notes.push(note),
                    _ => return None,
                }
            }
            let reason = (!notes.is_empty()).then(|| notes.join(" "));
            (
                "item/commandExecution/requestApproval",
                json!({"command":command,"reason":reason}),
            )
        }
        "WebFetch" => {
            only("url prompt")?;
            // A query or fragment can carry data out. Only offer a plain page.
            let url = reqwest::Url::parse(input["url"].as_str()?).ok()?;
            let page = url.as_str().strip_prefix("https://")?;
            if page.contains(['?', '#', '@']) {
                return None;
            }
            call(page)
        }
        // Only Respond can answer this tool.
        questions::TOOL => return None,
        // Do not forward arbitrary connector arguments, typed values or request bodies
        // into the approval surface. An unknown operation needs the original client.
        _ => {
            only(
                "worker operation action path file_path pattern query directory domain owner repo issue_number limit offset",
            )?;
            if !args
                .values()
                .all(|v| v.is_string() || v.is_number() || v.is_boolean())
            {
                return None;
            }
            call(&input.to_string())
        }
    };
    let mut view = permissions::prompt(&json!({"method":method,"params":params}), None, run)?;
    // Claude does not say where a call runs, so two that read the same can still differ.
    view.as_object_mut()?.remove("batch");
    Some(view)
}

// Withdraw every open prompt for this Claude request. Return whether there were any.
fn withdraw(row: &Value, pending: &mut HashMap<u64, Value>, emit: &impl Fn(Value)) -> bool {
    let count = pending.len();
    pending.retain(|token, open| {
        let keep = open["request_id"] != row["request_id"];
        if !keep {
            emit(json!({"type":"resolved","request":token}));
        }
        keep
    });
    pending.len() != count
}

fn control(request: &Value, allow: bool) -> Value {
    let reply = if allow {
        json!({"behavior":"allow","updatedInput":request["request"]["input"]})
    } else {
        json!({"behavior":"deny","message":"Permission declined"})
    };
    json!({"type":"control_response","response":{"request_id":request["request_id"],"subtype":"success","response":reply}})
}

async fn send_control(input: &mut (impl AsyncWrite + Unpin), reply: Value) -> Result<()> {
    time::timeout(Duration::from_secs(2), write(input, reply))
        .await
        .map_err(|_| "The approval channel timed out.")?
        .map_err(|_| "The approval channel closed.".into())
}

// How long to wait for the next row once Claude reports that it is compacting or retrying.
fn patience(driver: &str, row: &Value) -> Option<Duration> {
    if driver != "claude" || row["type"] != "system" {
        return None;
    }
    match row["subtype"].as_str()? {
        "status" if row["status"] == "compacting" => Some(COMPACT_LIMIT),
        "status" => row["compact_result"].is_string().then_some(START_LIMIT),
        "api_retry" => {
            let delay = row["retry_delay_ms"].as_u64().unwrap_or_default();
            Some(START_LIMIT + Duration::from_millis(delay.min(600_000)))
        }
        _ => None,
    }
}

async fn request(input: &mut ChildStdin, request: Value) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    write(
        input,
        json!({"type":"control_request","request_id":id,"request":request}),
    )
    .await?;
    Ok(id)
}

async fn request_interrupt(input: &mut ChildStdin) -> Result<String> {
    request(input, json!({"subtype":"interrupt"})).await
}

// Claude compacts before its next answer once the chat is this full.
fn full(usage: &Value) -> bool {
    let count = |key: &str| usage[key].as_u64().filter(|n| *n > 0);
    usage["isAutoCompactEnabled"] == true
        && count("totalTokens")
            .zip(count("autoCompactThreshold"))
            .is_some_and(|(total, limit)| total >= limit)
}

fn compaction(state: &str) -> Value {
    json!({"type":"compaction","state":state})
}

// Let go of the idle client, and of the compaction that ends with it.
fn retire(idle: &mut Option<ClaudeLead>, emit: &impl Fn(Value)) {
    if idle.take().is_some_and(|lead| lead.compact.is_some()) {
        emit(compaction("done"));
    }
}

fn answers(row: &Value, request: Option<&String>) -> bool {
    row["type"] == "control_response"
        && request.is_some_and(|id| row["response"]["request_id"] == **id)
}

// Claude writes these rows itself, for a local command or an error.
fn synthetic(row: &Value) -> bool {
    row["type"] == "assistant" && row["message"]["model"] == "<synthetic>"
}

// A finished task only opens a turn once Claude starts to work on it.
fn background_row(row: &Value, idle: bool) -> bool {
    main_thread(row)
        && !synthetic(row)
        && (idle && row["type"] == "system" && row["subtype"] == "init"
            || matches!(
                row["type"].as_str(),
                Some("stream_event" | "assistant" | "control_request")
            ))
}

// The child and its pipes live across turns. Each turn still has its own decoder,
// prompts, usage and output IDs.
struct ClaudeLead {
    model: String,
    effort: String,
    child: Child,
    group: Group,
    stderr: stderr::Stderr,
    input: ChildStdin,
    lines: FramedRead<ChildStdout, Rows>,
    // The open question about how full the chat is.
    probe: Option<String>,
    // The compaction that Heldout started between turns.
    compact: Option<String>,
}

pub(super) async fn drive(
    tools: &Tools,
    opts: &Open,
    run: &str,
    mut rx: mpsc::Receiver<Action>,
    emit: &(impl Fn(Value) + Sync),
) -> Result<()> {
    let driver = opts.driver.as_str();
    if !matches!(driver, "claude" | "agy") {
        return Err("Unknown harness.".into());
    }
    let orchestrate = !opts.solo;
    let mut session = opts.thread.map(|id| id.to_string());
    let mut idle: Option<ClaudeLead> = None;
    let mut resume = None;
    // The compaction a message waits behind.
    let mut behind: Option<String> = None;
    emit(json!({"type":"ready","thread":session,"run":run,"items":[]}));
    'chat: loop {
        // The turn is over and its process gone, and the compaction with it.
        if behind.take().is_some() {
            emit(compaction("done"));
        }
        let mut first = None;
        let action = if let Some(action) = resume.take() {
            Some(action)
        } else if let Some(lead) = idle.as_mut() {
            tokio::select! {
                biased;
                line = lead.lines.try_next() => {
                    let Ok(Some(raw)) = line else {
                        retire(&mut idle, emit);
                        continue;
                    };
                    let Ok(row) = serde_json::from_str::<Value>(&raw) else {continue};
                    if answers(&row, lead.probe.as_ref()) {
                        lead.probe = None;
                        // The next message would wait a minute or more for this. Do it now.
                        if full(&row["response"]["response"]) {
                            let command = user_message(driver, "/compact".into());
                            let id = command["uuid"].as_str().map(str::to_owned);
                            if send_control(&mut lead.input, command).await.is_ok() {
                                lead.compact = id;
                                emit(compaction("started"));
                            }
                        }
                        continue;
                    }
                    if let Some(id) = lead.compact.as_deref() {
                        // Its rows belong to no turn.
                        if row["type"] == "result" && took(&row, id) {
                            lead.compact = None;
                            emit(compaction("done"));
                        }
                        continue;
                    }
                    if !background_row(&row, true) {
                        continue;
                    }
                    // Reuse the same decoder and permission path as a user turn.
                    first = Some(raw);
                    None
                }
                _ = lead.child.wait() => {
                    retire(&mut idle, emit);
                    continue;
                }
                action = rx.recv() => action,
            }
        } else {
            rx.recv().await
        };
        let (model, effort, message) = match action.as_ref() {
            Some(Action::Send {
                text,
                images,
                model,
                effort,
            }) => {
                if text.trim().is_empty() && images.is_empty()
                    || !input_fits(text, images)
                    || !models().iter().any(|m| {
                        m["harness"] == driver
                            && m["id"] == *model
                            && m["efforts"]
                                .as_array()
                                .is_some_and(|xs| xs.iter().any(|x| *x == *effort))
                    })
                {
                    emit(
                        json!({"type":"error","message":"Check the selected model, effort and message size."}),
                    );
                    continue;
                }
                let content = if driver == "claude" {
                    images::claude(text, images)
                } else {
                    images::agy(text, images)
                };
                match content {
                    Ok(value) => (
                        model.clone(),
                        effort.clone(),
                        Some(user_message(driver, value)),
                    ),
                    Err(reason) => {
                        emit(json!({"type":"error","message":reason}));
                        continue;
                    }
                }
            }
            Some(Action::Stop) => {
                retire(&mut idle, emit);
                continue;
            }
            Some(other) => {
                refuse(other, emit);
                continue;
            }
            None if first.is_some() => {
                let lead = idle.as_ref().unwrap();
                (lead.model.clone(), lead.effort.clone(), None)
            }
            None => return Ok(()),
        };
        if idle
            .as_ref()
            .is_some_and(|lead| lead.model != model || lead.effort != effort)
        {
            retire(&mut idle, emit);
        }
        let previous = idle.take();
        let reused = previous.is_some();
        let mut probe = None;
        let mut prepared;
        let (mut child, mut group, mut stderr, mut input, mut lines) = if let Some(lead) = previous
        {
            behind = lead.compact;
            probe = lead.probe;
            (lead.child, lead.group, lead.stderr, lead.input, lead.lines)
        } else {
            prepared = match desktop_stream(StreamTurn {
                exe: tools.exe(driver),
                path: &tools.path,
                heldout: &tools.heldout,
                cwd: &opts.workspace,
                harness: driver,
                run,
                model: &model,
                effort: &effort,
                resume: session.as_deref(),
                orchestrate,
            })
            .await
            {
                Ok(prepared) => prepared,
                Err(reason) => {
                    emit(json!({"type":"error","message":sentence(&reason)}));
                    continue;
                }
            };
            let mut child = prepared
                .cmd
                .stderr(Stdio::piped())
                .process_group(0)
                .spawn()
                .map_err(|_| "Could not start the selected harness.")?;
            let group = Group::of(&child);
            emit(json!({"type":"process","pid":child.id()}));
            let stderr = stderr::Stderr::drain(&mut child, driver)?;
            let input = child.stdin.take().ok_or("No input channel.")?;
            let output = child.stdout.take().ok_or("No response channel.")?;
            let lines = Rows::of(output);
            (child, group, stderr, input, lines)
        };
        let timeout = time::Instant::now() + START_LIMIT;
        let mut awaiting = message.is_some();
        let mut interrupt = None;
        // The message on the pipe that Claude has not taken yet.
        let mut wanted = None;
        if let Some(message) = message {
            wanted = message["uuid"].as_str().map(str::to_owned);
            match deliver(&mut input, message, &mut rx, timeout, emit).await {
                Err(reason) if reused && reason == GONE => {
                    // The idle lead exited between the liveness check and the first write.
                    resume = action;
                    continue;
                }
                Err(reason) => {
                    drop(input);
                    group.finish(&mut child).await;
                    let message = stderr.explain(&mut child, reason).await;
                    emit(json!({"type":"error","retryable":true,"message":message}));
                    continue;
                }
                Ok(Delivery::Closed) => return Ok(()),
                Ok(Delivery::Stopped) => {
                    group.stop(&mut child).await;
                    emit(json!({"type":"done","status":"interrupted"}));
                    continue;
                }
                Ok(Delivery::Sent { interrupt: true }) => {
                    interrupt = Some(request_interrupt(&mut input).await?)
                }
                Ok(Delivery::Sent { interrupt: false }) => {}
            }
        }
        let mut turn = Uuid::new_v4().simple().to_string();
        let mut background = first.is_some();
        if background {
            emit(json!({"type":"background","turn":turn}));
        }
        let mut steer: Option<String> = None;
        let mut unconfirmed = None;
        let mut progress = progress::Progress::default();
        let mut quiet = progress::Quiet::new();
        let mut shown = show::Calls::default();
        let mut claude = claude::Decoder::default();
        let mut agy = agy::Decoder::default();
        let mut pending = HashMap::<u64, Value>::new();
        let mut started = false;
        let interrupt_failed = || {
            emit(
                json!({"type":"interrupt_failed","message":"Claude Code did not interrupt the turn. It goes on."}),
            );
            time::Instant::now() + START_LIMIT
        };
        let mut deadline = if interrupt.is_some() {
            time::Instant::now() + INTERRUPT_TIMEOUT
        } else {
            timeout
        };
        let mut rows = 0usize;
        let mut waiting = None;
        // Stop waits for a compaction, because the next message would need it again.
        let mut compacting = false;
        let mut deferred = false;
        // The request to take the message back from behind a compaction.
        let mut cancel: Option<String> = None;
        let mut withdrawn = false;
        let status = |now: Option<&str>| json!({"type":"system","subtype":"status","status":now});
        if behind.is_some() && awaiting {
            for update in progress.push(driver, &status(Some("compacting"))) {
                emit(update);
            }
            compacting = true;
            deadline = time::Instant::now() + COMPACT_LIMIT;
        }
        let mut done = 'response: loop {
            // A client that never pauses must not keep Stop waiting.
            rows += 1;
            if rows.is_multiple_of(BURST) {
                match rx.try_recv() {
                    Ok(action) => waiting = Some(action),
                    Err(mpsc::error::TryRecvError::Empty) => {}
                    Err(mpsc::error::TryRecvError::Disconnected) => return Ok(()),
                }
            }
            tokio::select! {
                // Finish rows already on the pipe before accepting a late stop or interrupt.
                biased;
                next=async { if let Some(raw)=first.take(){Ok(Some(raw))}else{lines.try_next().await} }, if waiting.is_none()=>{
                    let raw=match next {
                        Ok(Some(raw))=>raw,
                        Ok(None) if reused && awaiting && !started && interrupt.is_none() => {
                            // The old process closed its pipe without echoing this input.
                            // Retry once on a new process with the exact session ID.
                            resume=action;
                            continue 'chat;
                        }
                        Ok(None)=>break unconfirmed.unwrap_or_else(||json!({"type":"done","status":"failed","message":claude.failure().unwrap_or(GONE)})),
                        Err(_)=>break json!({"type":"done","status":"failed","message":"Invalid or oversized response."}),
                    };
                    if raw.trim().is_empty(){continue;}
                    let Ok(row @ Value::Object(_))=serde_json::from_str(&raw) else {
                        break json!({"type":"done","status":"failed","message":"The harness returned malformed JSON."});
                    };
                    // A late answer about how full the chat was says nothing about this turn.
                    if answers(&row,probe.as_ref()) {
                        probe=None;
                        continue;
                    }
                    started=true;
                    if let Some(event)=quiet.heard() {emit(event);}
                    // Claude can compact a long chat or retry before it takes the new input. That can
                    // outlast the start limit, so each status it sends restarts the wait.
                    if awaiting && interrupt.is_none() && cancel.is_none() && let Some(limit)=patience(driver,&row) {
                        deadline=time::Instant::now()+limit;
                    }
                    if driver=="claude" && row["type"]=="system" && row["subtype"]=="status" && main_thread(&row) {
                        if row["status"]=="compacting" {
                            compacting=true;
                        }else if row["compact_result"].is_string() {
                            compacting=false;
                            if deferred && interrupt.is_none() {
                                interrupt=Some(request_interrupt(&mut input).await?);
                                deadline=time::Instant::now()+INTERRUPT_TIMEOUT;
                            }
                        }
                    }
                    if answers(&row,cancel.as_ref()) {
                        if row["response"]["response"]["cancelled"]==true {
                            // Claude never took the message, and the compaction goes on.
                            withdrawn=true;
                            break json!({"type":"done","status":"interrupted"});
                        }
                        resume=None;
                        group.stop(&mut child).await;
                        break json!({"type":"done","status":"interrupted"});
                    }
                    if behind.as_deref().is_some_and(|id|row["type"]=="result" && took(&row,id)) {
                        // Claude reports no status for a compaction that has nothing to do.
                        for update in progress.push(driver,&status(None)) {emit(update);}
                        compacting=false;
                        behind=None;
                        emit(compaction("done"));
                        // What it says about itself is no answer to the message.
                        claude=claude::Decoder::default();
                        continue;
                    }
                    if wanted.as_deref().is_some_and(|id|took(&row,id)) {
                        wanted=None;
                        if awaiting {
                            awaiting=false;
                            unconfirmed=None;
                            emit(json!({"type":"sent","turn":turn,"steer":steer.take()}));
                        }else if let Some(id)=steer.take(){
                            emit(steered(&id,&turn,true));
                        }
                    }
                    // /clear starts a new conversation in the same process.
                    if driver=="claude" && row["type"]=="conversation_reset" && main_thread(&row) {
                        session=None;
                        continue;
                    }
                    // A task can finish between writing stdin and Claude consuming it.
                    // Keep its output in its own turn until the real replay arrives.
                    if driver=="claude" && awaiting && !background && background_row(&row,false) {
                        background=true;
                        emit(json!({"type":"background","turn":turn}));
                    }
                    if interrupt.as_ref().is_some_and(|id|row["response"]["request_id"]==*id)
                        && row["response"]["subtype"]=="error" {
                        interrupt=None;
                        deadline=interrupt_failed();
                        continue;
                    }
                    if driver=="claude" && row["type"]=="control_cancel_request" {
                        withdraw(&row,&mut pending,emit);
                        continue;
                    }
                    if driver=="claude" && row["type"]=="control_request" {
                        // Two open prompts with the same request ID cannot be answered safely.
                        let unique=!withdraw(&row,&mut pending,emit) && pending.len()<OPEN_PROMPTS
                            && row["request_id"].as_str().is_some_and(permissions::identifier);
                        let safe=unique && row["request"]["subtype"]=="can_use_tool";
                        let token=crate::request_number();
                        if safe && heldout_request(&row["request"]) {
                            send_control(&mut input,control(&row,true)).await?;
                        }else if unique && let Some(view)=questions::view(&row["request"],token) {
                            let interactive=view["type"]=="questions";
                            emit(view);
                            if interactive {
                                pending.insert(token,row);
                            }else{
                                let note="Heldout showed the questions and options as text. Wait for the user's reply in chat.";
                                send_control(&mut input,questions::decline(&row,note)).await?;
                            }
                        }else if let Some(mut view)=approval(&row["request"],run).filter(|_|safe) {
                            view["type"]="approval".into();
                            view["request"]=token.into();
                            emit(view);
                            pending.insert(token,row);
                        }else{
                            send_control(&mut input,control(&row,false)).await?;
                            emit(json!({"type":"notice","approval":true,"message":"Heldout declined a Claude permission request because it cannot show its full scope."}));
                        }
                        continue;
                    }
                    if !awaiting && !background && interrupt.is_none() {
                        shown.observe(driver,session.as_deref(),&row,emit);
                    }
                    if (driver=="claude" && row["type"]=="assistant" && row["message"]["content"].as_array().is_some_and(|a|a.iter().any(|b|b["name"]==crate::handoff::TOOL)))
                        || (driver=="agy" && agy::main(session.as_deref(),&row) && agy::called(&row,"handoff").is_some()) {
                        emit(json!({"type":"handoff_request","source":row}));
                    }
                    let early=awaiting && !background && driver=="claude";
                    // The result repeats this text once it names the message.
                    if early && synthetic(&row) && row["error"].is_null() && row["isApiErrorMessage"]!=true {
                        continue;
                    }
                    for update in progress.push(driver,&row){
                        if !early || update["type"]!="usage" {emit(update);}
                    }
                    let events=if driver=="claude"{claude.push(&row)}else{agy.push(&row)};
                    for mut event in events {
                        match event["type"].as_str(){
                            Some("session")=>{
                                let id=event["id"].as_str().and_then(|s|Uuid::parse_str(s).ok()).ok_or("Invalid saved session ID.")?.to_string();
                                if session.as_ref().is_some_and(|old|*old!=id){return Err("The harness changed conversations unexpectedly.".into());}
                                if driver=="claude" && row["type"]=="system" && row["subtype"]=="init"
                                    && row["mcp_servers"].is_array() {
                                    event["servers"]=crate::connections::claude_session(&row);
                                }
                                if driver=="agy" && awaiting {
                                    awaiting=false;
                                    emit(json!({"type":"sent","turn":turn}));
                                }
                                session=Some(id);
                            }
                            Some("done") if early=>{
                                // An error can precede any consumption. Keep it for EOF.
                                if event["status"]=="failed" {unconfirmed=Some(event);}
                                claude=claude::Decoder::default();
                                continue;
                            }
                            Some("done") if steer.is_some() || background && awaiting=>{
                                // The final answer had started. The outstanding echo belongs to
                                // a new turn on this pipe, with its own output IDs and usage.
                                if interrupt.take().is_some() && event["status"]!="completed" {
                                    event=json!({"type":"done","status":"interrupted"});
                                }
                                event["continuing"]=true.into();
                                stderr.settle(&mut event);
                                emit(event);
                                pending.clear();
                                turn=Uuid::new_v4().simple().to_string();
                                awaiting=true;
                                background=false;
                                deadline=time::Instant::now()+START_LIMIT;
                                claude=claude::Decoder::default();
                                progress=progress::Progress::default();
                                continue;
                            }
                            Some("done")=>break 'response event,
                            Some("delta"|"item"|"progress")=>{
                                let field=if event["type"]=="item"{&mut event["item"]}else{&mut event};
                                let id=field["id"].as_str().ok_or("Missing output ID.")?;
                                field["id"]=format!("{turn}/{id}").into();
                            }
                            _=>{}
                        }
                        emit(event);
                    }
                },
                _=time::sleep_until(quiet.due()),if !quiet.told=>emit(quiet.tell()),
                _=time::sleep_until(deadline),if !started || awaiting && !background || interrupt.is_some()=>{
                    if cancel.take().is_some(){
                        resume=None;
                        group.stop(&mut child).await;
                        break json!({"type":"done","status":"interrupted"});
                    }
                    if interrupt.is_none(){
                        if let Some(event)=unconfirmed {break event;}
                        return Err(START_TIMEOUT.into());
                    }
                    interrupt=None;
                    deadline=interrupt_failed();
                },
                action=async { if waiting.is_some(){waiting.take()}else{rx.recv().await} }=>match action {
                    None=>return Ok(()),
                    Some(Action::Steer{text,images,turn:expected,id})=>{
                        let live=driver=="claude" && !awaiting && steer.is_none() && interrupt.is_none()
                            && expected==turn && pending.is_empty() && permissions::identifier(&id)
                            && input_fits(&text,&images) && (!text.trim().is_empty() || !images.is_empty());
                        if live && let Ok(content)=images::claude(&text,&images) {
                            let message=user_message(driver,content);
                            wanted=message["uuid"].as_str().map(str::to_owned);
                            steer=Some(id);
                            match deliver(&mut input,message,&mut rx,time::Instant::now()+START_LIMIT,emit).await {
                                Ok(Delivery::Sent{interrupt})=>waiting=interrupt.then_some(Action::Interrupt),
                                Ok(Delivery::Stopped)=>{
                                    group.stop(&mut child).await;
                                    break json!({"type":"done","status":"interrupted"});
                                }
                                Ok(Delivery::Closed)=>return Ok(()),
                                Err(_)=>return Err("Claude could not receive the follow-up.".into()),
                            }
                        }else{
                            emit(steered(&id,&expected,false));
                        }
                    }
                    // Claude has not taken the message yet. Take it back and keep the compaction.
                    Some(Action::Stop|Action::Interrupt) if awaiting && behind.is_some() && cancel.is_none() && interrupt.is_none()=>{
                        let ask=json!({"subtype":"cancel_async_message","message_uuid":wanted});
                        cancel=Some(request(&mut input,ask).await?);
                        deadline=time::Instant::now()+Duration::from_secs(2);
                    }
                    Some(Action::Stop|Action::Interrupt) if driver=="claude" && compacting && !awaiting && !deferred && interrupt.is_none()=>{
                        deferred=true;
                        emit(json!({"type":"stopping","after":"compaction"}));
                    }
                    Some(Action::Interrupt) if driver=="claude"=>{
                        if interrupt.is_some(){continue;}
                        // The control response alone does not end a turn. Drain through
                        // the result following the last echo before reusing this pipe.
                        interrupt=Some(request_interrupt(&mut input).await?);
                        deadline=time::Instant::now()+INTERRUPT_TIMEOUT;
                    }
                    Some(Action::Stop|Action::Interrupt)=>{
                        resume=None;
                        group.stop(&mut child).await;
                        break json!({"type":"done","status":"interrupted"});
                    }
                    Some(Action::Decide{request,allow,choice,..})=>{
                        if pending.get(&request).is_some_and(|row|row["request"]["tool_name"]!=questions::TOOL)
                            && let Some(row)=pending.remove(&request){
                            // These prompts only offer a single use.
                            let allow=allow && choice.is_none_or(|c|c=="once");
                            send_control(&mut input,control(&row,allow)).await?;
                        }
                    }
                    Some(Action::Respond{request,answers})=>{
                        if pending.get(&request).is_some_and(|row|row["request"]["tool_name"]==questions::TOOL)
                            && let Some(row)=pending.remove(&request){
                            send_control(&mut input,questions::respond(row,answers)).await?;
                        }
                    }
                    // A Send can cross the background turn's opening event on its way from the UI.
                    Some(send @ Action::Send{..}) if background && !awaiting && steer.is_none() && resume.is_none()=>{
                        resume=Some(send);
                    }
                    Some(send @ Action::Send{..})=>refuse(&send,emit)
                },
            }
        };
        if interrupt.is_some() && done["status"] != "completed" {
            done = json!({"type":"done","status":"interrupted"});
        }
        if resume.is_some() {
            done["continuing"] = true.into();
        }
        // A failed result can be followed immediately by a process error. Give it
        // a chance to exit so the failure still reports the exit code and stderr.
        let exited = done["status"] == "failed"
            && claude.finished()
            && time::timeout(Duration::from_millis(250), child.wait())
                .await
                .is_ok();
        // A running client does not notice a later login, so the next message needs a new process.
        let refused = done["message"].as_str().is_some_and(|message| {
            super::signed_out(driver, message, "") || super::asks_login(driver, message).is_some()
        });
        if withdrawn || claude.finished() && session.is_some() && !exited && !refused {
            stderr.settle(&mut done);
            // Ask how full the chat is while nothing waits for it.
            let ask = driver == "claude" && done["status"] == "completed" && resume.is_none();
            let probe = if ask {
                let usage = request(&mut input, json!({"subtype":"get_context_usage"}));
                time::timeout(Duration::from_secs(2), usage)
                    .await
                    .ok()
                    .and_then(Result::ok)
            } else {
                None
            };
            idle = Some(ClaudeLead {
                model,
                effort,
                child,
                group,
                stderr,
                input,
                lines,
                probe,
                compact: behind.take_if(|_| withdrawn),
            });
            emit(done);
            continue;
        }
        drop(input);
        group.finish(&mut child).await;
        if done["status"] == "failed" {
            let reason = done["message"]
                .as_str()
                .unwrap_or("Turn failed.")
                .to_owned();
            done["message"] = stderr.explain(&mut child, reason).await.into();
        }
        let completed = done["status"] == "completed";
        emit(done);
        if completed && session.is_none() {
            return Err(
                "The client returned no session ID, so nothing can continue this turn.".into(),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lead::tests::gone;
    use std::{os::unix::process::ExitStatusExt, sync::Mutex, task::Poll};
    use tokio::io::{AsyncReadExt, duplex};
    use tokio_util::codec::LinesCodec;

    #[tokio::test]
    async fn stalled_initial_write_stops_or_closes() {
        let emit = |_: Value| {};
        for (action, expected) in [
            (Some(Action::Stop), Delivery::Stopped),
            (None, Delivery::Closed),
        ] {
            let (mut input, _reader) = duplex(1);
            let (tx, mut rx) = mpsc::channel(1);
            let msg = user_message("claude", "x".repeat(LIMIT).into());
            let deadline = time::Instant::now() + START_LIMIT;
            let send = deliver(&mut input, msg, &mut rx, deadline, &emit);
            tokio::pin!(send);
            assert!(futures_util::poll!(&mut send).is_pending());
            if let Some(action) = action {
                tx.try_send(action).unwrap();
            } else {
                drop(tx);
            }
            assert_eq!(futures_util::poll!(&mut send), Poll::Ready(Ok(expected)));
        }
    }

    #[test]
    fn compaction_and_retries_extend_the_start_limit_while_they_report() {
        let status = |status: Value| json!({"type":"system","subtype":"status","status":status});
        let compacting = status("compacting".into());
        assert_eq!(patience("claude", &compacting), Some(COMPACT_LIMIT));
        assert_eq!(patience("agy", &compacting), None);
        assert_eq!(patience("claude", &status("requesting".into())), None);
        assert_eq!(patience("claude", &status(Value::Null)), None);
        for result in ["success", "failed"] {
            let mut done = status(Value::Null);
            done["compact_result"] = result.into();
            assert_eq!(patience("claude", &done), Some(START_LIMIT));
        }
        let retry = json!({"type":"system","subtype":"api_retry","retry_delay_ms":35_000});
        let limit = START_LIMIT + Duration::from_secs(35);
        assert_eq!(patience("claude", &retry), Some(limit));
    }

    #[test]
    fn only_rows_that_name_the_message_prove_that_claude_has_it() {
        let text = json!([{"type":"text","text":"x"}]);
        for content in [json!("x"), text.clone(), json!([{"type":"image"}])] {
            let replay =
                json!({"type":"user","isReplay":true,"uuid":"m","message":{"content":content}});
            assert!(took(&replay, "m"));
            for (key, value) in [
                ("isReplay", json!(false)),
                ("uuid", json!("other")),
                ("agent_id", json!("child")),
                ("parent_tool_use_id", json!("child")),
                ("message", json!({"content":[{"type":"tool_result"}]})),
            ] {
                let mut row = replay.clone();
                row[key] = value;
                assert!(!took(&row, "m"), "{key}");
            }
        }
        for kind in ["system", "result"] {
            let row = json!({"type":kind,"user_message_uuids":["other","m"]});
            assert!(took(&row, "m"));
            assert!(!took(&row, "n"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_initial_write_uses_startup_deadline() {
        let (mut input, _reader) = duplex(1);
        let (_tx, mut rx) = mpsc::channel(1);
        let deadline = time::Instant::now() + Duration::from_secs(1);
        let msg = user_message("agy", "hello".into());
        let emit = |_: Value| {};
        let send = deliver(&mut input, msg, &mut rx, deadline, &emit);
        let result = send.await;
        assert_eq!(result, Err(START_TIMEOUT.into()));
    }

    #[tokio::test]
    async fn initial_write_finishes_one_record_after_unrelated_actions() {
        let (mut input, mut reader) = duplex(8);
        let (tx, mut rx) = mpsc::channel(2);
        let msg = user_message("agy", "Heldout 🧭\nnext".into());
        let expected = format!("{msg}\n");
        let deadline = time::Instant::now() + Duration::from_secs(1);
        let seen = Mutex::new(Vec::new());
        let emit = |row: Value| seen.lock().unwrap().push(row);
        let send = async move { deliver(&mut input, msg, &mut rx, deadline, &emit).await };
        tokio::pin!(send);
        assert!(futures_util::poll!(&mut send).is_pending());
        for action in [
            Action::Respond {
                request: 1,
                answers: HashMap::new(),
            },
            Action::Steer {
                text: "PRIVATE".into(),
                images: Vec::new(),
                turn: "past".into(),
                id: "s".into(),
            },
        ] {
            tx.try_send(action).unwrap();
        }
        let mut wire = String::new();
        let (result, read) = tokio::join!(send, reader.read_to_string(&mut wire));
        assert_eq!(result, Ok(Delivery::Sent { interrupt: false }));
        read.unwrap();
        assert_eq!(wire, expected);
        assert_eq!(*seen.lock().unwrap(), [steered("s", "past", false)]);
    }

    async fn harness(script: &str) -> (Child, Group, libc::pid_t) {
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let group = Group::of(&child);
        let output = child.stdout.take().unwrap();
        let mut lines = FramedRead::new(output, LinesCodec::new());
        let tool = lines.try_next().await.unwrap().unwrap();
        (child, group, tool.parse().unwrap())
    }

    #[tokio::test]
    async fn stopping_or_dropping_a_group_ends_tools_that_outlive_the_harness() {
        for stop in [true, false] {
            // The tool ignores SIGTERM, so only the final kill of the group ends it.
            let (mut child, mut group, tool) =
                harness("/bin/sh -c 'trap \"\" TERM; echo $$; exec /bin/sleep 60' & wait").await;
            if stop {
                let leader = child.id().unwrap() as libc::pid_t;
                // The harness ends at once. Only its tool uses up the time to clean up.
                let grace = async {
                    gone(leader).await;
                    time::pause();
                    time::advance(Duration::from_millis(1500)).await;
                    time::resume();
                };
                tokio::join!(group.stop(&mut child), grace);
                let status = child.wait().await.unwrap();
                assert_eq!(status.signal(), Some(libc::SIGTERM));
            }
            drop(group);
            gone(tool).await;
        }
    }

    #[tokio::test]
    async fn a_finished_turn_keeps_what_the_harness_left_running() {
        let (mut child, mut group, tool) = harness("/bin/sleep 60 >/dev/null & echo $!").await;
        group.finish(&mut child).await;
        drop(group);
        // SAFETY: the sleep belongs to this test.
        assert_eq!(unsafe { libc::kill(tool, libc::SIGKILL) }, 0);
        gone(tool).await;
    }

    const RUN: &str = "r6c1e0a94b7d24f5f8a3b9d1c2e7f6054";

    fn ask(tool: &str, input: Value) -> Option<Value> {
        approval(&json!({"tool_name":tool,"input":input}), RUN)
    }

    #[test]
    fn claude_prompts_show_the_whole_scope_without_raw_arguments() {
        for (tool, input, kind, command, reason) in [
            (
                "Edit",
                json!({"file_path":"/work/a.rs","old_string":"PRIVATE","new_string":"PRIVATE\n","replace_all":true}),
                "edit",
                "update /work/a.rs",
                "",
            ),
            (
                "Edit",
                json!({"file_path":"/work/token-service/0123456789abcdef0123456789abcdef/a.rs"}),
                "edit",
                "update /work/token-service/0123456789abcdef0123456789abcdef/a.rs",
                "",
            ),
            (
                "Write",
                json!({"file_path":"/work/b.rs","content":"PRIVATE"}),
                "edit",
                "write /work/b.rs",
                "",
            ),
            (
                "NotebookEdit",
                json!({"notebook_path":"/work/c.ipynb","new_source":"PRIVATE","edit_mode":"insert"}),
                "edit",
                "update /work/c.ipynb",
                "",
            ),
            (
                "Bash",
                json!({"command":"cargo test","description":"PRIVATE","timeout":1000,"run_in_background":false}),
                "command",
                "cargo test",
                "",
            ),
            (
                "Bash",
                json!({"command":"make\nmake install","run_in_background":true,"dangerouslyDisableSandbox":true}),
                "command",
                "make\nmake install",
                "Keeps running in the background. Runs outside the sandbox.",
            ),
            (
                "Bash",
                json!({"command":format!("cd /runs/{RUN}/w1 && curl http://localhost:3000")}),
                "command",
                "cd /runs/r6c1e0a94b7d24f5f8a3b9d1c2e7f6054/w1 && curl http://localhost:3000",
                "",
            ),
            (
                "WebFetch",
                json!({"url":"https://EXAMPLE.org/docs","prompt":"PRIVATE"}),
                "mcp",
                "WebFetch",
                "example.org/docs",
            ),
            (
                "mcp__heldout__worker_stop",
                json!({"worker":"w1"}),
                "mcp",
                "mcp__heldout__worker_stop",
                r#"{"worker":"w1"}"#,
            ),
        ] {
            let view = ask(tool, input).unwrap();
            assert_eq!(view["kind"], kind, "{tool}");
            assert_eq!(view["command"], command, "{tool}");
            assert_eq!(view["reason"], reason, "{tool}");
            // Each prompt gets its own single answer.
            assert!(view["session"].is_null() && view["batch"].is_null());
            assert!(!view.to_string().contains("PRIVATE"), "{view}");
        }
    }

    #[test]
    fn heldout_tool_approval_is_scoped_to_its_server_and_valid_proposals() {
        let request = |tool| json!({"tool_name":tool,"input":{"message":"answer","re":7}});
        assert!(heldout_request(&request("mcp__heldout__worker_send")));
        for tool in [
            "mcp__heldout__",
            "mcp__heldout_extra__worker_send",
            "mcp__mail__send",
            crate::handoff::TOOL,
            crate::view::TOOL,
        ] {
            assert!(!heldout_request(&request(tool)));
        }
    }

    #[test]
    fn claude_prompts_that_cannot_be_shown_in_full_are_declined() {
        for (tool, input) in [
            ("Edit", json!({"file_path":"/work/../a"})),
            ("Edit", json!({"file_path":"/work/a","path":"/work/b"})),
            ("Write", json!({"content":"PRIVATE"})),
            ("Write", json!({"file_path":"/work/api-key"})),
            ("Write", json!({"file_path":"/wo\u{2060}rk/a"})),
            ("Bash", json!({"command":"ls","shell":"other"})),
            (
                "Bash",
                json!({"command":"ls","dangerouslyDisableSandbox":"yes"}),
            ),
            ("Bash", json!({"command":["ls"]})),
            ("Bash", json!({"command":"echo \u{202e}x"})),
            ("Bash", json!({"command":"echo x\ncat pass\tword"})),
            ("Bash", json!({"command":"echo x\recho y"})),
            ("Bash", json!({"command":"ls ".repeat(2000)})),
            ("WebFetch", json!({"url":"http://example.org/"})),
            ("WebFetch", json!({"url":"https://example.org/?q=PRIVATE"})),
            ("WebFetch", json!({"url":"https://user@example.org/"})),
            ("AskUserQuestion", json!({"questions":[]})),
            ("mcp__mail__send", json!({"api_key":"PRIVATE"})),
            ("mcp__browser__type", json!({"text":"PRIVATE"})),
            ("mcp__mail__send", json!({"body":"PRIVATE"})),
            ("mcp__mail__send", json!({"body":"hi ".repeat(2000)})),
            ("Read", json!(["/work/a"])),
            ("", json!({})),
        ] {
            assert!(ask(tool, input.clone()).is_none(), "{tool} {input}");
        }
        assert!(approval(&Value::Null, RUN).is_none());
    }

    #[test]
    fn inputs_are_single_records_even_for_multiline_unicode() {
        for driver in ["claude", "agy"] {
            let msg = user_message(driver, "Heldout 🧭\nnext".into());
            assert_eq!(msg["message"]["content"], "Heldout 🧭\nnext");
            assert_eq!(msg.to_string().lines().count(), 1);
            assert_eq!(msg[if driver == "agy" { "event" } else { "type" }], "user");
        }
    }
    #[test]
    fn approval_reuses_only_the_server_input() {
        let req = json!({"request_id":"original","request":{"input":{"path":"file"}}});
        assert_eq!(
            control(&req, true)["response"]["response"]["updatedInput"],
            req["request"]["input"]
        );
        assert_eq!(
            control(&req, false)["response"]["response"]["behavior"],
            "deny"
        );
    }
}
