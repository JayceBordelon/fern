//! Both conversations run over in-memory pipes. One test starts a shell script in place of Claude Code.
use super::{
    session::{Wire, claude, codex, command, full_name},
    *,
};
use crate::connections;
use std::{cell::Cell, fs, os::unix::fs::PermissionsExt, sync::Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines, duplex};

/// What a request carries. None of it may reach an error, a command line or a client that has not
/// reported the tool yet.
const PRIVATE: [&str; 3] = ["draft 7", "ana@example.org", "Hello Ana"];

fn leaks(text: impl ToString) -> bool {
    let text = text.to_string();
    PRIVATE.iter().any(|value| text.contains(value))
}

fn send() -> Value {
    json!({"server":"mail","operation":"send","resource":"draft 7","recipient":"ana@example.org",
        "arguments":{"draft":"draft 7","to":["ana@example.org"],"body":"Hello Ana\nBye","urgent":false}})
}

fn with(field: &str, value: Value) -> Value {
    let mut args = send();
    args[field] = value;
    args
}

fn arg(name: &str, value: Value) -> Value {
    let mut args = send();
    args["arguments"][name] = value;
    args
}

fn ask() -> Ask {
    Ask::parse(&send()).unwrap()
}

fn right() -> Value {
    send()["arguments"].clone()
}

fn wrong() -> Value {
    arg("urgent", json!(true))["arguments"].clone()
}

#[test]
fn a_request_names_one_exact_call_and_its_errors_repeat_nothing() {
    for (args, reason) in [
        (Value::Null, "Name one exact server"),
        (with("client", json!("codex")), "Name one exact server"),
        (with("server", json!("mail*")), "Name one exact server"),
        (with("operation", json!("mail · send")), "Name one exact"),
        (with("resource", json!("draft 7 ")), "Name one exact"),
        (with("arguments", json!("{}")), "Name one exact"),
        (with("arguments", json!({})), "exactly as the arguments"),
        (
            with("resource", json!("draft 8")),
            "exactly as the arguments",
        ),
        (
            with("recipient", json!("bo@example.org")),
            "exactly as the arguments",
        ),
        (
            with("recipient", json!("ana@example.org\u{202e}")),
            "one exact recipient",
        ),
        (with("recipient", Value::Null), "nobody else"),
        (arg("CC", json!("bo@example.org")), "nobody else"),
        (
            arg("to", json!(["ana@example.org", "bo@example.org"])),
            "one recipient at a time",
        ),
        (
            arg(
                "to",
                json!([{"email":"ana@example.org"},{"email":"bo@example.org"}]),
            ),
            "one recipient at a time",
        ),
        (arg("drafts", json!(["draft 7", "draft 8"])), "one resource"),
        (arg("api_key", json!("Hello Ana")), "credential"),
        (arg("nested", json!({"password":1})), "credential"),
        (arg("note", json!("ghp_0123456789abcdef")), "credential"),
        (arg("body", json!("Hello\u{202e}Ana")), "invisible"),
        (arg("body", json!("Hello\u{3164}Ana")), "invisible"),
        (arg("bo\u{200b}dy", json!("Hello Ana")), "invisible"),
        (arg("body", json!("x".repeat(MAX_ARGUMENTS))), "16 KB"),
    ] {
        let error = acknowledge(&args).unwrap_err().to_string();
        assert!(error.contains(reason), "{reason}: {error}");
        assert!(!leaks(&error), "{error}");
    }
    for args in [
        send(),
        arg("cc", json!([])),
        arg("to", json!({"email":"ana@example.org","name":"Ana"})),
        arg("labels", json!(["a", "b"])),
        arg("body", json!("👩\u{200d}💻\tdone")),
        json!({"server":"linear","operation":"get_issue","resource":"42","recipient":null,"arguments":{"id":42}}),
        json!({"server":"linear","operation":"list_teams","resource":"linear","arguments":{}}),
    ] {
        let reply = acknowledge(&args).unwrap();
        assert_eq!(reply["status"], "asked");
        assert!(!leaks(&reply));
    }
}

