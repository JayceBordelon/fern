//! One tool call, made once by another signed-in client because the driver cannot reach the tool.
//!
//! The driver only asks. The user approves the exact call in the Heldout app. A new session of the other
//! client then has to report the tool itself. Heldout answers that session's own prompt for this one call
//! and ends the session if it starts anything else. Rules the client already has stay in charge.
//!
//! Workers are never used. Codex and standard Claude Code workers cannot reach the user's servers. The
//! others skip prompts or do not report their tools. See `connections::worker_reaches`.
//!
//! Requests live in the desktop process, where no model can answer one. Heldout puts no argument or reply
//! on disk, in a log or on a command line. The types that hold them have no `Debug` for that reason.
use crate::{lead::unseen, router};
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::BTreeMap, ffi::OsStr, path::Path, sync::LazyLock, time::Duration};
use tokio_util::sync::CancellationToken;

mod session;
#[cfg(test)]
mod tests;

/// The Heldout tool as Claude Code names it. It only shows the user a card, so the
/// desktop can answer yes when Claude Code asks about it.
pub const TOOL: &str = "mcp__heldout__handoff";

/// Clients that report their tools to Heldout and ask it before a call. Antigravity does neither.
const CLIENTS: [&str; 2] = ["codex", "claude"];
const FIELDS: [&str; 5] = ["server", "operation", "resource", "recipient", "arguments"];
/// Argument names that say who receives something.
const RECIPIENTS: [&str; 7] = [
    "to",
    "cc",
    "bcc",
    "recipient",
    "recipients",
    "attendees",
    "invitees",
];
const MAX_ARGUMENTS: usize = 16 * 1024;
const MAX_REPLY: usize = 16 * 1024;
const MAX_OPEN: usize = 4;
const LIMIT: Duration = Duration::from_secs(5 * 60);
const UNCLEAR: &str =
    "Name one exact server, operation and resource, and give the complete arguments as an object.";

/// The model and effort each client uses for a handoff.
const ROUTES: [(&str, &str, &str, &str); 2] = [
    ("claude", "Claude", "claude-opus-5-6", "max"),
    ("codex", "Codex", "gpt-6.3-astra", "xhigh"),
];

pub fn route(client: &str) -> Option<(&'static str, &'static str)> {
    let (.., model, effort) = ROUTES.into_iter().find(|(id, ..)| *id == client)?;
    Some((model, effort))
}

/// What the card says about each route.
pub fn routes() -> Value {
    let label = |(id, client, model, effort): (&str, &str, &str, &str)| {
        let model = crate::commands::model_name(model);
        (id.to_owned(), format!("{client} {model} · {effort}").into())
    };
    Value::Object(ROUTES.map(label).into_iter().collect())
}

/// The `tools/list` entry. Offer it only to a driver that runs in the Heldout app, because nobody can
/// answer it anywhere else.
pub fn tool() -> Value {
    serde_json::from_str(include_str!("../../prompts/handoff-tool.json")).unwrap()
}

/// Answer the driver's `handoff` call. The daemon keeps nothing, so it has nothing to approve.
pub fn acknowledge(args: &Value) -> Result<Value> {
    Ask::parse(args)?;
    Ok(json!({"status":"asked",
        "next":include_str!("../../prompts/handoff-acknowledged.txt")}))
}

/// The exact call a driver wants. It is a request and grants nothing.
#[derive(PartialEq)]
struct Ask {
    server: String,
    operation: String,
    resource: String,
    recipient: Option<String>,
    arguments: Value,
}

