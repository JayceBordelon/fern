//! Only display fields cross the webview boundary. Recheck the pending request on reply.
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    hash::{BuildHasher, RandomState},
    sync::LazyLock,
};

const PERMISSIONS: &str = "item/permissions/requestApproval";
const MCP: &str = "mcpServer/elicitation/request";
const COMMAND: &str = "item/commandExecution/requestApproval";
pub(super) const EDIT: &str = "item/fileChange/requestApproval";
pub(super) const MAX_FILES: usize = 32;
const MAX_TEXT: usize = 4096;
const MAX_COMMAND: usize = 64 * 1024;
// Metadata that only describes a tool call. Any other key can mark a request as sensitive
// or wider than its message, so that request is reviewed alone.
const TOOL_CALL: &str = "codex_approval_kind persist source connector_id connector_name \
    connector_description tool_name tool_title tool_description tool_params tool_params_display";

// Decline ambiguous prompts instead of hiding or truncating part of a grant.
fn text(s: &str) -> Option<&str> {
    display_text(s, false, None)
}

/// Whether nobody can see this character or tell it from a space: controls, other spaces, all that
/// Unicode calls default ignorable, the empty Braille pattern and the annotation marks.
pub(crate) fn unseen(c: char) -> bool {
    c.is_control()
        || c.is_whitespace() && c != ' '
        || matches!(c, '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}'..='\u{1160}' | '\u{17b4}'..='\u{17b5}'
            | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{2800}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}'
            | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}' | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{e0fff}')
}

/// An emoji with the variation selector that changes how it is drawn. After any other character,
/// digits and `#` among them, nobody can see that one.
static EMOJI_FORM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{Emoji}&&[^\x00-\x7F]]\x{FE0F}").expect("emoji"));

/// Declines what the user could not see or read in full.
fn readable(s: &str, limit: usize) -> Option<()> {
    let shown = !s.trim().is_empty() && !EMOJI_FORM.replace_all(s, "").contains(unseen);
    (s.len() <= limit && shown).then_some(())
}

// Only a command has a dedicated preformatted surface. A newline in a path,
// reason or form label could impersonate another part of the request.
// `run` is the ID of the run that asks for a command. Its agents work in a folder of that name,
// and what they built can answer on this computer.
fn display_text<'a>(s: &'a str, command: bool, run: Option<&str>) -> Option<&'a str> {
    if command {
        if s.split('\n').any(|line| line.len() > MAX_TEXT) {
            return None;
        }
        // Each line and tab of a command is on display.
        readable(&s.replace(['\n', '\t'], " "), MAX_COMMAND)?;
    } else {
        readable(s, MAX_TEXT)?;
    }
    let lower = s.to_ascii_lowercase();
    let compact = lower.replace([' ', '-', '_', '\n', '\t'], "");
    let sensitive = "password passwd passphrase secret apikey token credential privatekey \
        authorization bearer cookie onetimecode passcode verificationcode recoverycode";
    if sensitive
        .split_whitespace()
        .any(|word| compact.contains(word))
        || ["__proto__", "constructor", "prototype"].contains(&lower.as_str())
        || lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|part| matches!(part, "pin" | "otp"))
        || s.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|part| part.len() >= 32 && Some(part) != run)
        || ["sk-", "ghp_", "github_pat_", "-----begin"]
            .iter()
            .any(|word| lower.contains(word))
        || s.match_indices("://")
            .any(|(at, sep)| run.is_none() || !loopback(&s[..at], &s[at + sep.len()..]))
    {
        return None;
    }
    Some(s)
}

/// Whether the `://` between these two is that of a page on this computer. Nothing next to the host
/// may lead elsewhere: a longer scheme or name, a user, or what a shell or browser would join to it.
fn loopback(before: &str, after: &str) -> bool {
    let scheme = |c: char| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.');
    let hosts = ["localhost", "127.0.0.1", "[::1]"];
    let Some(mut rest) = hosts.iter().find_map(|host| after.strip_prefix(host)) else {
        return false;
    };
    if let Some(port) = rest.strip_prefix(':') {
        rest = port.trim_start_matches(|c: char| c.is_ascii_digit());
        if port[..port.len() - rest.len()].parse::<u16>().is_err() {
            return false;
        }
    }
    let (space, path) = ([' ', '\t', '\n'], ['/', '?', '#']);
    let end = rest.find(|c| space.contains(&c) || path.contains(&c));
    let (closing, next) = rest.split_at(end.unwrap_or(rest.len()));
    let quotes = ['\'', '"', '`'];
    let opened = before.trim_end_matches(scheme);
    let open = |quote| opened.ends_with(quote) && closing.matches(quote).count() % 2 == 0;
    // A quote can also be escaped, open again or start earlier. Then no user may follow the space.
    let word = opened.trim_end_matches(space).rsplit(space).next();
    let quoted = closing.contains(quotes) || word.is_some_and(|word| word.contains(quotes));
    let user = next.split(path).next().is_some_and(|s| s.contains('@'));
    before.rsplit(|c| !scheme(c)).next() == Some("http")
        && closing.chars().all(|c| "'\")]},;\\".contains(c))
        && !closing.ends_with('\\')
        && !(next.starts_with(space) && (quotes.into_iter().any(open) || quoted && user))
}

pub(super) fn decline_reason(message: &Value, duplicate: bool, run: &str) -> &'static str {
    if duplicate {
        return "The client reused a pending request ID. Heldout declined both requests to avoid answering the wrong one.";
    }
    let p = &message["params"];
    if message["method"] == COMMAND
        && let Some(command) = p["command"].as_str()
    {
        if command.len() > MAX_COMMAND {
            return "Heldout declined a command over 64 KiB. Split it into smaller steps or review it in Codex.";
        }
        if command.split('\n').any(|line| line.len() > MAX_TEXT) {
            return "Heldout declined a command with a line over 4 KiB. Split it into smaller steps or review it in Codex.";
        }
        if display_text(command, true, Some(run)).is_none() {
            return "Heldout declined a command with potentially sensitive or hidden text. Review it in Codex.";
        }
    }
    "Heldout declined a permission request because it cannot show its full scope."
}

fn only(v: &Value, keys: &str) -> Option<()> {
    v.as_object()?
        .keys()
        .all(|k| keys.split_whitespace().any(|key| key == k))
        .then_some(())
}

// Only a fileChange notification can supply this summary. Do not retain its diffs.
pub(super) struct Changes(String);

pub(crate) fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_TEXT
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// The path of a file as the user can review it. Only the file's own name may not look sensitive.
pub(super) fn file_name(path: &str) -> Option<&str> {
    readable(path, MAX_TEXT)?;
    text(path.rsplit('/').next()?)?;
    if path.contains('\\')
        || path
            .strip_prefix('/')
            .unwrap_or(path)
            .split('/')
            .any(|part| part != part.trim() || matches!(part, "" | "." | ".."))
    {
        return None;
    }
    Some(path)
}

