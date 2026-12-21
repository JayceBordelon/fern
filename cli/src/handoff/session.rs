//! One turn in a new session of the other client. Both conversations use only messages the desktop chat
//! already exchanges, and neither client keeps the session.
use super::{Ask, End, Flow, Gate, Place};
use crate::{connections, harness, wire};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    process::Command,
    time::timeout,
};

const MAX_PAGES: usize = 32;
const DECLINED: &str = "Fern passes on only the approved call, with exactly the given arguments.";

/// A session can start servers of its own. Stop the whole group however the session ends.
struct Group(i32);
impl Drop for Group {
    fn drop(&mut self) {
        if self.0 > 1 {
            // SAFETY: only the private group created for this session is targeted.
            unsafe { libc::kill(-self.0, libc::SIGKILL) };
        }
    }
}

/// Dropping this future ends the client and everything it started.
pub(super) async fn open(
    client: &str,
    place: &Place<'_>,
    gate: &mut Gate<'_>,
    working: &impl Fn(),
) -> Flow<Option<String>> {
    let mut child = command(client, gate.ask, place)
        .spawn()
        .map_err(|_| End::Failed)?;
    let group = Group(child.id().ok_or(End::Failed)? as i32);
    let wire = Wire::new(
        child.stdin.take().ok_or(End::Failed)?,
        child.stdout.take().ok_or(End::Failed)?,
    );
    let end = if client == "codex" {
        codex(wire, place, gate, working).await
    } else {
        claude(wire, gate, working).await
    };
    // Both pipes are closed. A client that finished its turn gets a moment to close its servers.
    if end.is_ok() {
        let _ = timeout(Duration::from_secs(2), child.wait()).await;
    }
    drop(group);
    let _ = child.wait().await;
    end
}

/// The user's own client, settings and sign-in, minus what this call does not need. The request goes
/// through the pipe. Only the tool's name can appear here.
pub(super) fn command(client: &str, ask: &Ask, place: &Place<'_>) -> Command {
    let mut command = Command::new(place.exe);
    harness::clean_env(&mut command);
    for name in ["FERN_RUN", "FERN_AGENT", "FERN_GARDEN"] {
        command.env_remove(name);
    }
    if client == "codex" {
        command.args(["app-server", "-c", "otel.log_user_prompt=false"]);
    } else {
        // An ask rule wins over the user's allow rules, so Claude Code checks with Fern every time.
        let settings = json!({"permissions":{"ask":[full_name(&ask.server, &ask.operation)]}});
        command.args([
            "--print",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--no-session-persistence",
            "--permission-prompt-tool",
            "stdio",
            "--permission-mode",
            "manual",
            "--tools",
            "",
            "--model",
            place.model,
            "--effort",
            place.effort,
            "--settings",
            &settings.to_string(),
        ]);
        for name in [
            "OTEL_LOG_USER_PROMPTS",
            "OTEL_LOG_ASSISTANT_RESPONSES",
            "OTEL_LOG_TOOL_DETAILS",
            "OTEL_LOG_TOOL_CONTENT",
            "OTEL_LOG_RAW_API_BODIES",
        ] {
            command.env(name, "0");
        }
    }
    command
        .current_dir(place.cwd)
        .env("PATH", place.path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true);
    command
}

/// Claude Code's full name for a tool. A test holds this to `connections::claude_session`.
pub(super) fn full_name(server: &str, tool: &str) -> String {
    let safe = |c: char| {
        if c.is_ascii_alphanumeric() || c == '-' {
            c
        } else {
            '_'
        }
    };
    let mut name: String = server.chars().map(safe).collect();
    if server.starts_with("claude.ai ") {
        let words: Vec<_> = name.split('_').filter(|word| !word.is_empty()).collect();
        name = words.join("_");
    }
    format!("mcp__{name}__{tool}")
}

/// Which server a full tool name belongs to. Built-in tools belong to none.
fn owner(servers: &Value, name: &str) -> (String, String) {
    let view = connections::claude_session(&json!({"mcp_servers":servers,"tools":[name]}));
    let mut rows = view["servers"].as_array().into_iter().flatten();
    rows.find_map(|row| {
        let tool = row["tools"][0].as_str()?;
        Some((row["name"].as_str()?.to_owned(), tool.to_owned()))
    })
    .unwrap_or_else(|| (String::new(), name.to_owned()))
}

/// JSON records over a client's pipes. A closed, stuck or garbled pipe is a failed session.
pub(super) struct Wire<W, R> {
    out: W,
    lines: wire::Lines<R>,
    last: u64,
}

impl<W: AsyncWrite + Unpin, R: AsyncRead + Unpin> Wire<W, R> {
    pub(super) fn new(out: W, input: R) -> Self {
        Self {
            out,
            lines: wire::lines(input),
            last: 0,
        }
    }

