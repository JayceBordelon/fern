//! One JSON stream per turn. Resume by the exact returned session, never "last".
use super::*;
use fern::harness::{StreamTurn, desktop_stream};

const START_TIMEOUT: &str = "Timed out waiting for the harness to start.";

fn user_message(driver: &str, text: &str) -> Value {
    if driver == "agy" {
        json!({"event":"user","message":{"content":text}})
    } else {
        json!({"type":"user","message":{"role":"user","content":text},"parent_tool_use_id":null})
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
                _ => {}
            },
            result = &mut send => {
                result.map_err(|_| "Could not deliver the message.")?;
                return Ok(Delivery::Sent);
            }
        }
    }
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
        let Action::Send {
            text,
            model,
            effort,
        } = action
        else {
            continue;
        };
        if text.trim().is_empty()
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
            .spawn()
            .map_err(|_| "Could not start the selected harness.")?;
        let mut input = child.stdin.take().ok_or("No input channel.")?;
        let output = child.stdout.take().ok_or("No response channel.")?;
        let timeout = time::Instant::now() + Duration::from_secs(90);
        match send_initial(&mut input, user_message(driver, &text), &mut rx, timeout).await? {
            Delivery::Closed => return Ok(()),
            Delivery::Stopped => {
                let _ = child.kill().await;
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
                        let _=child.kill().await;
                        break json!({"type":"done","status":"interrupted"});
                    }
                    Some(Action::Decide{request,allow,..})=>{
                        if let Some(row)=pending.remove(&request){
                            send_control(&mut input,&row,allow).await?;
                        }
                    }
                    _=>{}
                },
                next=lines.try_next()=>{
                    let raw=next.map_err(|_|"Invalid or oversized response.")?.ok_or("The harness closed without returning a result. Check sign-in and model access in Settings → Advanced.")?;
                    if raw.trim().is_empty(){continue;}
                    let row:Value=serde_json::from_str(&raw).map_err(|_|"The harness returned malformed JSON.")?;
                    if !row.is_object(){return Err("Unexpected response from the harness.".into());}
                    started=true;
                    if driver=="claude" && row["type"]=="control_cancel_request" {
                        pending.retain(|id,msg:&mut Value|{
                            if msg["request_id"]==row["request_id"] {emit(json!({"type":"resolved","request":id}));false}else{true}
                        });
                        continue;
                    }
                    if driver=="claude" && row["type"]=="control_request" {
                        let p=&row["request"];
                        let args=serde_json::to_string_pretty(&p["input"]).unwrap_or_default();
                        if p["subtype"]=="can_use_tool" && p["tool_name"].is_string() && p["input"].is_object() && args.len()<=16384 && row["request_id"].is_string() {
                            token+=1;
                            emit(json!({"type":"approval","kind":"mcp","request":token,"command":p["tool_name"],"reason":args}));
                            pending.insert(token,row);
                        }else{
                            send_control(&mut input,&row,false).await?;
                            emit(json!({"type":"notice","approval":true,"message":"Unsupported Claude prompt declined. Open Settings → Advanced for the full client."}));
                        }
                        continue;
                    }
                    for update in progress.push(driver,&row){emit(update);}
                    let events=if driver=="claude"{claude.push(&row)}else{agy.push(&row)};
                    for mut event in events {
                        match event["type"].as_str(){
                            Some("session")=>{
                                let id=event["id"].as_str().and_then(|s|Uuid::parse_str(s).ok()).ok_or("Invalid saved session ID.")?.to_string();
                                if session.as_ref().is_some_and(|old|*old!=id){return Err("The harness changed conversations unexpectedly.".into());}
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
        if time::timeout(Duration::from_secs(2), child.wait())
            .await
            .is_err()
        {
            let _ = child.kill().await;
        }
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
    use std::task::Poll;
    use tokio::io::{AsyncReadExt, duplex};

    #[tokio::test]
    async fn stalled_initial_write_stops_or_closes() {
        for (action, expected) in [
            (Some(Action::Stop), Delivery::Stopped),
            (None, Delivery::Closed),
        ] {
            let (mut input, _reader) = duplex(1);
            let (tx, mut rx) = mpsc::channel(1);
            let msg = user_message("claude", &"x".repeat(LIMIT));
            let deadline = time::Instant::now() + Duration::from_secs(90);
            let send = send_initial(&mut input, msg, &mut rx, deadline);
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
        let send = send_initial(&mut input, user_message("agy", "hello"), &mut rx, deadline);
        let result = time::timeout(Duration::from_secs(1), send).await.unwrap();
        assert_eq!(result, Err(START_TIMEOUT.into()));
    }

    #[tokio::test]
    async fn initial_write_finishes_one_record_after_an_unrelated_action() {
        let (mut input, mut reader) = duplex(8);
        let (tx, mut rx) = mpsc::channel(1);
        let msg = user_message("agy", "Fern 🌱\nnext");
        let expected = format!("{msg}\n");
        let deadline = time::Instant::now() + Duration::from_secs(1);
        let send = async move { send_initial(&mut input, msg, &mut rx, deadline).await };
        tokio::pin!(send);
        assert!(futures_util::poll!(&mut send).is_pending());
        tx.try_send(Action::Respond {
            request: 1,
            answers: HashMap::new(),
        })
        .unwrap();
        let mut wire = String::new();
        let (result, read) = tokio::join!(send, reader.read_to_string(&mut wire));
        assert_eq!(result, Ok(Delivery::Sent));
        read.unwrap();
        assert_eq!(wire, expected);
    }

    #[test]
    fn inputs_are_single_records_even_for_multiline_unicode() {
        for driver in ["claude", "agy"] {
            let msg = user_message(driver, "Fern 🌱\nnext");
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