#[test]
fn the_tool_describes_the_fields_a_request_accepts() {
    let tool = tool();
    let schema = &tool["inputSchema"];
    assert_eq!(
        schema["properties"].as_object().unwrap().len(),
        FIELDS.len()
    );
    assert!(
        FIELDS
            .iter()
            .all(|key| schema["properties"][key].is_object())
    );
    let required = schema["required"].as_array().unwrap();
    assert_eq!(required.len(), 4);
    for key in required {
        let mut args = send();
        args.as_object_mut().unwrap().remove(key.as_str().unwrap());
        assert!(acknowledge(&args).is_err(), "{key}");
    }
    assert_eq!(
        format!("mcp__heldout__{}", tool["name"].as_str().unwrap()),
        TOOL
    );
}

/// How each driver reports a finished `handoff` call.
fn row(driver: &str, args: Value) -> Value {
    match driver {
        "codex" => json!({"method":"item/completed","params":{"threadId":"t","turnId":"1",
            "item":{"type":"mcpToolCall","id":"c","server":"heldout","tool":"handoff","arguments":args,"status":"completed"}}}),
        "claude" => {
            json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[
            {"type":"text","text":"Asking"},{"type":"tool_use","id":"c","name":TOOL,"input":args}]}})
        }
        _ => {
            json!({"event":"step_update","step_update":{"step_index":3,"step_type":"tool","state":"DONE",
            "tool_info":{"name":"call_mcp_tool","error":null,
                "parameters":{"ServerName":"heldout","ToolName":"handoff","Arguments":args}}}})
        }
    }
}

#[test]
fn a_card_comes_only_from_the_main_agents_finished_heldout_call() {
    for (driver, clients) in [
        ("codex", json!(["claude"])),
        ("claude", json!(["codex"])),
        ("agy", json!(["codex", "claude"])),
    ] {
        let mut desk = Desk::new(driver);
        let events = desk.observe(&row(driver, send()));
        assert_eq!(events.len(), 1, "{driver}");
        let event = &events[0];
        for (key, value) in [
            ("type", json!("handoff")),
            ("state", json!("ask")),
            ("driver", json!(driver)),
            ("clients", clients),
            ("server", json!("mail")),
            ("operation", json!("send")),
            ("resource", json!("draft 7")),
            ("recipient", json!("ana@example.org")),
            ("repeat", json!(false)),
        ] {
            assert_eq!(event[key], value, "{driver} {key}");
        }
        // Text keeps numbers a webview would round.
        let shown = event["arguments"].as_str().unwrap();
        assert_eq!(serde_json::from_str::<Value>(shown).unwrap(), right());
        assert!(desk.observe(&row(driver, send())).is_empty(), "{driver}");
        // What nobody would see is an escape on the card.
        let args = arg("body", json!("à\u{a0}la 👩\u{200d}💻"));
        let event = desk.observe(&row(driver, args.clone())).remove(0);
        let shown = event["arguments"].as_str().unwrap();
        assert!(shown.contains(r"à\u00a0la 👩\u200d💻"), "{shown}");
        assert_eq!(
            serde_json::from_str::<Value>(shown).unwrap(),
            args["arguments"]
        );
        assert!(
            desk.observe(&row(driver, json!({"server":"mail"})))
                .is_empty()
        );
    }
    for (driver, path, value) in [
        ("codex", "/method", json!("item/started")),
        ("codex", "/params/item/status", json!("failed")),
        ("codex", "/params/item/server", json!("other")),
        ("codex", "/params/item/tool", json!("task_list")),
        ("claude", "/parent_tool_use_id", json!("agent")),
        ("claude", "/type", json!("user")),
        ("claude", "/message/content/1/type", json!("text")),
        (
            "claude",
            "/message/content/1/name",
            json!("mcp__other__handoff"),
        ),
        ("agy", "/step_update/state", json!("ACTIVE")),
        (
            "agy",
            "/step_update/tool_info/error",
            json!({"type":"denied"}),
        ),
        (
            "agy",
            "/step_update/tool_info/name",
            json!("mcp_other_handoff"),
        ),
        (
            "agy",
            "/step_update/tool_info/parameters/ServerName",
            json!("other"),
        ),
        (
            "agy",
            "/step_update/tool_info/parameters/ToolName",
            json!("say"),
        ),
    ] {
        let mut row = row(driver, send());
        *row.pointer_mut(path).unwrap() = value;
        assert!(
            Desk::new(driver).observe(&row).is_empty(),
            "{driver} {path}"
        );
    }
}