    async fn send(&mut self, value: Value) -> Flow<()> {
        let line = format!("{value}\n");
        let sent = self.out.write_all(line.as_bytes()).await;
        sent.and(self.out.flush().await).map_err(|_| End::Failed)
    }

    async fn next(&mut self) -> Flow<Value> {
        loop {
            let line = self.lines.try_next().await.map_err(|_| End::Failed)?;
            let line = line.ok_or(End::Failed)?;
            if !line.trim().is_empty() {
                return serde_json::from_str(&line).map_err(|_| End::Failed);
            }
        }
    }

    async fn request(&mut self, method: &str, params: Value) -> Flow<u64> {
        self.last += 1;
        self.send(json!({"id":self.last,"method":method,"params":params}))
            .await?;
        Ok(self.last)
    }

    /// Ask Codex for something before the turn, when it has no reason to ask Fern for anything.
    async fn call(&mut self, method: &str, params: Value) -> Flow<Value> {
        let id = self.request(method, params).await?;
        loop {
            let mut row = self.next().await?;
            if row.get("method").is_none() && row["id"] == id {
                let result = row["result"].take();
                return if result.is_object() {
                    Ok(result)
                } else {
                    Err(End::Failed)
                };
            }
            if row.get("method").is_some() && row.get("id").is_some() {
                self.send(
                    json!({"id":row["id"],"error":{"code":-32601,"message":"Not available"}}),
                )
                .await?;
            }
        }
    }
}

/// Codex gets the request only after it confirmed that it keeps no history and listed the tool.
pub(super) async fn codex<W: AsyncWrite + Unpin, R: AsyncRead + Unpin>(
    mut wire: Wire<W, R>,
    place: &Place<'_>,
    gate: &mut Gate<'_>,
    working: &impl Fn(),
) -> Flow<Option<String>> {
    let cwd = place.cwd.to_str().ok_or(End::Failed)?;
    wire.call(
        "initialize",
        json!({"capabilities":{"requiredHumanApproval":true,"experimentalApi":true},
            "clientInfo":{"name":"fern_desktop","title":"Fern","version":crate::VERSION}}),
    )
    .await?;
    wire.send(json!({"method":"initialized"})).await?;
    let opened = wire
        .call(
            "thread/start",
            json!({"cwd":cwd,"model":place.model,"sandbox":"read-only","ephemeral":true,
                "approvalPolicy":"on-request","approvalsReviewer":"user"}),
        )
        .await?;
    if opened["thread"]["ephemeral"] != true || opened["sandbox"]["type"] == "dangerFullAccess" {
        return Err(End::Failed);
    }
    let thread = opened["thread"]["id"].as_str().ok_or(End::Failed)?;

    let mut rows = Vec::new();
    let mut params = json!({"threadId":thread,"detail":"toolsAndAuthOnly"});
    for _ in 0..MAX_PAGES {
        let mut page = wire.call("mcpServerStatus/list", params.clone()).await?;
        rows.append(page["data"].as_array_mut().ok_or(End::Failed)?);
        params["cursor"] = page["nextCursor"].take();
        if params["cursor"].as_str().is_none_or(str::is_empty) {
            break;
        }
    }
    gate.ask
        .reported(&connections::codex_page(&Value::Array(rows)))?;
    working();

    let start = wire
        .request(
            "turn/start",
            json!({"threadId":thread,"model":place.model,"effort":place.effort,
                "input":[{"type":"text","text":gate.ask.brief(),"text_elements":[]}]}),
        )
        .await?;
    let mut reply = None;
    loop {
        let row = wire.next().await?;
        let p = &row["params"];
        let Some(method) = row["method"].as_str() else {
            if row["id"] == start && !row["result"].is_object() {
                return Err(End::Failed);
            }
            continue;
        };
        if let Some(id) = row.get("id") {
            if method != "mcpServer/elicitation/request" || p["threadId"] != thread {
                gate.stray("", "another action");
                return Err(End::Strayed);
            }
            let meta = &p["_meta"];
            let allow = asks_for_one_call(p)
                && gate
                    .permit(
                        p["serverName"].as_str().unwrap_or_default(),
                        meta["tool_name"].as_str(),
                        &meta["tool_params"],
                    )
                    .ok_or(End::Strayed)?;
            let answer = if allow {
                json!({"action":"accept","content":{},"_meta":null})
            } else {
                json!({"action":"decline","content":null,"_meta":null})
            };
            wire.send(json!({"id":id,"result":answer})).await?;
            continue;
        }
        if p["threadId"] != thread {
            continue;
        }
        let ended = method == "item/completed";
        match method {
            "item/started" | "item/completed" => {
                if !item(gate, &p["item"], ended) {
                    return Err(End::Strayed);
                }
                if ended && p["item"]["type"] == "agentMessage" {
                    reply = p["item"]["text"].as_str().map(str::to_owned);
                }
            }
            "turn/completed" if p["turn"]["status"] == "completed" => return Ok(reply),
            "turn/completed" => return Err(End::Failed),
            _ => {}
        }
    }
}