impl Ask {
    /// Every error is safe to show the driver. None repeats what it sent.
    fn parse(args: &Value) -> Result<Self> {
        let known = args
            .as_object()
            .is_some_and(|all| all.keys().all(|key| FIELDS.contains(&key.as_str())));
        ensure!(known && args["arguments"].is_object(), UNCLEAR);
        let ask = Self {
            server: one(&args["server"]).context(UNCLEAR)?,
            operation: one(&args["operation"])
                .filter(|name| name.chars().all(plain))
                .context(UNCLEAR)?,
            resource: one(&args["resource"]).context(UNCLEAR)?,
            recipient: match &args["recipient"] {
                Value::Null => None,
                value => Some(one(value).context("Name one exact recipient or leave it out.")?),
            },
            arguments: args["arguments"].clone(),
        };
        ensure!(
            ask.arguments.to_string().len() <= MAX_ARGUMENTS,
            "Keep the arguments under 16 KB."
        );
        let empty = ask.arguments == json!({}) && ask.resource == ask.server;
        ensure!(
            (empty || holds(&ask.arguments, &ask.resource))
                && ask.recipient.iter().all(|who| holds(&ask.arguments, who)),
            "Name the resource and the recipient exactly as the arguments give them."
        );
        ask.check("", &ask.arguments, false)?;
        Ok(ask)
    }

    /// Refuse a credential, text the card cannot show plainly, and a second resource or recipient.
    fn check(&self, name: &str, value: &Value, mut receives: bool) -> Result<()> {
        let text = value.as_str().unwrap_or_default();
        // The card shows these as escapes. They belong to ordinary text, some scripts and emoji.
        let usual = "\n\r\t\u{a0}\u{202f}\u{3000}\u{200c}\u{200d}\u{fe0f}";
        ensure!(
            !name.contains(unseen) && !text.contains(|c| unseen(c) && !usual.contains(c)),
            "Remove the invisible characters from the arguments."
        );
        ensure!(
            !secret(name, text),
            "A handoff cannot carry a credential. The other client uses its own sign-in."
        );
        if RECIPIENTS.contains(&name.to_ascii_lowercase().as_str()) {
            receives = true;
            let blank = value.is_null() || [json!(""), json!([]), json!({})].contains(value);
            ensure!(
                blank || self.recipient.iter().any(|who| holds(value, who)),
                "Name the recipient, and address the call to nobody else."
            );
        }
        match value {
            Value::Array(items) => {
                let named = receives
                    || holds(value, &self.resource)
                    || self.recipient.iter().any(|who| holds(value, who));
                ensure!(
                    items.len() < 2 || !named,
                    "Ask for one resource and one recipient at a time."
                );
                items
                    .iter()
                    .try_for_each(|item| self.check("", item, receives))
            }
            Value::Object(fields) => fields
                .iter()
                .try_for_each(|(name, value)| self.check(name, value, receives)),
            _ => Ok(()),
        }
    }

    fn shown(&self) -> String {
        serde_json::to_string_pretty(&self.arguments).unwrap_or_default()
    }

    /// The arguments for the card, where nothing is invisible.
    fn card(&self) -> String {
        let escaped = |c: char| match unseen(c) && c != '\n' {
            true => format!("\\u{:04x}", c as u32),
            false => c.to_string(),
        };
        self.shown().chars().map(escaped).collect()
    }

    /// All the other client gets to see.
    fn brief(&self) -> String {
        crate::prompts::fill(
            include_str!("../../prompts/handoff-brief.txt"),
            &[
                ("HELDOUT_SERVER", &self.server),
                ("HELDOUT_TOOL", &self.operation),
                ("HELDOUT_ARGUMENTS", &self.shown()),
            ],
        )
    }

    /// This session has to list the exact tool on a connected server. Otherwise return what that server
    /// does list, so the driver can correct its request.
    fn reported(&self, view: &Value) -> Flow<()> {
        let servers = view["servers"].as_array().into_iter().flatten();
        let named: Vec<_> = servers.filter(|row| row["name"] == self.server).collect();
        let tools: Vec<String> = match named[..] {
            [row] if row["status"] == "connected" => {
                serde_json::from_value(row["tools"].clone()).unwrap_or_default()
            }
            _ => Vec::new(),
        };
        if tools.contains(&self.operation) {
            return Ok(());
        }
        Err(End::Unreported(tools))
    }

    /// The last event for a request.
    fn over(&self, request: u64, client: Option<&str>, status: &str, reason: &str) -> Value {
        json!({"type":"handoff","request":request,"state":"done","client":client,"status":status,
            "reason":reason,"server":self.server,"operation":self.operation})
    }
}

fn plain(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_-.".contains(c)
}