pub(super) fn changes(files: &Value) -> Option<Changes> {
    let files = files.as_array()?;
    if !(1..=MAX_FILES).contains(&files.len()) {
        return None;
    }
    let mut edits = Vec::new();
    for file in files {
        only(file, "path kind diff")?;
        if let Some(diff) = file.get("diff") {
            diff.as_str()?;
        }
        let kind = &file["kind"];
        only(kind, "type movePath move_path")?;
        edits.push((file["path"].as_str()?, kind));
    }
    file_command(edits).map(Changes)
}

fn file_command<'a>(files: impl IntoIterator<Item = (&'a str, &'a Value)>) -> Option<String> {
    let mut seen = HashSet::new();
    let mut lines = Vec::new();
    let mut add = |op: &str, path: &'a str| {
        let name = file_name(path)?;
        if !seen.insert(name) || seen.len() > MAX_FILES {
            return None;
        }
        lines.push(format!("{op} {name}"));
        Some(())
    };
    for (name, kind) in files {
        let op = kind["type"].as_str()?;
        if !matches!(op, "add" | "update" | "delete") {
            return None;
        }
        add(op, name)?;
        match (kind.get("movePath"), kind.get("move_path")) {
            (None, None) => {}
            (Some(to), None) | (None, Some(to)) if op == "update" => {
                if !to.is_null() {
                    add("move to", to.as_str()?)?;
                }
            }
            _ => return None,
        }
    }
    let command = lines.join("\n");
    (!command.is_empty() && command.len() <= MAX_TEXT).then_some(command)
}

fn target(path: &Value) -> Option<String> {
    match path["type"].as_str()? {
        "path" => {
            only(path, "type path")?;
            Some(text(path["path"].as_str()?)?.into())
        }
        "glob_pattern" => {
            only(path, "type pattern")?;
            Some(format!("glob {}", text(path["pattern"].as_str()?)?))
        }
        "special" => {
            only(path, "type value")?;
            let v = &path["value"];
            let kind = v["kind"].as_str()?;
            match kind {
                "project_roots" => {
                    only(v, "kind subpath")?;
                    if !v["subpath"].is_null() {
                        return Some(format!("project roots / {}", text(v["subpath"].as_str()?)?));
                    }
                }
                "root" | "minimal" | "tmpdir" | "slash_tmp" => only(v, "kind")?,
                _ => return None,
            }
            Some(kind.replace('_', " "))
        }
        _ => None,
    }
}

fn scope(profile: &Value) -> Option<String> {
    only(profile, "network fileSystem")?;
    let mut lines = Vec::new();
    if !profile["network"].is_null() {
        only(&profile["network"], "enabled")?;
        if profile["network"]["enabled"] != true {
            return None;
        }
        lines.push("Network access".to_owned());
    }
    let fs = &profile["fileSystem"];
    if !fs.is_null() {
        only(fs, "read write entries globScanMaxDepth")?;
        for access in ["read", "write"] {
            if !fs[access].is_null() {
                for path in fs[access].as_array()? {
                    lines.push(format!("{access} {}", text(path.as_str()?)?));
                }
            }
        }
        if let Some(entries) = fs.get("entries") {
            for entry in entries.as_array()? {
                only(entry, "path access")?;
                let access = entry["access"].as_str()?;
                if !matches!(access, "read" | "write" | "deny") {
                    return None;
                }
                lines.push(format!("{access} {}", target(&entry["path"])?));
            }
        }
        if let Some(depth) = fs.get("globScanMaxDepth") {
            if lines.is_empty() {
                return None;
            }
            lines.push(format!("Glob scan depth {}", depth.as_u64()?));
        }
    }
    (1..=32).contains(&lines.len()).then(|| lines.join("\n"))
}

fn offers(p: &Value, decision: &str) -> bool {
    p["availableDecisions"]
        .as_array()
        .is_some_and(|all| all.iter().any(|v| v == decision))
}

// Without a plain decline, the only refusal Codex takes also ends the turn.
fn stops(p: &Value) -> bool {
    offers(p, "cancel") && !offers(p, "decline")
}

// Codex keeps session grants in its own process.
fn for_chat(covers: &str) -> Value {
    format!("{covers} This applies until the Codex process exits.").into()
}

// A session grant must name each file or folder. Network access, the disk root, special
// folders and patterns reach further than the list on screen.
fn named(profile: &Value) -> bool {
    let fs = &profile["fileSystem"];
    let listed = ["read", "write"]
        .into_iter()
        .filter_map(|access| fs[access].as_array())
        .flatten();
    let entries = fs["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| entry["access"] != "deny")
        .map(|entry| &entry["path"]["path"]);
    profile["network"].is_null()
        && listed.chain(entries).all(|path| {
            path.as_str()
                .is_some_and(|s| s.starts_with('/') && file_name(s).is_some())
        })
}

// Equal for requests that differ only by their identifiers. The key is random per launch, so
// the webview learns nothing about the fields that stay in Rust.
fn batch(p: &Value) -> Value {
    static KEY: LazyLock<RandomState> = LazyLock::new(RandomState::new);
    let mut same = p.clone();
    if let Some(fields) = same.as_object_mut() {
        for id in ["itemId", "approvalId", "startedAtMs"] {
            fields.remove(id);
        }
    }
    format!("{:016x}", KEY.hash_one(same.to_string())).into()
}

// A form gets a one-time answer. Do not offer persistence through a field.
fn persistent(value: &str) -> bool {
    let name = value.to_ascii_lowercase().replace([' ', '-', '_'], "");
    "always session remember persist permanent dontaskagain"
        .split_whitespace()
        .any(|key| name.contains(key))
}

fn fields(schema: &Value) -> Option<Vec<Value>> {
    only(
        schema,
        "$schema type properties required title description additionalProperties",
    )?;
    for key in ["title", "description"] {
        if let Some(v) = schema.get(key) {
            text(v.as_str()?)?;
        }
    }
    let props = schema["properties"].as_object()?;
    if schema["type"] != "object" || props.len() > 16 {
        return None;
    }
    let required = match schema.get("required") {
        None => &[][..],
        Some(v) => v.as_array()?.as_slice(),
    };
    for key in required {
        props.get(key.as_str()?)?;
    }
    let mut fields = Vec::new();
    for (id, prop) in props {
        only(
            prop,
            "type title description default enum enumNames oneOf minimum maximum minLength maxLength",
        )?;
        text(id)?;
        if let Some(desc) = prop.get("description") {
            text(desc.as_str()?)?;
        }
        let label = text(prop["title"].as_str().unwrap_or(id))?;
        if persistent(id) || persistent(label) {
            return None;
        }
        let ty = prop["type"].as_str()?;
        let options = match (ty, prop.get("enum"), prop.get("oneOf")) {
            ("boolean", None, None) => vec!["true", "false"],
            ("string" | "number" | "integer", None, None) => Vec::new(),
            ("string", Some(v), None) | ("string", None, Some(v)) => {
                let choices = v.as_array()?;
                if !(1..=32).contains(&choices.len()) {
                    return None;
                }
                let mut values = Vec::new();
                for (i, choice) in choices.iter().enumerate() {
                    let value = if prop.get("oneOf").is_some() {
                        only(choice, "const title")?;
                        &choice["const"]
                    } else {
                        choice
                    };
                    let value = text(value.as_str()?)?;
                    let title = choice.get("title").or_else(|| prop["enumNames"].get(i));
                    let title = text(title.map_or(Some(value), Value::as_str)?)?;
                    if !persistent(value) && !persistent(title) {
                        values.push(value);
                    }
                }
                if values.is_empty() {
                    return None;
                }
                values
            }
            _ => return None,
        };
        fields.push(json!({"id":id,"label":label,"type":ty,"options":options,
            "required":required.iter().any(|k| k == id)}));
    }
    Some(fields)
}

fn elicitation(p: &Value) -> Option<Value> {
    let server = text(p["serverName"].as_str()?)?;
    let mut view = json!({"kind":"mcp","command":server,"mode":p["mode"],"path":null,"fields":[]});
    match p["mode"].as_str()? {
        "form" | "openai/form" | "openaiForm" => {
            let message = p["message"]
                .as_str()?
                .replace("\r\n", "\n")
                .replace('\n', " ");
            view["reason"] = text(&message)?.into();
            let fields = fields(&p["requestedSchema"])?;
            let meta = &p["_meta"];
            if fields.is_empty() && (meta.is_null() || only(meta, TOOL_CALL).is_some()) {
                view["batch"] = batch(p);
            }
            view["fields"] = fields.into();
            if !matches!(
                meta["codex_conversation_grant"],
                Value::Null | Value::Bool(false)
            ) {
                view["note"] = "Codex marks this as a conversation grant, so it may not ask again in this session.".into();
            } else if !meta["persist"].is_null() {
                view["note"] = "Codex can also remember this choice. Heldout leaves that out because it would cover later actions you have not seen.".into();
            }
        }
        "url" => {
            let url = reqwest::Url::parse(p["url"].as_str()?).ok()?;
            if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
                return None;
            }
            text(url.host_str()?)?;
            // Neither the link nor a message that can repeat it belongs in the webview.
            view["path"] = url.origin().ascii_serialization().into();
            view["reason"] = "Acknowledge this URL request once. No link will open.".into();
        }
        _ => return None,
    }
    Some(view)
}