#[test]
fn one_approval_covers_one_request_and_one_client() {
    let mut desk = Desk::new("claude");
    let ask = |desk: &mut Desk| desk.observe(&row("claude", send()))[0]["request"].as_u64();
    let first = ask(&mut desk).unwrap();
    // Neither the driver, nor a client that never asks Heldout, nor an unknown one.
    for client in ["claude", "agy", "other", ""] {
        assert!(desk.approve(first, client).is_err(), "{client}");
    }
    let grant = desk.approve(first, "codex").ok().unwrap();
    assert_eq!(grant.client(), "codex");
    assert!(desk.approve(first, "codex").is_err());
    assert!(desk.decline(first).is_none());
    desk.stop(first + 1);
    assert!(!grant.stop.is_cancelled());
    desk.stop(first);
    assert!(grant.stop.is_cancelled());

    // A declined call can be asked for again, and the card says so.
    let second = ask(&mut desk).unwrap();
    assert_eq!(
        desk.decline(second).unwrap(),
        json!({"type":"handoff","request":second,"state":"done","client":null,"status":"not_run",
            "reason":"declined","server":"mail","operation":"send"})
    );
    assert!(desk.approve(second, "codex").is_err());
    let again = desk.observe(&row("claude", send())).remove(0);
    assert_eq!(again["repeat"], true);
    for n in 0..MAX_OPEN {
        let events = desk.observe(&row("claude", arg("n", json!(n))));
        let full = n == MAX_OPEN - 1;
        assert_eq!(events[0]["state"], if full { "done" } else { "ask" });
        assert_eq!(events[0]["reason"] == "busy", full);
    }

    // Leaving the chat ends what it started.
    let request = again["request"].as_u64().unwrap();
    let grant = desk.approve(request, "codex").ok().unwrap();
    drop(desk);
    assert!(grant.stop.is_cancelled());
}

#[test]
fn the_gate_lets_one_exact_call_through_once() {
    let ask = ask();
    for asks_first in [true, false] {
        let mut gate = Gate::new(&ask);
        assert_eq!(gate.status(), "not_run");
        if asks_first {
            assert_eq!(gate.permit("mail", Some("send"), &right()), Some(true));
            assert!(gate.started("1", "mail", "send", &right()));
        } else {
            assert!(gate.started("1", "mail", "send", &right()));
            // Codex names neither here, so the open call has to.
            assert_eq!(gate.permit("mail", None, &Value::Null), Some(true));
        }
        assert_eq!(gate.status(), "unsure");
        assert!(gate.started("1", "mail", "send", &right()));
        assert!(gate.finished("other", false) && gate.finished("1", true));
        assert_eq!(gate.status(), "done");
        // The approval is used up, and another call ends the session.
        assert_eq!(gate.permit("mail", Some("send"), &right()), Some(false));
        assert!(!gate.started("2", "mail", "send", &right()));
        assert_eq!(gate.status(), "done");
        assert_eq!(gate.other.as_deref(), Some("mail · send"));
    }

    // The client's own rules can run the exact call without asking.
    let mut gate = Gate::new(&ask);
    assert!(gate.started("1", "mail", "send", &right()));
    assert_eq!(gate.status(), "unsure");
    assert!(gate.finished("1", false));
    assert_eq!(gate.status(), "failed");
}

#[test]
fn the_gate_declines_other_arguments_and_ends_on_another_tool() {
    let ask = ask();
    let mut gate = Gate::new(&ask);
    assert_eq!(gate.permit("mail", None, &right()), Some(false));
    assert!(gate.started("1", "mail", "send", &wrong()));
    assert_eq!(gate.permit("mail", Some("send"), &wrong()), Some(false));
    // The open call has other arguments, whatever the prompt says.
    assert_eq!(gate.permit("mail", Some("send"), &right()), Some(false));
    assert_eq!(gate.permit("mail", None, &Value::Null), Some(false));
    assert!(gate.finished("1", false));
    assert_eq!(gate.status(), "not_run");
    assert!(gate.started("2", "mail", "send", &right()));
    assert_eq!(gate.permit("mail", Some("send"), &right()), Some(true));
    // One at a time.
    assert!(!gate.started("3", "mail", "send", &right()));
    assert_eq!(gate.status(), "unsure");

    for (server, tool, label) in [
        ("mail", "read", "mail · read"),
        ("files", "send", "files · send"),
        ("", "Bash\u{202e}", "Bash"),
    ] {
        let mut gate = Gate::new(&ask);
        assert_eq!(gate.permit(server, Some(tool), &right()), None);
        let mut gate = Gate::new(&ask);
        assert!(!gate.started("1", server, tool, &right()));
        assert_eq!(gate.other.as_deref(), Some(label));
        assert_eq!(gate.status(), "not_run");
    }

    // Other arguments can go through when the client's own rules do not ask.
    let mut gate = Gate::new(&ask);
    assert!(gate.started("1", "mail", "send", &wrong()));
    assert!(!gate.finished("1", true));
    let label = "mail · send with other arguments";
    assert_eq!(gate.other.as_deref(), Some(label));
}