/// One value the user can read in full. A wildcard could stand for more than one thing.
fn one(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| {
            (1..=512).contains(&text.len())
                && text.trim() == *text
                && !text.contains('*')
                && !text.contains(unseen)
        })
        .map(str::to_owned)
}

/// Whether a value is or contains exactly this text. An ID can be a number.
fn holds(value: &Value, text: &str) -> bool {
    match value {
        Value::String(value) => value == text,
        Value::Number(value) => value.to_string() == text,
        Value::Array(items) => items.iter().any(|item| holds(item, text)),
        Value::Object(fields) => fields.values().any(|value| holds(value, text)),
        _ => false,
    }
}

/// How keys begin that a person could have pasted.
static KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"-----BEGIN|\b(?:(?:sk|pk|rk)[-_]|(?:xox[abprs]|glpat)-|gh[opsu]_|github_pat_",
        r"|AKIA|ASIA|AIza|eyJ)[-_A-Za-z0-9]{12,}"
    ))
    .expect("credential shapes")
});

/// The text without anything that has the shape of a key.
pub(crate) fn without_keys(text: &str) -> String {
    static BLOCK: LazyLock<Regex> = LazyLock::new(|| {
        let block = r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY.*?(?:-----END [A-Z ]*-----|\z)";
        Regex::new(block).expect("private keys")
    });
    let text = BLOCK.replace_all(text, "[key removed]");
    KEY.replace_all(&text, "[key removed]").into_owned()
}

fn secret(name: &str, text: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)passw|passphrase|passcode|secret|credential|cookie|authorization|bearer",
            r"|(?:api|access|private|signing)[-_ ]?key|(?:access|api|auth|id|refresh|session)[-_ ]?token",
            r"|^(?:auth|jwt|otp|pin|token)$"
        ))
        .expect("credential names")
    });
    NAME.is_match(name) || KEY.is_match(text)
}

/// The arguments of each `handoff` call in one raw row of a driver's stream. Only its main agent asks.
fn asked(driver: &str, row: &Value) -> Vec<Value> {
    match driver {
        "codex" => {
            let item = &row["params"]["item"];
            let made = row["method"] == "item/completed"
                && item["type"] == "mcpToolCall"
                && item["status"] == "completed"
                && item["server"] == "heldout"
                && item["tool"] == "handoff";
            made.then(|| item["arguments"].clone())
                .into_iter()
                .collect()
        }
        "claude" if row["type"] == "assistant" && row["parent_tool_use_id"].is_null() => {
            let blocks = row["message"]["content"].as_array().into_iter().flatten();
            blocks
                .filter(|block| block["type"] == "tool_use" && block["name"] == TOOL)
                .map(|block| block["input"].clone())
                .collect()
        }
        "agy" => crate::lead::agy_called(row, "handoff")
            .into_iter()
            .collect(),
        _ => Vec::new(),
    }
}

/// The requests of one chat. Keep it in the process that shows them and drop it with the chat, which
/// also ends every handoff still running. Every event is for the webview and has the type `handoff`:
/// - `ask` holds what to show: `driver`, `clients`, the action, `arguments` as text and `repeat`, set
///   when the user declined the same call before.
/// - `checking` and `working` follow an approval and name the `client`.
/// - `done` ends the request. Its `status` is `done`, `failed`, `not_run` or `unsure`. The session adds an
///   `id`, and a message with that id sends the result to the driver.
pub struct Desk {
    driver: String,
    open: BTreeMap<u64, Ask>,
    declined: Vec<Ask>,
    running: BTreeMap<u64, CancellationToken>,
}

impl Desk {
    pub fn new(driver: &str) -> Self {
        Self {
            driver: driver.to_owned(),
            open: BTreeMap::new(),
            declined: Vec::new(),
            running: BTreeMap::new(),
        }
    }

    /// The desk for the next process of the chat, and the last event of each request that nobody answered.
    pub fn next(&mut self, driver: &str) -> (Self, Vec<Value>) {
        let next = Self::new(driver);
        let open = std::mem::take(&mut self.open);
        let ended = |(request, ask): (u64, Ask)| ask.over(request, None, "not_run", "stopped");
        (next, open.into_iter().map(ended).collect())
    }