/// Besides the request itself, a view can hold `session`, what a whole-chat grant covers when
/// Codex offers one, `batch`, equal on requests that match apart from their IDs, `note`, why a
/// wider grant is left out, and `stops`, set when declining also ends the turn.
pub(super) fn prompt(message: &Value, changes: Option<&Changes>, run: &str) -> Option<Value> {
    let p = &message["params"];
    p.as_object()?;
    let method = message["method"].as_str()?;
    if method == MCP {
        return elicitation(p);
    }
    let run = matches!(method, COMMAND | "execCommandApproval").then_some(run);
    let mut reason = Vec::new();
    if !p["reason"].is_null() {
        reason.push(display_text(p["reason"].as_str()?, false, run)?.to_owned());
    }
    // The protocol describes grantRoot as a session-wide write grant.
    if !p["grantRoot"].is_null() || !p["grant_root"].is_null() {
        return None;
    }
    let choices = &p["availableDecisions"];
    if matches!(method, COMMAND | EDIT) && !choices.is_null() && !offers(p, "accept") {
        return None;
    }
    // The user knows the folder, so its name may look sensitive.
    let path = &p["cwd"];
    if !path.is_null() {
        readable(path.as_str()?, MAX_TEXT)?;
    }
    let mut view = json!({"command":null,"path":path});
    match method {
        PERMISSIONS => {
            view["kind"] = "permissions".into();
            view["command"] = scope(&p["permissions"])?.into();
            if named(&p["permissions"]) {
                view["session"] = for_chat("This access stays on for later messages.");
            } else {
                reason.push("For this turn only.".into());
            }
        }
        EDIT => {
            only(
                p,
                "threadId turnId itemId startedAtMs environmentId cwd reason grantRoot availableDecisions",
            )?;
            if !p["environmentId"].is_null()
                || !["threadId", "turnId", "itemId"]
                    .into_iter()
                    .all(|k| p[k].as_str().is_some_and(identifier))
                || !(message["id"].is_i64() || message["id"].as_str().is_some_and(identifier))
            {
                return None;
            }
            view["kind"] = "edit".into();
            view["command"] = changes?.0.as_str().into();
            // Codex takes a session answer for any file request and usually sends no list.
            if choices.is_null() || offers(p, "acceptForSession") {
                view["session"] =
                    for_chat("Codex can change these same files again without asking.");
            }
        }
        "applyPatchApproval" => {
            let files = p["fileChanges"].as_object()?;
            view["kind"] = "edit".into();
            view["command"] = file_command(files.iter().map(|(k, v)| (k.as_str(), v)))?.into();
        }
        "execCommandApproval" => {
            let args = p["command"].as_array()?;
            if args.is_empty() || args.iter().any(|a| !a.is_string()) {
                return None;
            }
            view["kind"] = "command".into();
            view["command"] = display_text(&p["command"].to_string(), false, run)?.into();
        }
        COMMAND => {
            let kind = p.get("kind").map_or(Some("command"), Value::as_str)?;
            match kind {
                "humanCommand" => reason.push("Requires your approval.".into()),
                "writeStdin" => reason.push("Send input to a running terminal.".into()),
                "command" => (),
                _ => return None,
            }
            let network = &p["networkApprovalContext"];
            let mut covers =
                "Codex can run this exact command here again without asking.".to_owned();
            if !network.is_null() {
                let host = text(network["host"].as_str()?)?;
                let protocol = network["protocol"].as_str()?;
                if !matches!(protocol, "http" | "https" | "socks5Tcp" | "socks5Udp") {
                    return None;
                }
                reason.push(format!("Network access to {host} ({protocol})"));
                covers = format!("Any command can reach {host} ({protocol}) without asking.");
            }
            if !p["additionalPermissions"].is_null() {
                reason.push(scope(&p["additionalPermissions"])?);
            }
            if kind == "writeStdin" {
                let input = p["command"].as_str()?;
                view["command"] = text(&json!(input).to_string())?.into();
            } else if !p["command"].is_null() {
                view["command"] = display_text(p["command"].as_str()?, true, run)?.into();
            } else if network.is_null() || kind != "command" {
                return None;
            }
            view["kind"] = "command".into();
            view["commandKind"] = kind.into();
            // Extra access, terminal input and human-only commands need a fresh look each time.
            let script = p["command"]
                .as_str()
                .is_some_and(|s| s.len() > MAX_TEXT || s.contains(['\n', '\t']));
            if script {
                view["note"] = "Approval applies to this request only.".into();
            }
            if !script && kind == "command" && p["additionalPermissions"].is_null() {
                if offers(p, "acceptForSession") {
                    view["session"] = for_chat(&covers);
                }
                if network.is_null() {
                    view["batch"] = batch(p);
                }
            }
            // The other choices are objects that write a rule to disk.
            if !script
                && choices
                    .as_array()
                    .is_some_and(|all| all.iter().any(Value::is_object))
            {
                view["note"] = "Codex can also save a lasting rule. Heldout leaves that out because a rule can match more than this and Heldout cannot undo it.".into();
            }
        }
        _ => return None,
    }
    if matches!(method, COMMAND | EDIT) && stops(p) {
        view["stops"] = true.into();
    }
    view["reason"] = reason.join("\n").into();
    Some(view)
}