/// Whether this is Codex's own prompt for a single call. A grant for the whole conversation, a form to
/// fill in and a question from the server are not, and nobody sees them here.
fn asks_for_one_call(p: &Value) -> bool {
    let meta = &p["_meta"];
    let form = p["requestedSchema"]["properties"].as_object();
    meta["codex_approval_kind"] == "mcp_tool_call"
        && matches!(
            meta["codex_conversation_grant"],
            Value::Null | Value::Bool(false)
        )
        && form.is_none_or(|fields| fields.is_empty())
}

/// Check one thing Codex did. An item this does not know counts as something else.
fn item(gate: &mut Gate<'_>, item: &Value, ended: bool) -> bool {
    let other = match item["type"].as_str().unwrap_or_default() {
        "userMessage" | "agentMessage" | "reasoning" | "plan" | "contextCompaction" => return true,
        "mcpToolCall" => {
            let field = |key: &str| item[key].as_str().unwrap_or_default();
            let none = json!({});
            let args = Some(&item["arguments"]).filter(|args| !args.is_null());
            return gate.started(
                field("id"),
                field("server"),
                field("tool"),
                args.unwrap_or(&none),
            ) && (!ended || gate.finished(field("id"), item["status"] == "completed"));
        }
        "commandExecution" => "a command",
        "fileChange" => "a file change",
        "webSearch" => "a web search",
        "collabAgentToolCall" => "another agent",
        _ => "another action",
    };
    gate.stray("", other)
}

/// Claude Code lists its tools once it has the request and before it answers.
pub(super) async fn claude<W: AsyncWrite + Unpin, R: AsyncRead + Unpin>(
    mut wire: Wire<W, R>,
    gate: &mut Gate<'_>,
    working: &impl Fn(),
) -> Flow<Option<String>> {
    wire.send(
        json!({"type":"user","message":{"role":"user","content":gate.ask.brief()},
        "parent_tool_use_id":null}),
    )
    .await?;
    // Empty until the client reported the tool, so nothing can match the request before that.
    let mut servers = json!([]);
    loop {
        let mut row = wire.next().await?;
        match row["type"].as_str().unwrap_or_default() {
            "system" if row["subtype"] == "init" && servers == json!([]) => {
                // A session that answers its own prompts could run anything.
                if matches!(
                    row["permissionMode"].as_str(),
                    Some("bypassPermissions" | "auto")
                ) {
                    return Err(End::Failed);
                }
                gate.ask.reported(&connections::claude_session(&row))?;
                servers = row["mcp_servers"].take();
                working();
            }
            "control_request" => {
                let call = &row["request"];
                let allow = call["subtype"] == "can_use_tool" && {
                    let name = call["tool_name"].as_str().unwrap_or_default();
                    let (server, tool) = owner(&servers, name);
                    gate.permit(&server, Some(&tool), &call["input"])
                        .ok_or(End::Strayed)?
                };
                let answer = if allow {
                    json!({"behavior":"allow","updatedInput":call["input"]})
                } else {
                    json!({"behavior":"deny","message":DECLINED})
                };
                wire.send(json!({"type":"control_response","response":{
                    "request_id":row["request_id"],"subtype":"success","response":answer}}))
                    .await?;
            }
            "assistant" | "user" => {
                let blocks = row["message"]["content"].as_array().into_iter().flatten();
                for block in blocks {
                    if !step(gate, &servers, block) {
                        return Err(End::Strayed);
                    }
                }
            }
            "result" if row["subtype"] == "success" && row["is_error"] != true => {
                return Ok(row["result"].as_str().map(str::to_owned));
            }
            "result" => return Err(End::Failed),
            _ => {}
        }
    }
}

/// Check one content block. `ToolSearch` only loads the description of a tool.
fn step(gate: &mut Gate<'_>, servers: &Value, block: &Value) -> bool {
    let field = |key: &str| block[key].as_str().unwrap_or_default();
    match field("type") {
        "tool_use" if field("name") != "ToolSearch" => {
            let (server, tool) = owner(servers, field("name"));
            gate.started(field("id"), &server, &tool, &block["input"])
        }
        "tool_result" => gate.finished(field("tool_use_id"), block["is_error"] != true),
        "server_tool_use" | "mcp_tool_use" => gate.stray("", "another action"),
        _ => true,
    }
}
