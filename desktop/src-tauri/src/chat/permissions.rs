//! Only display fields cross the webview boundary. Recheck the pending request on reply.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const PERMISSIONS: &str = "item/permissions/requestApproval";
const MCP: &str = "mcpServer/elicitation/request";
const COMMAND: &str = "item/commandExecution/requestApproval";
pub(super) const EDIT: &str = "item/fileChange/requestApproval";
pub(super) const MAX_FILES: usize = 32;
const MAX_TEXT: usize = 4096;

// Decline ambiguous prompts instead of hiding or truncating part of a grant.
fn text(s: &str) -> Option<&str> {
    if s.trim().is_empty() || s.len() > MAX_TEXT || s.chars().any(|c| {
        c.is_control() || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    let compact = lower.replace([' ', '-', '_'], "");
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

// The UI offers one approval. Do not offer persistence through a form field.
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
            view["fields"] = fields(&p["requestedSchema"])?.into();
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
    if matches!(method, COMMAND | EDIT)
        && !p["availableDecisions"].is_null()
        && !p["availableDecisions"]
            .as_array()?
            .iter()
            .any(|v| v == "accept")
    {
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
            reason.push("For this turn only.".into());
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
            if !network.is_null() {
                let host = text(network["host"].as_str()?)?;
                let protocol = network["protocol"].as_str()?;
                if !matches!(protocol, "http" | "https" | "socks5Tcp" | "socks5Udp") {
                    return None;
                }
                reason.push(format!("Network access to {host} ({protocol})"));
            }
            if !p["additionalPermissions"].is_null() {
                reason.push(scope(&p["additionalPermissions"])?);
            }
            if kind == "writeStdin" {
                let input = p["command"].as_str()?;
                view["command"] = text(&json!(input).to_string())?.into();
            } else if !p["command"].is_null() {
                view["command"] = text(p["command"].as_str()?)?.into();
            } else if network.is_null() || kind != "command" {
                return None;
            }
            view["kind"] = "command".into();
            view["commandKind"] = kind.into();
        }
        _ => return None,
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
    let p = &message["params"];
    let view = allow.then(|| prompt(message, changes)).flatten();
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
            json!({"permissions":permissions,"scope":"turn"})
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
            let cancel = p["availableDecisions"].as_array().is_some_and(|choices| {
                !choices.iter().any(|v| v == "decline") && choices.iter().any(|v| v == "cancel")
            });
            json!({"decision":if view.is_some() {"accept"} else if cancel {"cancel"} else {"decline"}})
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

    #[test]
    fn grants_exactly_the_displayed_profile_for_this_turn() {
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
        let deny = json!({"permissions":{},"scope":"turn"});
        assert_eq!(reply(&msg, false), deny);
        msg["params"]["permissions"]["fileSystem"]["hidden"] = true.into();
        assert!(prompt(&msg, None).is_none());
        assert_eq!(reply(&msg, true), deny);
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
                "command":"add new file\nupdate /work/a\nmove to /work/b\ndelete old"})
        );
        let vote = |msg: &Value, allow| decide(msg, Some(&files), allow, &HashMap::new());
        assert_eq!(vote(&msg, true), json!({"decision":"accept"}));
        assert_eq!(vote(&msg, false), json!({"decision":"decline"}));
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
        }
        msg["params"]["availableDecisions"] = json!(["acceptForSession", "cancel"]);
        assert_eq!(vote(&msg, true)["decision"], "cancel");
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
        }
    }
}
