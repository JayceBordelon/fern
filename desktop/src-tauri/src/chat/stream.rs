//! One JSON stream per turn. Resume by the exact returned session, never "last".
use super::*;
use fern::harness::{StreamTurn, desktop_stream};
use tokio::process::Child;

const START_TIMEOUT: &str = "Timed out waiting for the harness to start.";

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
        json!({"type":"user","message":{"role":"user","content":content},"parent_tool_use_id":null})
    }
}

// Only a live Codex turn can take a steer. Answer every other one instead of dropping it.
fn refuse(action: Action, emit: &impl Fn(Value)) {
    if let Action::Steer { id, turn, .. } = action {
        emit(steered(&id, &turn, false));
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Delivery {
    Sent,
    Stopped,
    Closed,
}

pub(super) async fn send_initial(
    input: &mut (impl AsyncWrite + Unpin),
    message: Value,
    rx: &mut mpsc::Receiver<Action>,
    deadline: time::Instant,
    emit: &impl Fn(Value),
) -> Result<Delivery> {
    // Keep partial writes across unrelated actions. Cancellation discards the pipe.
    let send = write(input, message);
    tokio::pin!(send);
    loop {
        tokio::select! {
            biased;
            _ = time::sleep_until(deadline) => return Err(START_TIMEOUT.into()),
            action = rx.recv() => match action {
                None => return Ok(Delivery::Closed),
                Some(Action::Stop) => return Ok(Delivery::Stopped),
                Some(action) => refuse(action, emit),
            },
            result = &mut send => {
                result.map_err(|_| "Could not deliver the message.")?;
                return Ok(Delivery::Sent);
            }
        }
    }
}

// Describe one Claude tool call as the matching Codex prompt. The same display filter
// then shows the whole scope or declines it. Raw arguments never reach the webview.
fn approval(request: &Value) -> Option<Value> {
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
            let mut command = input["command"].as_str()?.to_owned();
            let mut notes = Vec::new();
            if command.contains(char::is_control) {
                command = json!(command).to_string();
                notes.push("Line breaks and tabs are escaped.");
            }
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
        // An approval cannot carry the user's answers.
        "AskUserQuestion" => return None,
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
    let mut view = permissions::prompt(&json!({"method":method,"params":params}), None)?;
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

async fn send_control(
    input: &mut (impl AsyncWrite + Unpin),
    request: &Value,
    allow: bool,
) -> Result<()> {
    time::timeout(
        Duration::from_secs(2),
        write(input, control(request, allow)),
    )
    .await
    .map_err(|_| "The approval channel timed out.")?
    .map_err(|_| "The approval channel closed.".into())
}

pub(super) async fn drive(
    tools: &Tools,
    opts: &Open,
    run: &str,
    mut rx: mpsc::Receiver<Action>,
    emit: &(impl Fn(Value) + Sync),
) -> Result<()> {
    let driver = opts.driver.as_str();
    let exe = match driver {
        "claude" => tools
            .claude
            .as_deref()
            .ok_or("Install Claude Code to use this harness.")?,
        "agy" => tools
            .agy
            .as_deref()
            .ok_or("Install Antigravity CLI to use this harness.")?,
        _ => return Err("Unknown harness.".into()),
    };
    let mut session = opts.thread.map(|id| id.to_string());
    let mut token = 0u64;
    emit(json!({"type":"ready","thread":session,"run":run,"items":[]}));
    while let Some(action) = rx.recv().await {
        let (text, images, model, effort) = match action {
            Action::Send {
                text,
                images,
                model,
                effort,
            } => (text, images, model, effort),
            other => {
                refuse(other, emit);
                continue;
            }
        };
        if text.trim().is_empty() && images.is_empty()
            || text.len() > LIMIT
            || !models().iter().any(|m| {
                m["harness"] == driver
                    && m["id"] == model
                    && m["efforts"]
                        .as_array()
                        .is_some_and(|xs| xs.iter().any(|x| *x == effort))
            })
        {
            emit(
                json!({"type":"error","message":"Check the selected model, effort and message size."}),
            );
            continue;
        }
        let content = if driver == "claude" {
            images::claude(&text, &images)
        } else {
            images::agy(&text, &images)
        };
        let content = match content {
            Ok(content) => content,
            Err(reason) => {
                emit(json!({"type":"error","message":reason}));
                continue;
            }
        };
        let mut prepared = desktop_stream(StreamTurn {
            exe,
            fern: &tools.fern,
            cwd: &opts.workspace,
            harness: driver,
            run,
            model: &model,
            effort: &effort,
            resume: session.as_deref(),
            orchestrate: !env::args_os().any(|s| s == "--no-orchestrator"),
        })
        .map_err(|_| "Could not configure the chat harness.")?;
        let mut child = prepared
            .cmd
            .env("PATH", &tools.path)
            .process_group(0)
            .spawn()
            .map_err(|_| "Could not start the selected harness.")?;
        let mut group = Group::of(&child);
        let mut input = child.stdin.take().ok_or("No input channel.")?;
        let output = child.stdout.take().ok_or("No response channel.")?;
        let timeout = time::Instant::now() + Duration::from_secs(90);
        let message = user_message(driver, content);
        match send_initial(&mut input, message, &mut rx, timeout, emit).await? {
            Delivery::Closed => return Ok(()),
            Delivery::Stopped => {
                group.stop(&mut child).await;
                emit(json!({"type":"done","status":"interrupted"}));
                continue;
            }
            Delivery::Sent => {}
        }
        let turn = Uuid::new_v4().simple().to_string();
        emit(json!({"type":"sent","turn":turn}));
        let mut lines = FramedRead::new(output, LinesCodec::new_with_max_length(32 * 1024 * 1024));
        let mut progress = progress::Progress::default();
        let mut claude = claude::Decoder::default();
        let mut agy = agy::Decoder::default();
        let mut pending = HashMap::new();
        let mut started = false;
        let done = 'response: loop {
            tokio::select! {
                _=time::sleep_until(timeout),if !started=>return Err(START_TIMEOUT.into()),
                action=rx.recv()=>match action {
                    None=>return Ok(()),
                    Some(Action::Stop)=>{
                        group.stop(&mut child).await;
                        break json!({"type":"done","status":"interrupted"});
                    }
                    Some(Action::Decide{request,allow,choice,..})=>{
                        if let Some(row)=pending.remove(&request){
                            // These prompts only offer a single use.
                            let allow=allow && choice.is_none_or(|c|c=="once");
                            send_control(&mut input,&row,allow).await?;
                        }
                    }
                    Some(action)=>refuse(action,emit),
                },
                next=lines.try_next()=>{
                    let raw=next.map_err(|_|"Invalid or oversized response.")?.ok_or("The harness closed without returning a result. Check sign-in and model access in Settings → Advanced.")?;
                    if raw.trim().is_empty(){continue;}
                    let row:Value=serde_json::from_str(&raw).map_err(|_|"The harness returned malformed JSON.")?;
                    if !row.is_object(){return Err("Unexpected response from the harness.".into());}
                    started=true;
                    if driver=="claude" && row["type"]=="control_cancel_request" {
                        withdraw(&row,&mut pending,emit);
                        continue;
                    }
                    if driver=="claude" && row["type"]=="control_request" {
                        // Two open prompts with the same request ID cannot be answered safely.
                        let safe=!withdraw(&row,&mut pending,emit) && row["request"]["subtype"]=="can_use_tool"
                            && row["request_id"].as_str().is_some_and(permissions::identifier);
                        // This Garden request only proposes a call. A separate, single-use
                        // approval in the desktop is required before any other client starts.
                        if safe && row["request"]["tool_name"]==fern::handoff::TOOL && fern::handoff::acknowledge(&row["request"]["input"]).is_ok() {
                            send_control(&mut input,&row,true).await?;
                        }else if let Some(mut view)=approval(&row["request"]).filter(|_|safe) {
                            token+=1;
                            view["type"]="approval".into();
                            view["request"]=token.into();
                            emit(view);
                            pending.insert(token,row);
                        }else{
                            send_control(&mut input,&row,false).await?;
                            emit(json!({"type":"notice","approval":true,"message":"Unsupported Claude prompt declined. Open Settings → Advanced for the full client."}));
                        }
                        continue;
                    }
                    if (driver=="claude" && row["type"]=="assistant" && row["message"]["content"].as_array().is_some_and(|a|a.iter().any(|b|b["name"]==fern::handoff::TOOL)))
                        || (driver=="agy" && row["step_update"]["tool_info"]["name"]==fern::handoff::TOOL) {
                        emit(json!({"type":"handoff_request","source":row}));
                    }
                    for update in progress.push(driver,&row){emit(update);}
                    let events=if driver=="claude"{claude.push(&row)}else{agy.push(&row)};
                    for mut event in events {
                        match event["type"].as_str(){
                            Some("session")=>{
                                let id=event["id"].as_str().and_then(|s|Uuid::parse_str(s).ok()).ok_or("Invalid saved session ID.")?.to_string();
                                if session.as_ref().is_some_and(|old|*old!=id){return Err("The harness changed conversations unexpectedly.".into());}
                                if driver=="claude" && row["type"]=="system" && row["subtype"]=="init"
                                    && row["mcp_servers"].is_array() {
                                    event["servers"]=fern::connections::claude_session(&row);
                                }
                                session=Some(id);
                            }
                            Some("done")=>break 'response event,
                            Some("delta"|"item")=>{
                                let field=if event["type"]=="item"{&mut event["item"]}else{&mut event};
                                let id=field["id"].as_str().ok_or("Missing output ID.")?;
                                field["id"]=format!("{turn}/{id}").into();
                            }
                            _=>{}
                        }
                        emit(event);
                    }
                }
            }
        };
        drop(input);
        group.finish(&mut child).await;
        emit(done);
        if session.is_none() {
            return Err("This turn ended without a saved session. Start a new chat.".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tests::gone;
    use std::{os::unix::process::ExitStatusExt, sync::Mutex, task::Poll};
    use tokio::io::{AsyncReadExt, duplex};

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
            let deadline = time::Instant::now() + Duration::from_secs(90);
            let send = send_initial(&mut input, msg, &mut rx, deadline, &emit);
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

    #[tokio::test]
    async fn stalled_initial_write_uses_startup_deadline() {
        let (mut input, _reader) = duplex(1);
        let (_tx, mut rx) = mpsc::channel(1);
        let deadline = time::Instant::now() + Duration::from_millis(10);
        let msg = user_message("agy", "hello".into());
        let emit = |_: Value| {};
        let send = send_initial(&mut input, msg, &mut rx, deadline, &emit);
        let result = time::timeout(Duration::from_secs(1), send).await.unwrap();
        assert_eq!(result, Err(START_TIMEOUT.into()));
    }

    #[tokio::test]
    async fn initial_write_finishes_one_record_after_unrelated_actions() {
        let (mut input, mut reader) = duplex(8);
        let (tx, mut rx) = mpsc::channel(2);
        let msg = user_message("agy", "Fern 🌱\nnext".into());
        let expected = format!("{msg}\n");
        let deadline = time::Instant::now() + Duration::from_secs(1);
        let seen = Mutex::new(Vec::new());
        let emit = |row: Value| seen.lock().unwrap().push(row);
        let send = async move { send_initial(&mut input, msg, &mut rx, deadline, &emit).await };
        tokio::pin!(send);
        assert!(futures_util::poll!(&mut send).is_pending());
        for action in [
            Action::Respond {
                request: 1,
                answers: HashMap::new(),
            },
            Action::Steer {
                text: "PRIVATE".into(),
                turn: "past".into(),
                id: "s".into(),
            },
        ] {
            tx.try_send(action).unwrap();
        }
        let mut wire = String::new();
        let (result, read) = tokio::join!(send, reader.read_to_string(&mut wire));
        assert_eq!(result, Ok(Delivery::Sent));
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
                group.stop(&mut child).await;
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

    fn ask(tool: &str, input: Value) -> Option<Value> {
        approval(&json!({"tool_name":tool,"input":input}))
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
                r#""make\nmake install""#,
                "Line breaks and tabs are escaped. Keeps running in the background. Runs outside the sandbox.",
            ),
            (
                "WebFetch",
                json!({"url":"https://EXAMPLE.org/docs","prompt":"PRIVATE"}),
                "mcp",
                "WebFetch",
                "example.org/docs",
            ),
            (
                "mcp__garden__worker_stop",
                json!({"worker":"w1"}),
                "mcp",
                "mcp__garden__worker_stop",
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
    fn claude_prompts_that_cannot_be_shown_in_full_are_declined() {
        for (tool, input) in [
            ("Edit", json!({"file_path":"/work/../a"})),
            ("Edit", json!({"file_path":"/work/a","path":"/work/b"})),
            ("Write", json!({"content":"PRIVATE"})),
            ("Bash", json!({"command":"ls","shell":"other"})),
            (
                "Bash",
                json!({"command":"ls","dangerouslyDisableSandbox":"yes"}),
            ),
            ("Bash", json!({"command":["ls"]})),
            ("Bash", json!({"command":"echo \u{202e}x"})),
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
        assert!(approval(&Value::Null).is_none());
    }

    #[test]
    fn inputs_are_single_records_even_for_multiline_unicode() {
        for driver in ["claude", "agy"] {
            let msg = user_message(driver, "Fern 🌱\nnext".into());
            assert_eq!(msg["message"]["content"], "Fern 🌱\nnext");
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