fn place(cwd: &Path) -> Place<'_> {
    Place {
        exe: cwd,
        path: OsStr::new("/usr/bin:/bin"),
        cwd,
        model: "claude-sonnet-5-5",
        effort: "low",
    }
}

#[test]
fn only_the_tools_name_reaches_a_command_line() {
    let ask = ask();
    let place = place(Path::new("/work"));
    for client in CLIENTS {
        let command = command(client, &ask, &place);
        let command = command.as_std();
        let args: Vec<_> = command
            .get_args()
            .map(|arg| arg.to_str().unwrap())
            .collect();
        let line = args.join(" ");
        assert!(!leaks(&line) && !leaks(format!("{:?}", command.get_envs())));
        assert_eq!(command.get_current_dir(), Some(Path::new("/work")));
        // Nothing here widens access or replaces the user's own setup.
        for flag in ["dangerously", "bypass", "allowed", "mcp-config", "sources"] {
            assert!(!line.to_lowercase().contains(flag), "{client} {flag}");
        }
        if client == "codex" {
            assert_eq!(args, ["app-server", "-c", "otel.log_user_prompt=false"]);
            continue;
        }
        for pair in [
            ["--permission-mode", "manual"],
            ["--permission-prompt-tool", "stdio"],
            ["--tools", ""],
            ["--model", place.model],
            ["--effort", place.effort],
            [
                "--settings",
                r#"{"permissions":{"ask":["mcp__mail__send"]}}"#,
            ],
        ] {
            assert!(args.windows(2).any(|args| args == pair), "{pair:?}");
        }
        assert!(args.contains(&"--no-session-persistence"));
    }
    for server in [
        "mail",
        "claude.ai Google Drive",
        "plugin:docs:search",
        "a.b c",
    ] {
        let servers = json!([{"name":server,"status":"connected"}]);
        let tools = [full_name(server, "read")];
        let view = connections::claude_session(&json!({"mcp_servers":servers,"tools":tools}));
        assert_eq!(view["servers"][0]["tools"], json!(["read"]), "{server}");
    }
}

/// The other client's end of both pipes.
struct Peer {
    input: Lines<BufReader<DuplexStream>>,
    out: DuplexStream,
}

fn pair() -> (Wire<DuplexStream, DuplexStream>, Peer) {
    let (out, input) = duplex(64 * 1024);
    let (peer, back) = duplex(64 * 1024);
    let input = BufReader::new(input).lines();
    (Wire::new(out, back), Peer { input, out: peer })
}

impl Peer {
    /// The next record, or nothing once Heldout has closed the session.
    async fn read(&mut self) -> Option<Value> {
        let line = self.input.next_line().await.unwrap()?;
        Some(serde_json::from_str(&line).unwrap())
    }

    async fn send(&mut self, row: Value) {
        let line = format!("{row}\n");
        self.out.write_all(line.as_bytes()).await.unwrap();
    }

    async fn event(&mut self, method: &str, mut params: Value) {
        params["threadId"] = "t".into();
        self.send(json!({"method":method,"params":params})).await;
    }