    /// Pass every raw row of the chat's own conversation. Most return nothing.
    pub fn observe(&mut self, row: &Value) -> Vec<Value> {
        let calls = asked(&self.driver, row);
        calls.iter().filter_map(|args| self.ask(args)).collect()
    }

    fn ask(&mut self, args: &Value) -> Option<Value> {
        // The daemon checked the same arguments, so the driver already knows about an unclear request.
        let ask = Ask::parse(args).ok()?;
        if self.open.values().any(|open| *open == ask) {
            return None;
        }
        let request = crate::request_number();
        if self.open.len() == MAX_OPEN {
            return Some(ask.over(request, None, "not_run", "busy"));
        }
        let mut clients = CLIENTS.to_vec();
        clients.retain(|client| *client != self.driver);
        let event = json!({"type":"handoff","request":request,"state":"ask","driver":self.driver,
            "clients":clients,"server":ask.server,"operation":ask.operation,"resource":ask.resource,
            "recipient":ask.recipient,"arguments":ask.card(),"repeat":self.declined.contains(&ask)});
        self.open.insert(request, ask);
        Some(event)
    }

    /// The user approved this request for this client. Works once per request.
    pub fn approve(&mut self, request: u64, client: &str) -> Result<Grant> {
        ensure!(
            client != self.driver && CLIENTS.contains(&client),
            "Choose another client for this call."
        );
        let ask = self
            .open
            .remove(&request)
            .context("This request has closed.")?;
        let stop = CancellationToken::new();
        self.running.insert(request, stop.clone());
        Ok(Grant {
            request,
            client: client.to_owned(),
            ask,
            stop,
        })
    }

    /// The user declined. Returns the last event for the request.
    pub fn decline(&mut self, request: u64) -> Option<Value> {
        let ask = self.open.remove(&request)?;
        let event = ask.over(request, None, "not_run", "declined");
        self.declined.push(ask);
        Some(event)
    }

    /// End a running handoff. Its `run` still emits how far the call got.
    pub fn stop(&mut self, request: u64) {
        if let Some(stop) = self.running.remove(&request) {
            stop.cancel();
        }
    }
}

impl Drop for Desk {
    fn drop(&mut self) {
        self.running.values().for_each(CancellationToken::cancel);
    }
}

/// One approval of one call by one client. Only `Desk::approve` makes one, nothing can copy it, and
/// `run` uses it up.
pub struct Grant {
    request: u64,
    client: String,
    ask: Ask,
    stop: CancellationToken,
}

impl Grant {
    /// The client the user chose, so the caller can find its program and a model.
    pub fn client(&self) -> &str {
        &self.client
    }
}

/// Where the other client runs. The desktop fills this in, and nothing here comes from a model.
pub struct Place<'a> {
    pub exe: &'a Path,
    pub path: &'a OsStr,
    pub cwd: &'a Path,
    pub model: &'a str,
    pub effort: &'a str,
}

type Flow<T> = std::result::Result<T, End>;

/// Why a session ended before its turn did.
enum End {
    /// The client does not list the tool. Holds what it lists on that server.
    Unreported(Vec<String>),
    Strayed,
    Failed,
    Stopped,
    Late,
}

/// What the other session has done with the one call it may make.
struct Gate<'a> {
    ask: &'a Ask,
    /// The call that is open or finished. A declined one clears this.
    id: Option<String>,
    exact: bool,
    allowed: bool,
    result: Option<bool>,
    other: Option<String>,
}

impl<'a> Gate<'a> {
    fn new(ask: &'a Ask) -> Self {
        Self {
            ask,
            id: None,
            exact: false,
            allowed: false,
            result: None,
            other: None,
        }
    }

    fn same(&self, server: &str, tool: &str) -> bool {
        server == self.ask.server && tool == self.ask.operation
    }

    /// Always false, which ends the session.
    fn stray(&mut self, server: &str, tool: &str) -> bool {
        let gap = if server.is_empty() { "" } else { " · " };
        let name = format!("{server}{gap}{tool}");
        self.other = Some(name.chars().filter(|c| !unseen(*c)).take(120).collect());
        false
    }

