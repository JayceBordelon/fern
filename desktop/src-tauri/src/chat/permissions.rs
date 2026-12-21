//! Only display fields cross the webview boundary. Recheck the pending request on reply.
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
    display_text(s, false)
}

// Only a command has a dedicated preformatted surface. A newline in a path,
// reason or form label could impersonate another part of the request.
fn display_text(s: &str, command: bool) -> Option<&str> {
    let limit = if command { MAX_COMMAND } else { MAX_TEXT };
    if s.len() > limit || (command && s.split('\n').any(|line| line.len() > MAX_TEXT)) {
        return None;
    }
    if s.trim().is_empty() || s.chars().any(|c| {
        (c.is_control() && !(command && matches!(c, '\n' | '\t')))
            || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
    }) {
        return None;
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
            .any(|part| matches!(part, "pin" | "otp") || part.len() >= 32)
        || ["sk-", "ghp_", "github_pat_", "://", "-----begin"]
            .iter()
            .any(|word| lower.contains(word))
    {
        return None;
    }
    Some(s)
}

pub(super) fn decline_reason(message: &Value, duplicate: bool) -> &'static str {
    if duplicate {
        return "The client reused a pending request ID. Fern declined both requests to avoid answering the wrong one.";
    }
    let p = &message["params"];
    if message["method"] == COMMAND
        && let Some(command) = p["command"].as_str()
    {
        if command.len() > MAX_COMMAND {
            return "Fern declined a command over 64 KiB. Split it into smaller steps or review it in Codex.";
        }
        if command.split('\n').any(|line| line.len() > MAX_TEXT) {
            return "Fern declined a command with a line over 4 KiB. Split it into smaller steps or review it in Codex.";
        }
        if display_text(command, true).is_none() {
            return "Fern declined a command with potentially sensitive or hidden text. Review it in Codex.";
        }
    }
    "Fern could not verify the full scope of this request and declined it. Review it in the interactive client."
}

fn only(v: &Value, keys: &str) -> Option<()> {
    v.as_object()?
        .keys()
        .all(|k| keys.split_whitespace().any(|key| key == k))
        .then_some(())
}

// Only a fileChange notification can supply this summary. Do not retain its diffs.
pub(super) struct Changes(String);

pub(super) fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_TEXT
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub(super) fn file_name(path: &str) -> Option<&str> {
    let name = text(path)?;
    if name.contains(['\\', '\u{2060}', '\u{feff}'])
        || name
            .strip_prefix('/')
            .unwrap_or(name)
            .split('/')
            .any(|part| part != part.trim() || matches!(part, "" | "." | ".."))
    {
        return None;
    }
    Some(name)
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

// Codex keeps session grants in its own process, and Fern ends that process with the chat.
fn for_chat(covers: &str) -> Value {
    format!("{covers} This ends when you switch chats or quit Fern.").into()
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
                view["note"] = "Codex marks this as a conversation grant, so it may not ask again in this chat.".into();
            } else if !meta["persist"].is_null() {
                view["note"] = "Codex can also remember this choice. Fern leaves that out because it would cover later actions you have not seen.".into();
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
pub(super) fn prompt(message: &Value, changes: Option<&Changes>) -> Option<Value> {
    let p = &message["params"];
    p.as_object()?;
    let method = message["method"].as_str()?;
    if method == MCP {
        return elicitation(p);
    }
    let mut reason = Vec::new();
    if !p["reason"].is_null() {
        reason.push(text(p["reason"].as_str()?)?.to_owned());
    }
    // The protocol describes grantRoot as a session-wide write grant.
    if !p["grantRoot"].is_null() || !p["grant_root"].is_null() {
        return None;
    }
    let choices = &p["availableDecisions"];
    if matches!(method, COMMAND | EDIT) && !choices.is_null() && !offers(p, "accept") {
        return None;
    }
    let path = &p["cwd"];
    if !path.is_null() {
        text(path.as_str()?)?;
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
            view["command"] = text(&p["command"].to_string())?.into();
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
                view["command"] = display_text(p["command"].as_str()?, true)?.into();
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
                view["note"] = "Codex can also save a lasting rule. Fern leaves that out because a rule can match more than this and Fern cannot undo it.".into();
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
) -> Value {
    let choice = if allow { "once" } else { "deny" };
    decide_choice(message, changes, choice, answers)
}

/// Take "once", "session" or "deny". Any other word declines, and so does a session choice
/// that this request does not offer.
pub(super) fn decide_choice(
    message: &Value,
    changes: Option<&Changes>,
    choice: &str,
    answers: &HashMap<String, String>,
) -> Value {
    let p = &message["params"];
    let session = choice == "session";
    let view = (session || choice == "once")
        .then(|| prompt(message, changes))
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
                json!({"decision":{"denied":{"rejection":"Declined by Fern"}}})
            }
        }
        _ => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(msg: &Value, allow: bool) -> Value {
        decide(msg, None, allow, &HashMap::new())
    }

    fn choose(msg: &Value, choice: &str) -> Value {
        decide_choice(msg, None, choice, &HashMap::new())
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
            assert!(!decline_reason(&msg, false).contains(&command));
        }
        msg["params"]["command"] = json!("ls\npwd");
        msg["params"]["cwd"] = json!("/demo\nelsewhere");
        assert!(prompt(&msg, None).is_none());
    }

    #[test]
    fn a_session_command_must_be_offered_and_says_what_it_covers() {
        let mut msg = json!({"id":1,"method":COMMAND,"params":{"command":"cargo test","cwd":"/work",
            "availableDecisions":["accept","acceptForSession",
                {"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["cargo"]}},"cancel"]}});
        let view = prompt(&msg, None).unwrap();
        assert!(says(&view, "session", "exact command here"));
        assert!(says(&view, "session", "switch chats or quit"));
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
        let session = |msg: &Value| decide_choice(msg, Some(&files), "session", &HashMap::new());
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