    /// Play Codex up to the end of its tool list. Returns everything it was told by then.
    async fn list(&mut self, ephemeral: bool, tools: Value) -> String {
        let mut told = String::new();
        while let Some(row) = self.read().await {
            told += &row.to_string();
            let p = &row["params"];
            let result = match row["method"].as_str() {
                Some("initialize") => json!({}),
                Some("thread/start") => {
                    assert_eq!(p["sandbox"], "read-only");
                    assert_eq!(p["approvalPolicy"], "on-request");
                    assert_eq!(p["approvalsReviewer"], "user");
                    json!({"thread":{"id":"t","ephemeral":ephemeral},"sandbox":{"type":"readOnly"}})
                }
                Some("mcpServerStatus/list") if p["cursor"].is_null() => {
                    // A server that wants something while it starts gets no answer from the user.
                    self.send(
                        json!({"id":"early","method":"mcpServer/elicitation/request","params":{}}),
                    )
                    .await;
                    json!({"data":[{"name":"files","tools":{"send":{}}}],"nextCursor":"2"})
                }
                Some("mcpServerStatus/list") => {
                    json!({"data":[{"name":"mail","tools":tools}],"nextCursor":null})
                }
                None => {
                    assert!(row["error"].is_object(), "{row}");
                    continue;
                }
                _ => continue,
            };
            let last = p["cursor"] == "2";
            self.send(json!({"id":row["id"],"result":result})).await;
            if last {
                break;
            }
        }
        told
    }

    /// Codex asks before a tool that can change something.
    async fn prompt(&mut self, id: &str, server: &str, meta: Value) -> Option<Value> {
        self.send(
            json!({"id":id,"method":"mcpServer/elicitation/request","params":{"threadId":"t",
            "turnId":"1","serverName":server,"mode":"form","message":"Allow it?",
            "requestedSchema":{"type":"object","properties":{}},"_meta":meta}}),
        )
        .await;
        let answer = self.read().await?;
        assert_eq!(answer["id"], id);
        Some(answer["result"]["action"].clone())
    }
}

fn call(id: &str, args: Value, status: &str) -> Value {
    json!({"item":{"type":"mcpToolCall","id":id,"server":"mail","tool":"send","arguments":args,"status":status}})
}

fn approval(args: Value) -> Value {
    json!({"codex_approval_kind":"mcp_tool_call","persist":["session","always"],"tool_params":args})
}

/// Run one Codex conversation against a script. Returns the last event and how often work began.
async fn with_codex(script: impl AsyncFnOnce(&mut Peer)) -> (Value, usize) {
    let ask = ask();
    let mut gate = Gate::new(&ask);
    let shown = Cell::new(0);
    let working = || shown.set(shown.get() + 1);
    let (wire, mut peer) = pair();
    let place = place(Path::new("/work"));
    let (end, ()) = tokio::join!(codex(wire, &place, &mut gate, &working), script(&mut peer));
    (outcome(1, "codex", &gate, end), shown.get())
}

#[tokio::test]
async fn codex_makes_the_approved_call_after_it_lists_the_tool() {
    let (event, shown) = with_codex(async |peer: &mut Peer| {
        let told = peer.list(true, json!({"mcp__mail__send":{},"read":{}})).await;
        assert!(!leaks(&told), "{told}");
        let turn = peer.read().await.unwrap();
        assert_eq!(turn["method"], "turn/start");
        let brief = turn["params"]["input"][0]["text"].as_str().unwrap();
        assert!(brief.contains(&ask().shown()));
        peer.send(json!({"id":turn["id"],"result":{"turn":{"id":"1"}}})).await;
        for kind in ["userMessage", "reasoning"] {
            peer.event("item/started", json!({"item":{"type":kind,"id":kind}})).await;
        }
        // Another thread is not this session's work.
        peer.send(json!({"method":"item/started","params":{"threadId":"x","item":{"type":"commandExecution"}}}))
            .await;

        peer.event("item/started", call("a", wrong(), "inProgress")).await;
        let answer = peer.prompt("1", "mail", approval(wrong())).await;
        assert_eq!(answer.unwrap(), "decline");
        peer.event("item/completed", call("a", wrong(), "failed")).await;

        peer.event("item/started", call("b", right(), "inProgress")).await;
        // Neither the server's own question nor a grant for the whole conversation is the one approval.
        let mut wide = approval(right());
        wide["codex_conversation_grant"] = true.into();
        for meta in [json!({"tool_params":right()}), wide] {
            let answer = peer.prompt("2", "mail", meta).await;
            assert_eq!(answer.unwrap(), "decline");
        }
        let answer = peer.prompt("3", "mail", approval(right())).await;
        assert_eq!(answer.unwrap(), "accept");
        let answer = peer.prompt("4", "mail", approval(right())).await;
        assert_eq!(answer.unwrap(), "decline");
        peer.event("item/completed", call("b", right(), "completed")).await;
        let reply = json!({"item":{"type":"agentMessage","id":"m","text":" Sent as 42. "}});
        peer.event("item/completed", reply).await;
        peer.event("turn/completed", json!({"turn":{"id":"1","status":"completed"}})).await;
        assert!(peer.read().await.is_none());
    })
    .await;
    assert_eq!(shown, 1);
    assert_eq!(
        event,
        json!({"type":"handoff","request":1,"state":"done","client":"codex","status":"done","reason":null,
            "server":"mail","operation":"send","other":null,"tools":[],"reply":"Sent as 42."})
    );
}