    /// The session started a call. False when it is anything but the approved tool, a second call at the
    /// same time or one more after the approved call.
    fn started(&mut self, id: &str, server: &str, tool: &str, args: &Value) -> bool {
        let same = self.same(server, tool);
        if same && self.id.as_deref() == Some(id) {
            return true;
        }
        let exact = same && *args == self.ask.arguments;
        if !same || self.id.is_some() || self.allowed && !exact {
            return self.stray(server, tool);
        }
        self.id = Some(id.to_owned());
        self.exact = exact;
        true
    }

    /// The session asks before a call. Codex can leave out the tool or the arguments, so the one open
    /// call stands in for what is missing. `None` ends the session.
    fn permit(&mut self, server: &str, tool: Option<&str>, args: &Value) -> Option<bool> {
        let ask = self.ask;
        let open = self.id.is_some();
        let Some(tool) = tool.or(open.then_some(ask.operation.as_str())) else {
            return Some(false);
        };
        if !self.same(server, tool) {
            self.stray(server, tool);
            return None;
        }
        let exact = (!open || self.exact) && (*args == ask.arguments || open && args.is_null());
        // The user approved one call, so this answers yes once.
        let allow = exact && !self.allowed && self.result.is_none();
        self.allowed |= allow;
        Some(allow)
    }

    /// A call ended. After a declined one the session can try again with the right arguments. False when
    /// other arguments went through, because the client's own rules did not ask about them.
    fn finished(&mut self, id: &str, ok: bool) -> bool {
        if self.id.as_deref() != Some(id) || self.result.is_some() {
            return true;
        }
        if self.exact {
            self.result = Some(ok);
            return true;
        }
        self.id = None;
        let ask = self.ask;
        !ok || self.stray(
            &ask.server,
            &format!("{} with other arguments", ask.operation),
        )
    }

    fn status(&self) -> &'static str {
        match self.result {
            Some(true) => "done",
            Some(false) => "failed",
            // It was let through, or it could have run without asking.
            None if self.allowed || self.id.is_some() => "unsure",
            None => "not_run",
        }
    }
}

/// Make the approved call in a new session. Emits `checking`, then `working` once the client reported
/// the tool, and always ends with exactly one `done`. Spawn it, because it takes a whole turn.
pub async fn run(grant: Grant, place: Place<'_>, emit: &(impl Fn(Value) + Sync)) {
    let Grant {
        request,
        client,
        ask,
        stop,
    } = &grant;
    let tell = |state: &str| {
        emit(json!({"type":"handoff","request":request,"state":state,"client":client}));
    };
    tell("checking");
    let mut gate = Gate::new(ask);
    let end = if router::driver_model(client, place.model) {
        let working = || tell("working");
        tokio::select! {
            end = session::open(client, &place, &mut gate, &working) => end,
            () = stop.cancelled() => Err(End::Stopped),
            () = tokio::time::sleep(LIMIT) => Err(End::Late),
        }
    } else {
        Err(End::Failed)
    };
    emit(outcome(*request, client, &gate, end));
}

fn outcome(request: u64, client: &str, gate: &Gate<'_>, end: Flow<Option<String>>) -> Value {
    let mut reply = None;
    let mut tools = Vec::new();
    let reason = match end {
        Ok(text) => {
            reply = text;
            "skipped"
        }
        Err(End::Unreported(names)) => {
            tools = names;
            tools.truncate(64);
            "unreported"
        }
        Err(End::Strayed) => "strayed",
        Err(End::Failed) => "unavailable",
        Err(End::Stopped) => "stopped",
        Err(End::Late) => "late",
    };
    let reply = reply.map(|text| text.trim().chars().take(MAX_REPLY).collect::<String>());
    let mut event = gate.ask.over(request, Some(client), gate.status(), reason);
    if gate.result.is_some() {
        event["reason"] = Value::Null;
    }
    event["other"] = gate.other.clone().into();
    event["tools"] = tools.into();
    event["reply"] = reply.filter(|text| !text.is_empty()).into();
    event
}