fn content(schema: &Value, fields: &Value, answers: &HashMap<String, String>) -> Option<Value> {
    let mut out = json!({});
    for field in fields.as_array()? {
        let id = field["id"].as_str()?;
        let Some(answer) = answers.get(id).filter(|s| !s.is_empty()) else {
            if field["required"] == true {
                return None;
            }
            continue;
        };
        let s = text(answer)?;
        let options = field["options"].as_array()?;
        if persistent(s) || !options.is_empty() && !options.iter().any(|v| v == s) {
            return None;
        }
        let prop = &schema["properties"][id];
        out[id] = match field["type"].as_str()? {
            "string" => {
                let n = s.chars().count() as u64;
                let min = prop.get("minLength").map_or(Some(0), Value::as_u64)?;
                let max = prop
                    .get("maxLength")
                    .map_or(Some(u64::MAX), Value::as_u64)?;
                if !(min..=max).contains(&n) {
                    return None;
                }
                s.into()
            }
            "boolean" => s.parse::<bool>().ok()?.into(),
            "integer" | "number" => {
                let n: serde_json::Number = s.parse().ok()?;
                let value = n.as_f64()?;
                let min = prop.get("minimum").map_or(Some(f64::MIN), Value::as_f64)?;
                let max = prop.get("maximum").map_or(Some(f64::MAX), Value::as_f64)?;
                if !(min..=max).contains(&value)
                    || field["type"] == "integer" && !n.is_i64() && !n.is_u64()
                {
                    return None;
                }
                n.into()
            }
            _ => return None,
        };
    }
    Some(out)
}

/// Return just the JSON-RPC result. The caller owns the request ID and consumes it once.
pub(super) fn decide(
    message: &Value,
    changes: Option<&Changes>,
    allow: bool,
    answers: &HashMap<String, String>,
    run: &str,
) -> Value {
    let choice = if allow { "once" } else { "deny" };
    decide_choice(message, changes, choice, answers, run)
}