#[tokio::test]
async fn codex_never_gets_a_request_it_would_store_or_cannot_make() {
    for (ephemeral, tools, reason, listed) in [
        (false, json!({"send":{}}), "unavailable", json!([])),
        (true, json!({"read":{}}), "unreported", json!(["read"])),
        (true, json!({}), "unreported", json!([])),
    ] {
        let (event, shown) = with_codex(async |peer: &mut Peer| {
            let mut told = peer.list(ephemeral, tools).await;
            while let Some(row) = peer.read().await {
                told += &row.to_string();
            }
            assert!(!leaks(&told) && !told.contains("turn/start"), "{told}");
        })
        .await;
        assert_eq!(shown, 0);
        assert_eq!(
            (&event["status"], &event["reason"]),
            (&json!("not_run"), &json!(reason))
        );
        assert_eq!(event["tools"], listed);
    }
}

#[tokio::test]
async fn codex_ends_when_it_does_anything_else_or_goes_silent() {
    async fn begin(peer: &mut Peer) {
        peer.list(true, json!({"send":{}})).await;
        peer.read().await.unwrap();
    }
    let other = json!({"type":"mcpToolCall","id":"x","server":"mail","tool":"read","arguments":{}});
    for (item, label) in [
        (other, "mail · read"),
        (json!({"type":"commandExecution","id":"x"}), "a command"),
        (json!({"type":"somethingNew","id":"x"}), "another action"),
    ] {
        let (event, _) = with_codex(async |peer: &mut Peer| {
            begin(peer).await;
            peer.event("item/started", json!({"item":item})).await;
            assert!(peer.read().await.is_none());
        })
        .await;
        assert_eq!(
            (&event["status"], &event["reason"]),
            (&json!("not_run"), &json!("strayed"))
        );
        assert_eq!(event["other"], label);
    }
    // A prompt for wider access or for another server gets no answer at all.
    for (method, server) in [
        ("item/permissions/requestApproval", "mail"),
        ("mcpServer/elicitation/request", "files"),
    ] {
        let (event, _) = with_codex(async |peer: &mut Peer| {
            begin(peer).await;
            let mut meta = approval(right());
            meta["tool_name"] = "send".into();
            peer.send(json!({"id":"1","method":method,"params":{"threadId":"t","serverName":server,"_meta":meta}}))
                .await;
            assert!(peer.read().await.is_none());
        })
        .await;
        assert_eq!(event["reason"], "strayed", "{method}");
    }
    // Once the call is let through, only its result shows that it ran.
    let (event, _) = with_codex(async |peer: &mut Peer| {
        begin(peer).await;
        peer.event("item/started", call("a", right(), "inProgress"))
            .await;
        let answer = peer.prompt("1", "mail", approval(right())).await;
        assert_eq!(answer.unwrap(), "accept");
        peer.event(
            "turn/completed",
            json!({"turn":{"id":"1","status":"failed"}}),
        )
        .await;
    })
    .await;
    assert_eq!(
        (&event["status"], &event["reason"]),
        (&json!("unsure"), &json!("unavailable"))
    );
}

async fn with_claude(script: impl AsyncFnOnce(&mut Peer)) -> (Value, usize) {
    let ask = ask();
    let mut gate = Gate::new(&ask);
    let shown = Cell::new(0);
    let working = || shown.set(shown.get() + 1);
    let (wire, mut peer) = pair();
    let (end, ()) = tokio::join!(claude(wire, &mut gate, &working), script(&mut peer));
    (outcome(1, "claude", &gate, end), shown.get())
}

fn init(mode: &str, status: &str, tools: Value) -> Value {
    json!({"type":"system","subtype":"init","session_id":"s","permissionMode":mode,"tools":tools,
        "mcp_servers":[{"name":"files","status":"connected"},{"name":"mail","status":status}]})
}

fn uses(id: &str, name: &str, input: Value) -> Value {
    json!({"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":id,"name":name,"input":input}]}})
}

fn result(id: &str, error: bool) -> Value {
    json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id,"is_error":error,"content":"CANARY"}]}})
}

fn may(id: &str, name: &str, input: Value) -> Value {
    json!({"type":"control_request","request_id":id,"request":{"subtype":"can_use_tool","tool_name":name,"input":input}})
}

#[tokio::test]
async fn claude_makes_the_approved_call_and_only_its_reply_comes_back() {
    let name = "mcp__mail__send";
    let (event, shown) = with_claude(async |peer: &mut Peer| {
        let request = peer.read().await.unwrap();
        assert!(
            request["message"]["content"]
                .as_str()
                .unwrap()
                .contains(&ask().shown())
        );
        peer.send(init(
            "manual",
            "connected",
            json!(["mcp__files__send", name]),
        ))
        .await;
        // Loading a tool's description is not a call.
        peer.send(uses("0", "ToolSearch", json!({"query":"send"})))
            .await;
        for (id, input, answer) in [("a", wrong(), "deny"), ("b", right(), "allow")] {
            peer.send(uses(id, name, input.clone())).await;
            peer.send(may(id, name, input.clone())).await;
            let reply = peer.read().await.unwrap();
            assert_eq!(reply["type"], "control_response");
            assert_eq!(reply["response"]["request_id"], id);
            let reply = &reply["response"]["response"];
            assert_eq!(reply["behavior"], answer);
            assert_eq!(reply["updatedInput"] == input, answer == "allow");
            peer.send(result(id, answer == "deny")).await;
        }
        peer.send(
            json!({"type":"result","subtype":"success","is_error":false,"result":"Sent as 42."}),
        )
        .await;
        assert!(peer.read().await.is_none());
    })
    .await;
    assert_eq!(shown, 1);
    assert_eq!(
        event,
        json!({"type":"handoff","request":1,"state":"done","client":"claude","status":"done","reason":null,
            "server":"mail","operation":"send","other":null,"tools":[],"reply":"Sent as 42."})
    );
}

#[tokio::test]
async fn claude_ends_before_a_call_it_should_not_make() {
    let name = "mcp__mail__send";
    let tools = json!(["Bash", name]);
    for (row, reason) in [
        (
            init("bypassPermissions", "connected", tools.clone()),
            "unavailable",
        ),
        (init("auto", "connected", tools.clone()), "unavailable"),
        (init("manual", "needs-auth", tools.clone()), "unreported"),
        (init("manual", "connected", json!(["Bash"])), "unreported"),
        // Nothing matches the request before the client has listed its tools.
        (may("1", name, right()), "strayed"),
        (uses("1", name, right()), "strayed"),
        (
            json!({"type":"result","subtype":"error_during_execution"}),
            "unavailable",
        ),
        (
            json!({"type":"result","subtype":"success","result":"No."}),
            "skipped",
        ),
    ] {
        let (event, shown) = with_claude(async |peer: &mut Peer| {
            peer.read().await.unwrap();
            peer.send(row).await;
            assert!(peer.read().await.is_none());
        })
        .await;
        assert_eq!(shown, 0, "{reason}");
        assert_eq!(
            (&event["status"], &event["reason"]),
            (&json!("not_run"), &json!(reason))
        );
    }
    for row in [
        uses("1", "Bash", json!({})),
        may("1", "mcp__files__send", right()),
    ] {
        let (event, shown) = with_claude(async |peer: &mut Peer| {
            peer.read().await.unwrap();
            peer.send(init(
                "manual",
                "connected",
                json!(["Bash", "mcp__files__send", name]),
            ))
            .await;
            peer.send(row).await;
            assert!(peer.read().await.is_none());
        })
        .await;
        assert_eq!((shown, &event["reason"]), (1, &json!("strayed")));
    }
}