/// Take "once", "session" or "deny". Any other word declines, and so does a session choice
/// that this request does not offer.
pub(super) fn decide_choice(
    message: &Value,
    changes: Option<&Changes>,
    choice: &str,
    answers: &HashMap<String, String>,
    run: &str,
) -> Value {
    let p = &message["params"];
    let session = choice == "session";
    let view = (session || choice == "once")
        .then(|| prompt(message, changes, run))
        .flatten()
        .filter(|view| !session || view["session"].is_string());
    match message["method"].as_str() {
        Some(PERMISSIONS) => {
            let mut permissions = json!({});
            if view.is_some() {
                for key in ["network", "fileSystem"] {
                    if !p["permissions"][key].is_null() {
                        permissions[key] = p["permissions"][key].clone();
                    }
                }
            }
            let scope = if session && view.is_some() {
                "session"
            } else {
                "turn"
            };
            json!({"permissions":permissions,"scope":scope})
        }
        Some(MCP) => {
            let reply = view.and_then(|v| {
                if v["mode"] == "url" {
                    Some(Value::Null)
                } else {
                    content(&p["requestedSchema"], &v["fields"], answers)
                }
            });
            json!({"action":if reply.is_some() {"accept"} else {"decline"},"content":reply,"_meta":null})
        }
        Some(COMMAND | EDIT) => {
            let decision = match view {
                Some(_) if session => "acceptForSession",
                Some(_) => "accept",
                None if stops(p) => "cancel",
                None => "decline",
            };
            json!({"decision":decision})
        }
        Some("execCommandApproval" | "applyPatchApproval") => {
            if view.is_some() {
                json!({"decision":"approved"})
            } else {
                json!({"decision":{"denied":{"rejection":"Declined by Heldout"}}})
            }
        }
        _ => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUN: &str = "r6c1e0a94b7d24f5f8a3b9d1c2e7f6054";

    fn prompt(msg: &Value, changes: Option<&Changes>) -> Option<Value> {
        super::prompt(msg, changes, RUN)
    }

    fn reply(msg: &Value, allow: bool) -> Value {
        decide(msg, None, allow, &HashMap::new())
    }

    fn decide(
        msg: &Value,
        changes: Option<&Changes>,
        allow: bool,
        answers: &HashMap<String, String>,
    ) -> Value {
        super::decide(msg, changes, allow, answers, RUN)
    }

    fn choose(msg: &Value, choice: &str) -> Value {
        decide_choice(msg, None, choice, &HashMap::new(), RUN)
    }

    fn says(view: &Value, key: &str, words: &str) -> bool {
        view[key].as_str().is_some_and(|s| s.contains(words))
    }

    #[test]
    fn multiline_commands_are_reviewed_in_full_and_only_once() {
        let mut msg = json!({"id":7,"method":COMMAND,"params":{"cwd":"/demo",
            "availableDecisions":["accept","acceptForSession","cancel"]}});
        for command in [
            "gh pr create --title 'Release' --body '## Checks\n\n- macOS\n- Linux\n'".to_owned(),
            "printf 'one'\n\tprintf 'two'".into(),
            "echo ok\n".repeat(700),
        ] {
            msg["params"]["command"] = json!(command);
            let view = prompt(&msg, None).unwrap();
            assert_eq!(view["command"], command);
            assert!(view["batch"].is_null() && view["session"].is_null());
            assert_eq!(choose(&msg, "once")["decision"], "accept");
            assert_eq!(choose(&msg, "session")["decision"], "cancel");
        }
        for command in [
            "ls\ncat secret".to_string(),
            "echo pass\nword=bad".into(),
            "ls\rhidden".into(),
            "tail\n\u{202e}abc".into(),
            "ls\n\u{1b}[2J".into(),
            "ls\n\u{2060}foo".into(),
            "ls\n".repeat(MAX_COMMAND / 3 + 1),
        ] {
            msg["params"]["command"] = json!(command);
            assert!(prompt(&msg, None).is_none());
            assert_eq!(choose(&msg, "once")["decision"], "cancel");
            assert!(!decline_reason(&msg, false, RUN).contains(&command));
        }
        msg["params"]["command"] = json!("ls\npwd");
        msg["params"]["cwd"] = json!("/demo\nelsewhere");
        assert!(prompt(&msg, None).is_none());
    }

    /// Text passes in any language, and so does U+FE0F right after an emoji, where it changes how that is
    /// drawn. A joiner or another variation selector does not, also where it belongs to the text, because
    /// a command without it can look the same.
    #[test]
    fn an_approval_shows_every_character_of_what_it_allows() {
        let ask = |key: &str, text: &str| {
            let mut msg = json!({"id":1,"method":COMMAND,"params":{"command":"ls","cwd":"/work"}});
            msg["params"][key] = text.into();
            prompt(&msg, None)
        };
        for name in [
            "Größe naïve cafe\u{301}",
            "отчёт Ελλάδα",
            "日本語のメモ、中文",
            "한국어",
            "ملف עברית",
            "हिन्दी ไทย",
            "🧭 👍🏽 🇩🇪 ❤",
            "❤\u{fe0f}",
            "⚠\u{fe0f} fix ✔\u{fe0f}❤\u{fe0f}",
        ] {
            let command = format!("cat '{name}.txt'");
            assert_eq!(ask("command", &command).expect(name)["command"], command);
            let path = format!("/work/{name}");
            assert_eq!(ask("cwd", &path).expect(name)["path"], path);
            assert_eq!(ask("reason", name).expect(name)["reason"], name);
            assert_eq!(file_name(name), Some(name));
        }
        for name in [
            "a\u{fe0f}",
            "1\u{fe0f}",
            "#\u{fe0f}",
            "*\u{fe0f}",
            "a \u{fe0f}b",
            "\u{fe0f}a",
            "❤\u{fe0f}\u{fe0f}",
            "❤\u{fe0e}",
            "❤\u{fe0f}\u{200d}🔥",
            "👩\u{200d}💻",
            "می\u{200c}خواهم",
            "日本\u{3000}語",
        ] {
            assert!(
                ask("command", &format!("cat '{name}'")).is_none(),
                "{name:?}"
            );
            for key in ["command", "cwd", "reason"] {
                assert!(ask(key, name).is_none(), "{key} {name:?}");
            }
            assert!(file_name(name).is_none(), "{name:?}");
        }
        let unseen = r"[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\x{2800}\x{FFF9}-\x{FFFB}&&[^ ]]";
        let unseen = Regex::new(unseen).unwrap();
        let unseen = |c: &char| unseen.is_match(c.encode_utf8(&mut [0; 4]));
        let mut count = 0;
        for c in (char::MIN..=char::MAX).filter(unseen) {
            count += 1;
            let text = format!("a{c}b");
            let shown = ask("command", &text).is_some();
            assert_eq!(shown, matches!(c, '\n' | '\t'), "{c:?}");
            assert!(ask("cwd", &text).is_none(), "{c:?}");
            assert!(ask("reason", &text).is_none(), "{c:?}");
            assert!(file_name(&text).is_none(), "{c:?}");
        }
        assert!(count > 4000, "{count}");
    }

    #[test]
    fn only_this_run_and_pages_on_this_computer_pass_as_harmless() {
        let other = RUN.replace("r6", "r7");
        let shown = [
            format!("cd /work/runs/{RUN}/w3 && git log -1"),
            format!("git diff main...heldout/{RUN}/w3"),
            format!("git diff main...heldout-agents/{RUN}/w3"),
            format!("cd /runs/{RUN}/w3 && curl -s http://localhost:4173/docs?page=2#top"),
            "open http://localhost".into(),
            "open http://localhost:3000".into(),
            "curl http://127.0.0.1:8080/a/b.html".into(),
            "curl -g http://[::1]:5173/".into(),
            "curl http://localhost:3000?page=2".into(),
            "curl http://localhost:5173/@vite/client".into(),
            "curl http://localhost:3000; curl http://127.0.0.1:3001".into(),
            "curl http://localhost:3000\necho done".into(),
            "bash -lc 'curl http://localhost:3000 -s'".into(),
            "bash -lc 'URL=http://localhost:3000 npm test'".into(),
            "bash -lc 'curl \"http://localhost:3000\" -s'".into(),
            "bash -lc \"curl \\\"http://localhost:3000\\\" -s\"".into(),
            "curl -H \"a: b\" http://localhost:3000 -s".into(),
            "/bin/zsh -lc 'curl \"http://localhost:3000\"'".into(),
            "/bin/zsh -lc \"curl \\\"http://localhost:3000\\\"\"".into(),
            "node -e \"fetch('http://localhost:3000')\"".into(),
            "URL=http://localhost:3000 npm test".into(),
        ];
        let refused = [
            // Another run, or more than the ID of this one.
            format!("cd /runs/{other}/w3"),
            format!("cd /runs/{RUN}0/w3"),
            format!("cd /runs/x{RUN}/w3"),
            format!("cd /runs/{}/w3", RUN.to_uppercase()),
            format!("cd /runs/{RUN}/w3 && echo {}", "a1".repeat(16)),
            format!("cd /runs/{RUN}/w3 && cat token"),
            format!("cd /runs/{RUN}/w3 && curl http://example.com"),
            // Another host or scheme.
            "curl http://example.com".into(),
            "curl http://localhost.example.com".into(),
            "curl http://localhost-example.com".into(),
            "curl http://localhostexample.com".into(),
            "curl http://127.0.0.1.example.com".into(),
            "curl http://127.0.0.10".into(),
            "curl http://127.1".into(),
            "curl http://0.0.0.0:3000".into(),
            "curl http://192.168.1.2:3000".into(),
            "curl http://[::1].example.com".into(),
            "curl http://[::2]".into(),
            "curl https://localhost:3000".into(),
            "curl https://127.0.0.1".into(),
            "curl ftp://localhost".into(),
            "psql postgres://localhost/db".into(),
            "git clone git+http://localhost/a".into(),
            "curl xhttp://localhost".into(),
            // A user, or a port that is none.
            "curl http://127.0.0.1@example.com".into(),
            "curl http://localhost:80@example.com".into(),
            "curl http://localhost:pw@example.com".into(),
            "curl http://me@localhost:3000".into(),
            "curl http://me:pw@localhost:3000".into(),
            "curl http://localhost:".into(),
            "curl http://localhost:$PORT".into(),
            "curl http://localhost:99999".into(),
            // What a shell or a browser would join to the host.
            "curl http://localhost\".example.com\"".into(),
            "curl 'http://localhost'@example.com".into(),
            "curl 'http://localhost;@example.com'".into(),
            "curl http://localhost$HOST".into(),
            "curl http://localhost$(cat host)".into(),
            "curl http://localhost`cat host`/".into(),
            "curl http://localhost{,.example.com}".into(),
            "curl http://localhost\\@example.com".into(),
            "curl http://localhost\\\n.example.com".into(),
            "open 'http://localhost\n@example.com'".into(),
            "curl http://localhost\u{a0}.example.com".into(),
            // A space in quotes stays in the address, where it can belong to a user.
            "open \"http://localhost @example.com\"".into(),
            "open 'http://localhost:3000 @example.com/x'".into(),
            "node -e \"fetch(`http://localhost @example.com`)\"".into(),
            "node -e 'fetch(\"http://localhost @example.com\")'".into(),
            "curl \"http://localhost:3000 \"@example.com".into(),
            "open \" http://localhost @example.com\"".into(),
            "open \"--app=http://localhost @example.com\"".into(),
            "open \"http://localhost\\\" @example.com\"".into(),
            "open \"http://localhost\"\" @example.com\"".into(),
            "open \"http://localhost\"' @example.com'".into(),
            "open http://localhost' @example.com'".into(),
            // Sensitive words and long ones inside an allowed address.
            "curl http://localhost:3000/?token=1".into(),
            "curl http://localhost:3000/password".into(),
            format!("curl http://localhost:3000/{}", "a1".repeat(16)),
            // An allowed address next to a refused one.
            "curl http://localhost:3000 https://example.com".into(),
            "curl https://example.com http://localhost:3000".into(),
            "curl http://localhost:3000/https://example.com".into(),
            "curl http://localhost:3000 http://localhost.example.com".into(),
        ];
        let ask = |key: &str, value: &str| {
            let mut msg = json!({"id":1,"method":COMMAND,"params":{"command":"ls","cwd":"/work"}});
            msg["params"][key] = value.into();
            msg
        };
        for command in &shown {
            let view = prompt(&ask("command", command), None).expect(command);
            assert_eq!(view["command"], *command);
        }
        for command in &refused {
            let msg = ask("command", command);
            assert!(prompt(&msg, None).is_none(), "{command}");
            assert_eq!(reply(&msg, true)["decision"], "decline", "{command}");
            assert!(decline_reason(&msg, false, RUN).contains("potentially sensitive"));
        }
        // A folder can have any name that is shown in full. What is not a folder stays strict.
        let folder = format!("/runs/{RUN}/w3");
        let other = format!("/runs/{other}/w3");
        let long = format!("/{}", "a/".repeat(MAX_TEXT / 2));
        for (folder, shown) in [
            (&*folder, true),
            (&*other, true),
            ("/work/token-service", true),
            (&long[..MAX_TEXT], true),
            (&*long, false),
            ("/work/\u{202e}secivres", false),
            ("/work\n/app", false),
            (" ", false),
        ] {
            let msg = ask("cwd", folder);
            let view = prompt(&msg, None);
            assert_eq!(view.is_some(), shown, "{folder}");
            assert!(view.is_none_or(|view| view["path"] == folder));
            let decision = if shown { "accept" } else { "decline" };
            assert_eq!(reply(&msg, true)["decision"], decision, "{folder}");
            let file = format!("{folder}/a.rs");
            let files = json!([{"path":file,"kind":{"type":"update"}}]);
            let fits = shown && file.len() <= MAX_TEXT - "update ".len();
            assert_eq!(changes(&files).is_some(), fits, "{file}");
        }
        let why = |url: &str| ask("reason", &format!("Do you want to open {url}?"));
        assert!(prompt(&why("http://localhost:3000"), None).is_some());
        assert!(prompt(&why("https://example.com"), None).is_none());
        let mut typed = ask("command", "curl http://localhost:3000/");
        typed["params"]["kind"] = "writeStdin".into();
        assert!(prompt(&typed, None).is_none());
        let read =
            json!({"method":PERMISSIONS,"params":{"permissions":{"fileSystem":{"read":[folder]}}}});
        assert!(prompt(&read, None).is_none());
    }

    #[test]
    fn a_session_command_must_be_offered_and_says_what_it_covers() {
        let mut msg = json!({"id":1,"method":COMMAND,"params":{"command":"cargo test","cwd":"/work",
            "availableDecisions":["accept","acceptForSession",
                {"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["cargo"]}},"cancel"]}});
        let view = prompt(&msg, None).unwrap();
        assert!(says(&view, "session", "exact command here"));
        assert!(says(&view, "session", "until the Codex process exits"));
        assert!(says(&view, "note", "cannot undo"));
        assert_eq!(view["stops"], true);
        for (choice, decision) in [
            ("once", "accept"),
            ("session", "acceptForSession"),
            ("deny", "cancel"),
            ("always", "cancel"),
            ("acceptForSession", "cancel"),
            ("", "cancel"),
        ] {
            assert_eq!(
                choose(&msg, choice),
                json!({"decision":decision}),
                "{choice}"
            );
        }
        for (key, value) in [
            ("availableDecisions", json!(["accept", "cancel"])),
            ("availableDecisions", Value::Null),
            ("additionalPermissions", json!({"network":{"enabled":true}})),
            ("kind", json!("humanCommand")),
            ("kind", json!("writeStdin")),
        ] {
            let mut once = msg.clone();
            once["params"][key] = value;
            assert!(prompt(&once, None).unwrap()["session"].is_null(), "{once}");
            assert_eq!(choose(&once, "once")["decision"], "accept");
            assert_eq!(choose(&once, "session"), reply(&once, false));
        }
        msg["params"]["networkApprovalContext"] = json!({"protocol":"https","host":"example.org"});
        let view = prompt(&msg, None).unwrap();
        assert!(says(
            &view,
            "session",
            "Any command can reach example.org (https)"
        ));
        assert_eq!(choose(&msg, "session")["decision"], "acceptForSession");
    }

    #[test]
    fn a_session_profile_must_name_every_path_it_opens() {
        let ask = |permissions: Value| json!({"id":1,"method":PERMISSIONS,"params":{"cwd":"/work","permissions":permissions}});
        let entry = |path: Value| json!({"fileSystem":{"entries":[{"path":path,"access":"read"}]}});
        let deny = json!({"permissions":{},"scope":"turn"});
        for wide in [
            json!({"network":{"enabled":true}}),
            json!({"network":{"enabled":true},"fileSystem":{"read":["/work/a"]}}),
            json!({"fileSystem":{"read":["/work/a"],"write":["/"]}}),
            json!({"fileSystem":{"read":["/work/.."]}}),
            json!({"fileSystem":{"read":["work"]}}),
            entry(json!({"type":"path","path":"/"})),
            entry(json!({"type":"special","value":{"kind":"root"}})),
            entry(json!({"type":"glob_pattern","pattern":"/work/*"})),
        ] {
            let msg = ask(wide.clone());
            let view = prompt(&msg, None).unwrap();
            assert!(view["session"].is_null(), "{wide}");
            assert!(says(&view, "reason", "For this turn only."));
            assert_eq!(choose(&msg, "session"), deny);
            assert_eq!(
                choose(&msg, "once"),
                json!({"permissions":wide,"scope":"turn"})
            );
        }
    }

    #[test]
    fn a_tool_is_never_remembered_and_its_metadata_stays_here() {
        let mut msg = form();
        for (meta, words) in [
            (
                json!({"persist":["session","always"],"tool_params":{"code":"hidden"}}),
                "later actions you have not seen",
            ),
            (
                json!({"persist":"always","codex_conversation_grant":true,"code":"hidden"}),
                "may not ask again",
            ),
        ] {
            msg["params"]["_meta"] = meta;
            let view = prompt(&msg, None).unwrap();
            assert!(view["session"].is_null() && !view.to_string().contains("hidden"));
            assert!(says(&view, "note", words), "{view}");
            assert_eq!(choose(&msg, "session"), reply(&msg, false));
            assert_eq!(
                choose(&msg, "once"),
                json!({"action":"accept","content":{},"_meta":null})
            );
        }
    }

    #[test]
    fn only_requests_that_match_in_full_share_a_batch() {
        let batch = |msg: &Value| prompt(msg, None).unwrap()["batch"].clone();
        let mut tool = form();
        tool["params"]["_meta"] = json!({"tool_params":{"x":1}});
        let first = batch(&tool);
        assert!(first.is_string());
        tool["id"] = "another".into();
        assert_eq!(batch(&tool), first);
        // The two prompts read the same. Only the hidden argument differs.
        tool["params"]["_meta"]["tool_params"]["x"] = json!(2);
        assert!(batch(&tool).is_string());
        assert_ne!(batch(&tool), first);
        tool["params"]["_meta"] = json!({"codex_sensitive_action":true});
        assert!(batch(&tool).is_null());
        tool["params"]["_meta"] = Value::Null;
        assert!(batch(&tool).is_string());
        tool["params"]["requestedSchema"]["properties"]["app"] = json!({"type":"string"});
        assert!(batch(&tool).is_null());

        let run = |id: &str, cwd: &str| {
            json!({"id":id,"method":COMMAND,"params":{
            "itemId":id,"approvalId":id,"startedAtMs":id.len(),"command":"ls","cwd":cwd}})
        };
        let first = batch(&run("a", "/work"));
        assert!(first.is_string());
        assert_eq!(batch(&run("other", "/work")), first);
        assert_ne!(batch(&run("a", "/elsewhere")), first);
        for (key, value) in [
            (
                "networkApprovalContext",
                json!({"protocol":"https","host":"example.org"}),
            ),
            ("additionalPermissions", json!({"network":{"enabled":true}})),
            ("kind", json!("humanCommand")),
            ("kind", json!("writeStdin")),
        ] {
            let mut alone = run("a", "/work");
            alone["params"][key] = value;
            assert!(batch(&alone).is_null(), "{alone}");
        }
    }

    #[test]
    fn grants_exactly_the_displayed_profile() {
        let fs = json!({"read":["/one"],"write":null,"entries":[
            {"path":{"type":"path","path":"/two"},"access":"write"},
            {"path":{"type":"glob_pattern","pattern":"/two/*"},"access":"deny"}]});
        let mut msg = json!({"id":7,"method":PERMISSIONS,"params":{"cwd":"/work",
            "permissions":{"fileSystem":fs,"network":null}}});
        let view = prompt(&msg, None).unwrap();
        assert_eq!(view["command"], "read /one\nwrite /two\ndeny glob /two/*");
        assert_eq!(
            reply(&msg, true),
            json!({"permissions":{"fileSystem":fs},"scope":"turn"})
        );
        assert!(says(&view, "session", "stays on for later messages"));
        assert_eq!(
            choose(&msg, "session"),
            json!({"permissions":{"fileSystem":fs},"scope":"session"})
        );
        let deny = json!({"permissions":{},"scope":"turn"});
        assert_eq!(reply(&msg, false), deny);
        msg["params"]["permissions"]["fileSystem"]["hidden"] = true.into();
        assert!(prompt(&msg, None).is_none());
        assert_eq!(reply(&msg, true), deny);
        assert_eq!(choose(&msg, "session"), deny);
    }

    fn form() -> Value {
        json!({"id":"internal","method":MCP,"params":{"serverName":"computer-use","mode":"form",
            "message":"Control Preview?","_meta":{"private":"hidden"},"requestedSchema":{
            "type":"object","properties":{}}}})
    }

    #[test]
    fn approval_only_forms_do_not_reflect_metadata() {
        let mut msg = form();
        for mode in ["form", "openai/form", "openaiForm"] {
            msg["params"]["mode"] = mode.into();
            let view = prompt(&msg, None).unwrap();
            assert_eq!(
                view,
                json!({"kind":"mcp","mode":mode,"command":"computer-use",
                "reason":"Control Preview?","path":null,"fields":[]})
            );
            assert_eq!(
                reply(&msg, true),
                json!({"action":"accept","content":{},"_meta":null})
            );
            assert_eq!(
                reply(&msg, false),
                json!({"action":"decline","content":null,"_meta":null})
            );
        }
    }

    #[test]
    fn only_declared_valid_answers_are_sent() {
        let mut msg = form();
        msg["params"]["requestedSchema"] = json!({"type":"object","required":["count","app"],
            "properties":{"count":{"type":"integer","minimum":1,"maximum":4},
                "app":{"type":"string","oneOf":[{"const":"Preview","title":"View"}]},
                "note":{"type":"string","default":"hidden"},"focus":{"type":"boolean"}}});
        assert!(!prompt(&msg, None).unwrap().to_string().contains("hidden"));
        assert_eq!(reply(&msg, true)["action"], "decline");
        let mut answers = HashMap::from([
            ("count".into(), "2".into()),
            ("app".into(), "Preview".into()),
            ("focus".into(), "false".into()),
            ("extra".into(), "ignored".into()),
        ]);
        assert_eq!(
            decide(&msg, None, true, &answers)["content"],
            json!({"app":"Preview","count":2,"focus":false})
        );
        assert_eq!(decide(&msg, None, false, &answers)["action"], "decline");
        for (key, bad) in [
            ("app", "Other"),
            ("count", "1.5"),
            ("count", "5"),
            ("focus", "yes"),
        ] {
            let old = answers.insert(key.into(), bad.into()).unwrap();
            assert_eq!(decide(&msg, None, true, &answers)["action"], "decline");
            answers.insert(key.into(), old);
        }
    }

    #[test]
    fn declines_sensitive_or_unsupported_elicitations() {
        let mut msg = form();
        for prop in [
            json!({"type":"string","title":"API key"}),
            json!({"type":"object"}),
            json!({"type":"string","writeOnly":true}),
            json!({"type":"string","format":"password"}),
        ] {
            msg["params"]["requestedSchema"]["properties"]["input"] = prop;
            assert!(prompt(&msg, None).is_none());
            assert_eq!(reply(&msg, true)["action"], "decline");
        }
        msg["params"]["mode"] = "openai/userVerification".into();
        msg["params"]["challenge"] = "hidden".into();
        assert!(prompt(&msg, None).is_none());
        assert_eq!(reply(&msg, true)["action"], "decline");
    }

    #[test]
    fn url_consent_is_origin_only() {
        let mut msg = form();
        msg["params"]["mode"] = "url".into();
        msg["params"]["message"] = "hidden".into();
        msg["params"]["url"] = "https://example.org:8443/hidden?code=hidden#hidden".into();
        let view = prompt(&msg, None).unwrap();
        assert_eq!(view["path"], "https://example.org:8443");
        assert!(!view.to_string().contains("hidden"));
        assert_eq!(
            reply(&msg, true),
            json!({"action":"accept","content":null,"_meta":null})
        );
        for bad in [
            "https://user:pass@example.org/",
            "javascript:bad()",
            "http://example.org",
        ] {
            msg["params"]["url"] = bad.into();
            assert!(prompt(&msg, None).is_none());
            assert_eq!(reply(&msg, true)["action"], "decline");
        }
    }

    #[test]
    fn human_commands_require_an_available_one_time_decision() {
        let mut msg = json!({"method":COMMAND,"params":{"kind":"humanCommand","command":"ls",
            "additionalPermissions":{"network":{"enabled":true},"fileSystem":null},
            "availableDecisions":["accept","acceptForSession","decline"]}});
        assert!(
            prompt(&msg, None).unwrap()["reason"]
                .as_str()
                .unwrap()
                .contains("Network access")
        );
        assert_eq!(reply(&msg, true), json!({"decision":"accept"}));
        assert_eq!(reply(&msg, false), json!({"decision":"decline"}));
        msg["params"]["availableDecisions"] = json!(["acceptForSession", "cancel"]);
        assert!(prompt(&msg, None).is_none());
        assert_eq!(reply(&msg, true), json!({"decision":"cancel"}));
    }

    #[test]
    fn no_session_choices_or_freeform_overrides() {
        let mut msg = form();
        msg["params"]["requestedSchema"]["properties"]["choice"] =
            json!({"type":"string","enum":["once","acceptForSession","always"]});
        assert_eq!(
            prompt(&msg, None).unwrap()["fields"][0]["options"],
            json!(["once"])
        );
        for value in ["acceptForSession", "always", "other"] {
            let answers = HashMap::from([("choice".into(), value.into())]);
            assert_eq!(decide(&msg, None, true, &answers)["action"], "decline");
        }
    }

    #[test]
    fn file_approval_needs_a_complete_one_time_scope() {
        let files = changes(&json!([
            {"path":"new file","kind":{"type":"add"},"diff":"hidden"},
            {"path":"/work/a","kind":{"type":"update","move_path":"/work/b"},"diff":"hidden"},
            {"path":"old","kind":{"type":"delete"}}
        ]))
        .unwrap();
        let mut msg = json!({"id":"internal","method":EDIT,"params":{
            "threadId":"thread","turnId":"turn","itemId":"item","cwd":"/work",
            "reason":"Update the app","grantRoot":null}});
        assert!(prompt(&msg, None).is_none());
        assert_eq!(reply(&msg, true)["decision"], "decline");
        assert_eq!(
            prompt(&msg, Some(&files)).unwrap(),
            json!({"kind":"edit","path":"/work","reason":"Update the app",
                "command":"add new file\nupdate /work/a\nmove to /work/b\ndelete old",
                "session":for_chat("Codex can change these same files again without asking.")})
        );
        let vote = |msg: &Value, allow| decide(msg, Some(&files), allow, &HashMap::new());
        let session =
            |msg: &Value| decide_choice(msg, Some(&files), "session", &HashMap::new(), RUN);
        assert_eq!(vote(&msg, true), json!({"decision":"accept"}));
        assert_eq!(vote(&msg, false), json!({"decision":"decline"}));
        assert_eq!(session(&msg), json!({"decision":"acceptForSession"}));
        assert_eq!(choose(&msg, "session"), json!({"decision":"decline"}));
        for (key, value) in [
            ("grantRoot", json!("/work")),
            ("itemId", json!("")),
            ("changes", json!([])),
            ("additionalPermissions", json!({"network":{"enabled":true}})),
            ("reason", json!("hidden\nscope")),
        ] {
            let mut invalid = msg.clone();
            invalid["params"][key] = value;
            assert!(prompt(&invalid, Some(&files)).is_none());
            assert_eq!(vote(&invalid, true)["decision"], "decline");
            assert_eq!(session(&invalid)["decision"], "decline");
        }
        msg["params"]["availableDecisions"] = json!(["accept", "decline", "cancel"]);
        assert!(prompt(&msg, Some(&files)).unwrap()["stops"].is_null());
        assert_eq!(vote(&msg, true)["decision"], "accept");
        assert_eq!(session(&msg)["decision"], "decline");
        msg["params"]["availableDecisions"] = json!(["acceptForSession", "cancel"]);
        assert_eq!(vote(&msg, true)["decision"], "cancel");
        assert_eq!(session(&msg)["decision"], "cancel");
    }

    #[test]
    fn one_bad_change_declines_the_whole_patch() {
        let first = json!({"path":"a","kind":{"type":"add"}});
        assert!(changes(&json!([])).is_none());
        for bad in [
            json!({"path":"b"}),
            json!({"kind":{"type":"update"}}),
            json!({"path":"b","kind":{"type":"copy"}}),
            json!({"path":"b","kind":{"type":"delete","movePath":"c"}}),
            json!({"path":"b","kind":{"type":"update","move_path":false}}),
            json!({"path":"b","kind":{"type":"update","movePath":"c","move_path":"d"}}),
            json!({"path":"b","kind":{"type":"update","movePath":"a"}}),
            json!({"path":"b","kind":{"type":"update","movePath":"../outside"}}),
            json!({"path":"a","kind":{"type":"delete"}}),
            json!({"path":"b\nadd c","kind":{"type":"add"}}),
            json!({"path":"b\u{202e}","kind":{"type":"add"}}),
            json!({"path":"api-key","kind":{"type":"add"}}),
            json!({"path":"b","kind":{"type":"update","other":"c"}}),
        ] {
            assert!(changes(&json!([first, bad])).is_none(), "{bad}");
        }
        let mut files: Vec<_> = (0..32)
            .map(|i| json!({"path":format!("file-{i}"),"kind":{"type":"add"}}))
            .collect();
        assert!(changes(&json!(files)).is_some());
        files.push(first);
        assert!(changes(&json!(files)).is_none());
        files.pop();
        files[0]["path"] = "long-".repeat(800).into();
        assert!(changes(&json!(files)).is_none());
    }

    #[test]
    fn other_approvals_use_their_own_decision_types() {
        let stdin = json!({"method":COMMAND,"params":{"kind":"writeStdin","command":"yes\n"}});
        assert_eq!(prompt(&stdin, None).unwrap()["command"], r#""yes\n""#);
        let network = json!({"method":COMMAND,"params":{"networkApprovalContext":{
            "protocol":"https","host":"example.org"}}});
        assert!(
            prompt(&network, None).unwrap()["reason"]
                .as_str()
                .unwrap()
                .contains("example.org")
        );
        let patch = json!({"method":"applyPatchApproval","params":{"fileChanges":{
            "a":{"type":"update","move_path":"b","unified_diff":"hidden"}}}});
        assert_eq!(
            prompt(&patch, None).unwrap()["command"],
            "update a\nmove to b"
        );
        for msg in [
            json!({"method":"execCommandApproval","params":{"command":["ls","-l"]}}),
            patch,
        ] {
            assert!(!prompt(&msg, None).unwrap().to_string().contains("hidden"));
            assert_eq!(reply(&msg, true)["decision"], "approved");
            assert!(reply(&msg, false)["decision"]["denied"].is_object());
            assert_eq!(choose(&msg, "session"), reply(&msg, false));
        }
    }
}