/// Stand in for Claude Code with shell built-ins. It lists the tool, then follows `rest`.
fn client(dir: &Path, rest: &str) -> std::path::PathBuf {
    let exe = dir.join("client");
    let first = init("manual", "connected", json!(["mcp__mail__send"]));
    let script = format!(
        "#!/bin/sh\necho $$ > \"$0.pid\"\nread -r request\nprintf '%s\\n' '{first}'\n{rest}\n"
    );
    fs::write(&exe, script).unwrap();
    fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    exe
}

#[tokio::test]
async fn a_new_process_makes_the_call_and_stop_ends_it() {
    let dir = tempfile::tempdir().unwrap();
    let events = Mutex::new(Vec::new());
    let emit = |row: Value| events.lock().unwrap().push(row);
    let mut desk = Desk::new("codex");
    let mut grant = || {
        let request = desk.observe(&row("codex", send()))[0]["request"].as_u64();
        desk.approve(request.unwrap(), "claude").ok().unwrap()
    };

    let name = "mcp__mail__send";
    let rows = [uses("a", name, right()), may("a", name, right())];
    let done = json!({"type":"result","subtype":"success","result":"Sent."});
    let exe = client(
        dir.path(),
        &format!(
            "printf '%s\\n' '{}' '{}'\nread -r answer\ncase \"$answer\" in *'\"allow\"'*) printf '%s\\n' '{}' '{done}';; esac",
            rows[0],
            rows[1],
            result("a", false)
        ),
    );
    let mut here = place(dir.path());
    here.exe = &exe;
    run(grant(), here, &emit).await;
    let seen: Vec<_> = events.lock().unwrap().drain(..).collect();
    let states: Vec<_> = seen
        .iter()
        .map(|event| event["state"].as_str().unwrap())
        .collect();
    assert_eq!(states, ["checking", "working", "done"]);
    assert_eq!(
        (&seen[2]["status"], &seen[2]["reply"]),
        (&json!("done"), &json!("Sent."))
    );

    let exe = client(dir.path(), "exec /bin/sleep 60");
    let mut here = place(dir.path());
    here.exe = &exe;
    let grant_two = grant();
    let stop = grant_two.stop.clone();
    let emit = |row: Value| {
        if row["state"] == "working" {
            stop.cancel();
        }
        emit(row);
    };
    run(grant_two, here, &emit).await;
    let last = events.lock().unwrap().pop().unwrap();
    assert_eq!(
        (&last["status"], &last["reason"]),
        (&json!("not_run"), &json!("stopped"))
    );
    let pid = fs::read_to_string(dir.path().join("client.pid")).unwrap();
    let pid: i32 = pid.trim().parse().unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        // SAFETY: signal 0 only checks whether the process this test started still exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the client kept running");

    // A model of another client never starts anything.
    let mut here = place(dir.path());
    here.model = "gpt-6.3-astra";
    run(grant(), here, &emit).await;
    assert_eq!(
        events.lock().unwrap().pop().unwrap()["reason"],
        "unavailable"
    );
}

#[test]
fn a_server_name_that_names_a_placeholder_stays_literal_in_the_brief() {
    let ask = super::Ask {
        server: "HELDOUT_TOOL".into(),
        operation: "read".into(),
        resource: "a.txt".into(),
        recipient: None,
        arguments: serde_json::json!({"path":"HELDOUT_ARGUMENTS"}),
    };
    let brief = ask.brief();
    assert!(
        brief.contains("Server: HELDOUT_TOOL\nTool: read\n"),
        "{brief}"
    );
    assert!(
        brief.contains("Arguments:\n{\n  \"path\": \"HELDOUT_ARGUMENTS\"\n}\n\n"),
        "{brief}"
    );
}

#[test]
fn a_card_names_the_model_and_effort_of_each_route() {
    let labels = super::routes();
    for (client, provider) in [("claude", "Claude"), ("codex", "Codex")] {
        let (model, effort) = super::route(client).unwrap();
        let models = crate::lead::models();
        let entry = models.iter().find(|m| m["id"] == model).unwrap();
        assert_eq!(entry["harness"], client);
        let levels = entry["efforts"].as_array().unwrap();
        assert!(levels.iter().any(|e| e == effort));
        let name = entry["name"].as_str().unwrap();
        assert_eq!(labels[client], format!("{provider} {name} · {effort}"));
    }
    assert!(super::route("agy").is_none());
}
