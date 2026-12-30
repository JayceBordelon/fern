//! Public detail for one tool call: its main argument, the rest for the expanded
//! row, and who did the work. Provider output only crosses the bridge as counts,
//! sources and known reasons.
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock};

pub(super) const HELDOUT: &str = "mcp__heldout__";
const HIDDEN: &str = "[hidden]";
const MAX_TEXT: usize = 4096;
const MAX_ROWS: usize = 16;
const MAX_SOURCES: usize = 10;
const QUOTES: [char; 3] = ['"', '\'', '`'];

// Argument names as one lowercase word, so file_path matches FilePath. The first
// of these that a call uses is its main argument.
const MAIN: &str = "command commandline cmd query queries q question questions pattern regex \
    url urls uri filepath absolutepath targetfile notebookpath path paths file directorypath \
    title subject skill description taskname action element selector app key label message name \
    prompt task taskid text";
const MORE: &str = "cwd searchpath searchdirectory targetdirectories includes excludes glob \
    extensions type outputmode headlimit offset limit pages startline endline context a b c i n o \
    multiline caseinsensitive isregex matchperline maxdepth alloweddomains blockeddomains domain \
    maxresults replaceall editmode celltype cellid operation line character size specialist role \
    effort reasoningeffort isolation fullaccess runinbackground dangerouslydisablesandbox timeout \
    timeoutms args cron recurring reason status server owner to done total";
const SECRETS: &str = "password passwd passphrase passcode secret credential apikey accesskey \
    privatekey authorization signature onetimecode verificationcode recoverycode";

fn one_of(list: &str, word: &str) -> bool {
    list.split_whitespace().any(|known| known == word)
}

fn words(name: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut lower = false;
    for c in name.chars() {
        if !c.is_alphanumeric() || lower && c.is_uppercase() {
            words.push(String::new());
        }
        if c.is_alphanumeric() {
            words.last_mut().unwrap().extend(c.to_lowercase());
        }
        lower = c.is_lowercase() || c.is_numeric();
    }
    words.retain(|word| !word.is_empty());
    words
}

fn private(name: &str) -> bool {
    let words = words(name);
    let joined = words.concat();
    let short = "auth bearer cookie cookies jwt otp pass pin pwd sig";
    name.ends_with("_KEY")
        || SECRETS.split_whitespace().any(|word| joined.contains(word))
        || words
            .iter()
            .any(|word| word.ends_with("token") || one_of(short, word))
}

// Some tools take the model's notes to itself as an argument.
fn reasoning(name: &str) -> bool {
    let words = words(name);
    let effort = words.iter().any(|word| word == "effort");
    let notes = "thought thoughts thinking reasoning";
    !effort && words.iter().any(|word| one_of(notes, word))
}

// File bodies, patches and scripts only report their size.
fn bulky(key: &str) -> bool {
    let names = "body code content contents data diff expression function html newstring \
        oldstring patch script";
    one_of(names, key)
}

// Text typed into a page or an app can be a password.
fn typing(tool: &str) -> bool {
    let places = "browser chrome playwright puppeteer selenium computer";
    words(tool).iter().any(|word| {
        let mut places = places.split_whitespace();
        word == "cua" || places.any(|place| word.starts_with(place))
    })
}

fn label(name: &str) -> String {
    let words = words(name);
    let text = match words.concat().as_str() {
        "cwd" => "directory".to_owned(),
        "url" | "uri" => return "URL".into(),
        "urls" => return "URLs".into(),
        key if key.len() == 1 => return clip(name, 48),
        _ => words.join(" "),
    };
    let mut letters = text.chars();
    let first = letters.next().map(|c| c.to_ascii_uppercase());
    let text: String = first.into_iter().chain(letters).collect();
    clip(&text, 48)
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

// Hide credentials before the final cut, so half of one cannot slip through.
fn clean(text: &str) -> String {
    let text = redact(&clip(text, 4 * MAX_TEXT));
    clip(text.trim(), MAX_TEXT)
}

pub(super) fn line(value: &Value, max: usize) -> Option<String> {
    let text = clean(value.as_str()?);
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then(|| clip(&text, max))
}

pub(super) fn count(n: u64, noun: &str) -> String {
    let plural = if noun.ends_with("ch") { "es" } else { "s" };
    format!("{n} {noun}{}", if n == 1 { "" } else { plural })
}

fn size(text: &str) -> String {
    let rows = text.lines().count() as u64;
    if rows > 1 {
        return count(rows, "line");
    }
    count(text.chars().count() as u64, "character")
}

// Keys, digests and session ids mix letters and digits for longer than names do.
fn generated(run: &str) -> bool {
    let known = "sk- sk_ rk_ ghp_ gho_ ghu_ ghs_ ghr_ github_pat_ glpat- xoxa- xoxb- xoxp- AKIA \
        ASIA AIza eyJ npm_ hf_ pypi- whsec_ shpat_ dop_v1_";
    let digit = |c: char| c.is_ascii_digit();
    let letter = |c: char| c.is_ascii_alphabetic();
    run.trim_start_matches('-').split('.').any(|run| {
        let upper = run.contains(|c: char| c.is_ascii_uppercase());
        let lower = run.contains(|c: char| c.is_ascii_lowercase());
        let numbers = run
            .split(|c: char| !c.is_ascii_digit())
            .filter(|part| !part.is_empty())
            .count();
        // The longest part between dashes that mixes letters and digits.
        let mixed = run
            .split(['-', '_'])
            .filter(|part| part.contains(digit) && part.contains(letter))
            .map(str::len)
            .max()
            .unwrap_or_default();
        let prefix = known.split_whitespace().any(|start| run.starts_with(start));
        prefix && run.len() >= 16 && (upper || numbers > 0)
            || mixed >= 8 && run.len() >= 20 && upper && lower && numbers > 1
            || mixed >= 32
    })
}

// The bytes of an opening or closing quote, with any backslashes before it.
fn quote(text: &str) -> usize {
    let bare = text.trim_start_matches('\\');
    match bare.strip_prefix(QUOTES) {
        Some(rest) => text.len() - rest.len(),
        None => 0,
    }
}

// The length of "://name:password" before its @. On the web, a name alone is a token.
fn login(text: &str, web: bool) -> Option<usize> {
    let host = text.strip_prefix("://")?;
    let end = host.find(|c: char| c.is_whitespace() || "/?#\"'`".contains(c));
    let at = host[..end.unwrap_or(host.len())].rfind('@')?;
    (web || host[..at].contains(':')).then_some(at + 3)
}

#[derive(Default)]
struct Cleaner {
    out: String,
    quotes: Vec<char>,
}

impl Cleaner {
    // Track quotes, so a hidden value ends where its string does.
    fn push(&mut self, text: &str) {
        for c in text.chars() {
            if QUOTES.contains(&c) && !self.out.ends_with('\\') {
                let open = self.quotes.iter().position(|quote| *quote == c);
                if let Some(depth) = open {
                    self.quotes.truncate(depth);
                } else if !self.out.ends_with(|c: char| c.is_alphanumeric()) {
                    self.quotes.push(c);
                }
            }
            self.out.push(c);
        }
    }

    // Find the value in name=value, "name": "value", --name value or f("name", "value").
    fn value(&self, name: &str, tail: &str) -> Option<(usize, usize)> {
        // A quote ends the name if one is open there or the rest of a pair follows it.
        let mark = quote(tail);
        let open = self.quotes.last().is_some_and(|c| tail.starts_with(*c));
        let next = tail[mark..].trim_start_matches([' ', '\t', ']', ')']);
        let ends = open || tail.starts_with('\\') || next.starts_with(['=', ':', ',']);
        let closed = if ends { mark } else { 0 };
        let after = &tail[closed..];
        let spaced = after.trim_start_matches([' ', '\t', ',', ']', ')']);
        let assigned = spaced.starts_with(['=', ':']);
        let raw = spaced.trim_start_matches(['=', ':', '>', '[', '(', ' ', '\t']);
        let mut value = &raw[quote(raw)..];
        let opener = raw[..raw.len() - value.len()].chars().next_back();
        if !assigned {
            // Only a flag, a quoted string or a mixed word can stand alone.
            let word = value.split_whitespace().next().unwrap_or_default();
            let mixed = word.len() >= 12
                && word.contains(|c: char| c.is_ascii_digit())
                && word.contains(|c: char| c.is_ascii_alphabetic());
            let flag = name.starts_with('-') && !value.starts_with(['-', '<', '|']);
            let quoted = opener.is_some() && (closed == 0 || after.starts_with(','));
            let apart = spaced.len() < after.len() && (flag || mixed);
            if !quoted && !apart {
                return None;
            }
        }
        // A scheme is not the secret. The next word is.
        if let Some((scheme, secret)) = value.split_once(' ')
            && one_of("basic bearer digest token", &scheme.to_ascii_lowercase())
        {
            value = secret.trim_start();
        }
        // A shell variable names a secret without revealing it.
        if let Some(variable) = value.strip_prefix('$') {
            let end = variable.find(|c: char| !c.is_ascii_alphanumeric() && c != '_');
            let variable = &variable[..end.unwrap_or(variable.len())];
            if value.starts_with("$(") || value.starts_with("${") {
                return None;
            }
            if !variable.is_empty() && !variable.contains(|c: char| c.is_ascii_lowercase()) {
                return None;
            }
        }
        let outer = self.quotes.last().copied().filter(|_| closed == 0);
        let pair = assigned && name.contains(|c: char| c.is_ascii_lowercase());
        let end = match (opener, outer) {
            (Some(quote), _) => value.find(quote),
            (None, Some(quote)) if spaced.starts_with(':') => value.find(quote),
            (None, Some(quote)) if pair => value.find([quote, '&', ';']),
            _ => value.find(|c: char| c.is_whitespace() || "&;\"'`".contains(c)),
        };
        let hidden = &value[..end.unwrap_or(value.len())];
        let hidden = hidden.trim_end_matches('\\').len();
        let start = tail.len() - value.len();
        (hidden > 0).then_some((start, start + hidden))
    }
}

// Colors, titles and links for a terminal. One that was cut off or never closed ends with its line.
const ESCAPES: &str = r"(?:\x1b\[|\x{9b})[0-?]*[ -/]*[@-~]?|(?:\x1b[\]PX^_]|[\x{90}\x{98}\x{9d}-\x{9f}])[^\x07\x1b\x{9c}\n]*(?:\x07|\x1b\\|\x{9c})?|\x1b[ -/]*[0-~]?";

/// The text without terminal escape sequences.
pub(super) fn plain_text(text: &str) -> String {
    static ESCAPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(ESCAPES).unwrap());
    ESCAPE.replace_all(text, "").into_owned()
}

/// The start of an escape sequence at the end of the text, whose rest may still come.
pub(super) fn open_escape(text: &str) -> &str {
    static OPEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:\x1b(?:\[[0-?]*)?[ -/]*|\x1b[\]PX^_][^\x07\x1b\n]*)$").unwrap()
    });
    OPEN.find(text).map_or("", |found| found.as_str())
}

fn visible(c: char) -> bool {
    let layout = matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}')
        || matches!(c, '\u{2060}'..='\u{2069}' | '\u{feff}');
    c == '\n' || c == '\t' || !c.is_control() && !layout
}

/// Hide credentials in a command, query, path or URL and drop invisible characters.
/// Nothing can recognize every secret, so this prefers to hide too much.
pub(super) fn redact(text: &str) -> String {
    // A color inside a secret would hide it from every rule below.
    let text = plain_text(text);
    if text.contains("PRIVATE KEY") {
        return HIDDEN.into();
    }
    let text: String = text.chars().filter(|c| visible(*c)).collect();
    // curl takes a login as -u. These clients take a password as -p.
    let curl = text.contains("curl");
    let client = ["sshpass", "mysql", "mariadb", "mongo", " login"]
        .iter()
        .any(|tool| text.contains(tool));
    let mut clean = Cleaner::default();
    let mut rest = text.as_str();
    while let Some(c) = rest.chars().next() {
        let run = rest.find(|c: char| !c.is_ascii_alphanumeric() && !"_-.".contains(c));
        let mut run = run.unwrap_or(rest.len());
        if run == 0 {
            let web = clean.out.ends_with("http") || clean.out.ends_with("https");
            if let Some(end) = login(rest, web) {
                clean.push("://");
                clean.out.push_str(HIDDEN);
                rest = &rest[end..];
            } else {
                let (separator, tail) = rest.split_at(c.len_utf8());
                clean.push(separator);
                rest = tail;
            }
            continue;
        }
        let flag = curl && rest.starts_with("-u") || client && rest.starts_with("-p");
        let joined = flag && run > 2;
        if joined {
            run = 2;
        }
        let (name, tail) = rest.split_at(run);
        rest = tail;
        if generated(name) {
            clean.out.push_str(HIDDEN);
            continue;
        }
        let query = clean.out.ends_with(['?', '&']) && one_of("code key", name);
        let secret = flag && run == 2
            || curl && one_of("-b --user --proxy-user", name)
            || query
            || private(name);
        clean.push(name);
        let found = if joined {
            let end = tail.find(|c: char| c.is_whitespace());
            Some((0, end.unwrap_or(tail.len())))
        } else if secret {
            clean.value(name, tail)
        } else {
            None
        };
        if let Some((start, end)) = found {
            clean.push(&tail[..start]);
            clean.out.push_str(HIDDEN);
            rest = &tail[end..];
        }
    }
    clean.out
}

fn plain(value: &Value) -> String {
    match value.as_str() {
        Some(text) => text.to_owned(),
        None => value.to_string(),
    }
}

fn scrub(value: &Value, typed: bool) -> Value {
    match value {
        Value::Object(map) => {
            // A header or form field can name its secret beside the value.
            let typed = typed || map.values().any(|v| v.as_str().is_some_and(private));
            let mut out = json!({});
            for (name, v) in map.iter().filter(|(name, _)| !reasoning(name)) {
                let key = words(name).concat();
                out[name] = if private(name) || typed && one_of("text value", &key) {
                    HIDDEN.into()
                } else if bulky(&key) {
                    size(&plain(v)).into()
                } else {
                    scrub(v, typed)
                };
            }
            out
        }
        Value::Array(rows) => rows.iter().map(|v| scrub(v, typed)).collect(),
        Value::String(text) => clean(text).into(),
        _ => value.clone(),
    }
}

// Every value a main argument carries, such as each query of one search.
fn list(key: &str, value: &Value) -> Vec<String> {
    let texts: Vec<String> = match value {
        Value::Array(rows) if one_of("command commandline cmd", key) => {
            vec![rows.iter().map(plain).collect::<Vec<_>>().join(" ")]
        }
        Value::Array(rows) => rows
            .iter()
            .filter_map(|row| row.as_str().or_else(|| row["question"].as_str()))
            .map(str::to_owned)
            .collect(),
        Value::Null | Value::Object(_) => vec![],
        _ => vec![plain(value)],
    };
    texts
        .iter()
        .map(|text| clean(text))
        .filter(|text| !text.is_empty())
        .take(MAX_ROWS)
        .collect()
}

fn argument(name: &str, key: &str, value: &Value, typed: bool) -> Option<String> {
    let text = match value {
        Value::Null => return None,
        _ if private(name) => HIDDEN.to_owned(),
        _ if bulky(key) || typed && one_of("input keys text value", key) => size(&plain(value)),
        Value::Array(rows) if rows.iter().all(|v| !v.is_array() && !v.is_object()) => {
            clean(&rows.iter().map(plain).collect::<Vec<_>>().join(", "))
        }
        Value::Array(_) | Value::Object(_) => clip(&scrub(value, typed).to_string(), MAX_TEXT),
        _ => clean(&plain(value)),
    };
    (!text.is_empty()).then_some(text)
}

// Label and text pairs for the expanded row, in display order.
fn pairs(rows: Vec<(&str, Option<String>)>) -> Value {
    let rows: Vec<Value> = rows
        .into_iter()
        .filter_map(|(label, text)| text.map(|text| json!([label, text])))
        .collect();
    if rows.is_empty() {
        Value::Null
    } else {
        rows.into()
    }
}

// The first text sits beside the tool name, with a count of the others.
fn targets(texts: &[String]) -> Value {
    let more = texts.len().saturating_sub(1);
    json!({"target":texts.first(),"more":(more > 0).then_some(more)})
}

/// The main argument, the rest for the expanded row, and the model or worker a call names.
/// Built-in tools only show the names above. MCP tools show every argument, cleaned.
pub(super) fn arguments(tool: &str, input: &Value) -> Value {
    let typed = typing(tool);
    let mut fields = json!({});
    let mut main: Option<(usize, Vec<String>)> = None;
    let mut shown: Vec<(usize, String, Option<String>)> = Vec::new();
    for (name, value) in input.as_object().into_iter().flatten() {
        let key = words(name).concat();
        if key == "model" {
            fields["model"] = json!(model(value));
            continue;
        }
        if one_of("subagenttype agenttype agent worker", &key) {
            fields["worker"] = json!(line(value, 48));
            continue;
        }
        if key == "subagents" {
            fields["worker"] = json!(workers(value));
            continue;
        }
        let rank = |names: &str| names.split_whitespace().position(|known| known == key);
        let order = match (rank(MAIN), rank(MORE)) {
            (Some(i), _) => i,
            (None, Some(i)) => 100 + i,
            (None, None) if tool.starts_with("mcp__") && !reasoning(name) => 200,
            _ => continue,
        };
        let mut texts = Vec::new();
        if order < 100 && !private(name) && !(typed && key == "text") {
            texts = list(&key, value);
        }
        if texts.is_empty() {
            shown.push((order, label(name), argument(name, &key, value, typed)));
            continue;
        }
        shown.push((order, label(name), Some(texts.join("\n"))));
        if main.as_ref().is_none_or(|(best, _)| order < *best) {
            main = Some((order, texts));
        }
    }
    shown.sort();
    shown.truncate(MAX_ROWS);
    let rows = shown
        .iter()
        .map(|(_, label, text)| (label.as_str(), text.clone()));
    fields["args"] = pairs(rows.collect());
    if let Some((_, texts)) = main {
        merge(&mut fields, targets(&texts));
    }
    fields
}

/// A catalog id becomes its picker name. Other names stay as reported.
pub(super) fn model(id: &Value) -> Option<String> {
    let id = id.as_str()?.split('[').next()?;
    let id = match id.rsplit_once('-') {
        Some((bare, date)) if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) => bare,
        _ => id,
    };
    let valid = (1..=64).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(c));
    valid.then(|| crate::commands::model_name(id))
}

/// Who a provider delegated to. Conversations, logs and workspaces stay private.
pub(super) fn workers(rows: &Value) -> Option<String> {
    let mut names: Vec<String> = Vec::new();
    for row in rows.as_array()? {
        let name = ["role", "Role", "type_name", "TypeName"]
            .into_iter()
            .find_map(|key| line(&row[key], 48));
        if let Some(name) = name
            && !names.contains(&name)
        {
            names.push(name);
        }
    }
    (!names.is_empty()).then(|| clip(&names.join(", "), 96))
}

/// Heldout answers in JSON text. Take the worker, its model and its status.
pub(super) fn heldout_reply(content: &Value) -> Value {
    let text = content.as_str().or_else(|| content[0]["text"].as_str());
    let reply: Value = serde_json::from_str(text.unwrap_or_default()).unwrap_or_default();
    let report = match reply["tasks"].as_array() {
        Some(tasks) => Some(count(tasks.len() as u64, "task")),
        None => line(&reply["status"], 48),
    };
    json!({"worker":line(&reply["worker"], 48),"model":model(&reply["model"]),"report":report})
}

// Leave out a link that carries a login or a signed query.
fn page(row: &Value, url: &str) -> Option<Value> {
    let title = line(&row["title"], 160);
    let web = reqwest::Url::parse(url)
        .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.username().is_empty());
    let link = web && url.len() <= 2048 && redact(url) == url;
    (link || title.is_some()).then(|| json!({"title":title,"url":link.then_some(url)}))
}

fn pages(value: &Value, found: &mut Vec<Value>) {
    if let Some(rows) = value.as_array() {
        for row in rows {
            pages(row, found);
        }
    } else if let Some(url) = value["url"].as_str() {
        if let Some(page) = page(value, url)
            && !found.contains(&page)
        {
            found.push(page);
        }
    } else {
        for key in ["results", "content", "sources"] {
            if value[key].is_array() {
                pages(&value[key], found);
            }
        }
    }
}

/// Pages a search reported. Snippets and page text stay behind.
pub(super) fn sources(value: &Value) -> Value {
    let mut found = Vec::new();
    pages(value, &mut found);
    if found.is_empty() {
        return Value::Null;
    }
    let report = count(found.len() as u64, "result");
    found.truncate(MAX_SOURCES);
    json!({"report":report,"sources":found})
}

/// Why a call failed, in Heldout's words. A provider's own message can repeat inputs,
/// file contents and credentials.
pub(super) fn failure(message: &str) -> Value {
    // A status, the reason to show, then the words that point to it.
    const REASONS: [&str; 13] = [
        "failed|Model refused|nothing was queued. |nothing changed. ",
        "interrupted|Interrupted|interrupted|aborted|stopped while running",
        "interrupted|Canceled|cancel",
        "failed|Access denied|eacces|eperm|not permitted|permission denied|forbidden",
        "declined|Permission declined|declined|denied|rejected|granted|blocked",
        "failed|Timed out|timed out|timeout|deadline",
        "failed|The text to replace must match once|to replace not found|matches of the string",
        "failed|The file must be read again first|modified since|not been read",
        "failed|Not found|not found|no such|not exist|enoent",
        "failed|Limit reached|rate limit|too many requests|too_many_requests|quota|max_uses",
        "failed|Sign-in required|unauthorized|authenticat|sign in|log in",
        "failed|Connection failed|connect|network|unreachable|unavailable",
        "failed|Invalid arguments|invalid|validation|required",
    ];
    let first = message.lines().find(|row| !row.trim().is_empty());
    let first = clip(first.unwrap_or_default(), 512).to_ascii_lowercase();
    let number = |marker: &str| -> Option<u16> {
        let (_, tail) = first.split_once(marker)?;
        let end = tail.find(|c: char| !c.is_ascii_digit());
        tail[..end.unwrap_or(tail.len())].parse().ok()
    };
    // The rest of a failed command's message is its output.
    if let Some(code) = number("exit code ") {
        return json!({"status":"failed","exitCode":code});
    }
    if let Some(code) = number("status code ") {
        return json!({"status":"failed","error":format!("HTTP {code}")});
    }
    for row in REASONS {
        let mut parts = row.split('|');
        let (status, reason) = (parts.next(), parts.next());
        if parts.any(|word| first.contains(word)) {
            return json!({"status":status,"error":reason});
        }
    }
    json!({"status":"failed","error":"Open the original client for details"})
}

/// Later reports replace earlier ones. Missing fields keep what is already known.
pub(super) fn merge(view: &mut Value, fields: Value) {
    if let (Value::Object(view), Value::Object(fields)) = (view, fields) {
        view.extend(fields.into_iter().filter(|(_, v)| !v.is_null()));
    }
}

/// Added and removed lines in a patch.
pub(super) fn patch<'a>(rows: impl Iterator<Item = &'a str>) -> (usize, usize) {
    let (mut added, mut removed) = (0, 0);
    for row in rows {
        if row.starts_with('+') && !row.starts_with("+++ ") {
            added += 1;
        } else if row.starts_with('-') && !row.starts_with("--- ") {
            removed += 1;
        }
    }
    (added, removed)
}

pub(super) fn lines(added: usize, removed: usize) -> Option<String> {
    (added + removed > 0).then(|| format!("+{added} -{removed} lines"))
}

// Codex runs most commands through a login shell. Show the script alone when the
// quoting around it is exact.
fn script(command: &str) -> &str {
    let Some((shell, script)) = command.split_once(" -lc ") else {
        return command;
    };
    let shell = shell.rsplit('/').next().unwrap_or_default();
    if !one_of("bash sh zsh", shell) {
        return command;
    }
    for quote in ['\'', '"'] {
        let inner = script
            .strip_prefix(quote)
            .and_then(|s| s.strip_suffix(quote));
        if let Some(inner) = inner
            && !inner.contains([quote, '\\'])
        {
            return inner;
        }
    }
    command
}

fn search(item: &Value) -> Value {
    let action = &item["action"];
    let url = line(&action["url"], MAX_TEXT);
    let mut fields = match action["type"].as_str() {
        Some("openPage") if url.is_some() => {
            json!({"action":"openPage","target":url,"args":pairs(vec![("URL", url.clone())])})
        }
        Some("findInPage") => {
            let pattern = line(&action["pattern"], MAX_TEXT);
            let args = pairs(vec![("Pattern", pattern.clone()), ("URL", url.clone())]);
            json!({"action":"findInPage","target":pattern.or(url),"args":args})
        }
        _ => {
            // The query repeats the first of several, so prefer the whole list.
            let queries = [&action["queries"], &action["query"], &item["query"]]
                .into_iter()
                .map(|value| list("query", value))
                .find(|texts| !texts.is_empty())
                .unwrap_or_default();
            let mut fields = targets(&queries);
            fields["args"] = match queries.len() {
                0 => Value::Null,
                1 => pairs(vec![("Query", Some(queries[0].clone()))]),
                _ => pairs(vec![("Queries", Some(queries.join("\n")))]),
            };
            fields
        }
    };
    merge(&mut fields, sources(&action["sources"]));
    merge(&mut fields, sources(&item["results"]));
    fields
}

fn edits(item: &Value) -> Value {
    let mut groups: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    let mut paths = Vec::new();
    let (mut added, mut removed) = (0, 0);
    for change in item["changes"].as_array().into_iter().flatten() {
        let Some(path) = line(&change["path"], MAX_TEXT) else {
            continue;
        };
        let kind = &change["kind"];
        let diff = change["diff"].as_str().unwrap_or_default();
        let to = line(&kind["movePath"], MAX_TEXT);
        let to = to.or_else(|| line(&kind["move_path"], MAX_TEXT));
        paths.push(path.clone());
        // An added or deleted file reports its contents instead of a patch.
        let (group, text) = match (kind["type"].as_str(), to) {
            (Some("add"), _) => {
                added += diff.lines().count();
                ("Added", path)
            }
            (Some("delete"), _) => {
                removed += diff.lines().count();
                ("Deleted", path)
            }
            (_, to) => {
                let (plus, minus) = patch(diff.lines());
                added += plus;
                removed += minus;
                match to {
                    Some(to) => ("Moved", format!("{path} → {to}")),
                    None => ("Updated", path),
                }
            }
        };
        groups.entry(group).or_default().push(text);
    }
    let rows = groups
        .iter()
        .map(|(label, paths)| (*label, Some(paths.join("\n"))));
    let args = pairs(rows.collect());
    let mut fields = targets(&paths);
    merge(
        &mut fields,
        json!({"args":args,"report":lines(added, removed)}),
    );
    fields
}

fn agents(item: &Value) -> Value {
    let task = item["prompt"]
        .as_str()
        .map(clean)
        .filter(|text| !text.is_empty());
    let first = task.as_ref().and_then(|text| text.lines().next());
    let named = item["receiverThreadIds"].as_array().map_or(0, Vec::len) as u64;
    let mut states: BTreeMap<String, u64> = BTreeMap::new();
    for (_, agent) in item["agentsStates"].as_object().into_iter().flatten() {
        if let Some(status) = agent["status"].as_str() {
            *states
                .entry(clip(&words(status).join(" "), 48))
                .or_default() += 1;
        }
    }
    let states: Vec<String> = states
        .iter()
        .map(|(name, n)| format!("{n} {name}"))
        .collect();
    json!({
        "target":first.map(|text| clip(text, 160)),
        "worker":(named > 0).then(|| count(named, "agent")),
        "model":model(&item["model"]),
        "report":(!states.is_empty()).then(|| states.join(", ")),
        "args":pairs(vec![("Task", task.clone()), ("Effort", line(&item["reasoningEffort"], 48))])
    })
}

/// Add what Codex reports about this item to its row.
pub(super) fn codex(item: &Value, mut view: Value) -> Value {
    let fields = match item["type"].as_str().unwrap_or_default() {
        "commandExecution" => {
            let command = item["command"].as_str().map(|text| clean(script(text)));
            let directory = line(&item["cwd"], MAX_TEXT);
            json!({"text":command,"args":pairs(vec![("Directory", directory)])})
        }
        "mcpToolCall" | "dynamicToolCall" => {
            let server = item["server"].as_str().unwrap_or_default();
            let tool = item["tool"].as_str().unwrap_or_default();
            let mut fields = arguments(&format!("mcp__{server}__{tool}"), &item["arguments"]);
            merge(&mut fields, sources(&item["result"]["structuredContent"]));
            if server == "heldout" {
                merge(&mut fields, heldout_reply(&item["result"]["content"]));
            }
            if let Some(message) = item["error"]["message"].as_str() {
                merge(&mut fields, failure(message));
            }
            fields
        }
        "webSearch" => search(item),
        "fileChange" => edits(item),
        "collabAgentToolCall" => agents(item),
        "imageView" => json!({"target":line(&item["path"], MAX_TEXT)}),
        "imageGeneration" => {
            let prompt = item["revisedPrompt"].as_str().map(clean);
            let prompt = prompt.filter(|text| !text.is_empty());
            let saved = line(&item["savedPath"], MAX_TEXT);
            let args = pairs(vec![("Prompt", prompt.clone()), ("Saved to", saved)]);
            json!({"target":prompt,"args":args})
        }
        _ => Value::Null,
    };
    merge(&mut view, fields);
    view
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_hidden_wherever_a_call_carries_them() {
        for (text, expected) in [
            (
                "GITHUB_TOKEN=abc123 npm test && echo done",
                "GITHUB_TOKEN=[hidden] npm test && echo done",
            ),
            (
                "export API_KEY='correct horse battery'; ls",
                "export API_KEY='[hidden]'; ls",
            ),
            (
                r#"psql "postgres://admin:hunter2@db.example.org/app""#,
                r#"psql "postgres://[hidden]@db.example.org/app""#,
            ),
            (
                "git clone https://abcdef0123@example.org/me/repo.git",
                "git clone https://[hidden]@example.org/me/repo.git",
            ),
            (
                r#"curl -H "Authorization: Bearer abc.def" https://example.org"#,
                r#"curl -H "Authorization: Bearer [hidden]" https://example.org"#,
            ),
            (
                r#"curl -H 'X-Api-Key: abc def' -d '{"password":"hunter2","user":"me"}'"#,
                r#"curl -H 'X-Api-Key: [hidden]' -d '{"password":"[hidden]","user":"me"}'"#,
            ),
            ("curl -u me:hunter2 host", "curl -u [hidden] host"),
            ("curl -ume:hunter2 host", "curl -u[hidden] host"),
            (
                r#"curl -b "session=abc; theme=dark" host"#,
                r#"curl -b "[hidden]" host"#,
            ),
            (
                "mysql -u root -phunter2 app",
                "mysql -u root -p[hidden] app",
            ),
            (r#"mysql -p"hunter 2" app"#, r#"mysql -p"[hidden]" app"#),
            (
                "aws configure set aws_secret_access_key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                "aws configure set aws_secret_access_key [hidden]",
            ),
            (
                r#"psql -c "ALTER USER me PASSWORD 'hunter2'""#,
                r#"psql -c "ALTER USER me PASSWORD '[hidden]'""#,
            ),
            (
                "deploy --password hunter2 --verbose",
                "deploy --password [hidden] --verbose",
            ),
            (
                r#"run(["tool", "--password", "hunter2"])"#,
                r#"run(["tool", "--password", "[hidden]"])"#,
            ),
            (
                r#"ssh -c "{\"password\":\"hunter2\"}" host"#,
                r#"ssh -c "{\"password\":\"[hidden]\"}" host"#,
            ),
            (
                r#"python -c 'os.environ["API_KEY"] = "abc"'"#,
                r#"python -c 'os.environ["API_KEY"] = "[hidden]"'"#,
            ),
            (
                r##"node -e 'page.fill("#password", "hunter2")'"##,
                r##"node -e 'page.fill("#password", "[hidden]")'"##,
            ),
            // A name can lose its opening quote.
            (
                r#"password": "hunter2", "a": 1"#,
                r#"password": "[hidden]", "a": 1"#,
            ),
            (
                r#"{"Authorization":["Bearer abc"]}"#,
                r#"{"Authorization":["Bearer [hidden]"]}"#,
            ),
            (
                "https://example.org/cb?code=abc&state=xyz&access_token=def&page=2",
                "https://example.org/cb?code=[hidden]&state=xyz&access_token=[hidden]&page=2",
            ),
            ("echo sk-ant-api03-Zk3JvQ8xT1mN5bR7wL2c", "echo [hidden]"),
            (
                "echo ghp_16C7e42F292c6912E7710c838347Ae178B4a",
                "echo [hidden]",
            ),
            ("echo AKIAIOSFODNN7EXAMPLE", "echo [hidden]"),
            (
                "echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3",
                "echo [hidden]",
            ),
            ("echo 0123456789abcdef0123456789abcdef", "echo [hidden]"),
            ("-----BEGIN PRIVATE KEY-----\nabc", "[hidden]"),
            ("a\u{202e}b\u{200b}c\u{1b}[31m d\ne\tf", "abc d\ne\tf"),
            // Escape sequences go first, whole or cut off, so none can split a secret.
            (
                "\u{1b}[2mAPI_\u{1b}[0mKEY\u{1b}[2m=\u{1b}[0mPRI\u{1b}[38;5;1mVATE\u{1b}[0m failed",
                "API_KEY=[hidden] failed",
            ),
            ("BEGIN PRIVATE\u{1b}[0m KEY-----\nabc", "[hidden]"),
            ("\u{9b}31mred\u{9b}0m \u{1b}(Bplain", "red plain"),
            (
                "\u{1b}]8;;https://example.org\u{1b}\\link\u{1b}]8;;\u{7} \u{1b}]0;title\nnext",
                "link \nnext",
            ),
            ("cut \u{1b}[38;5", "cut "),
            ("cut \u{1b}", "cut "),
        ] {
            assert_eq!(redact(text), expected);
        }
    }

    #[test]
    fn ordinary_commands_queries_and_paths_stay_as_reported() {
        for text in [
            "cargo test --locked --all-features -- --nocapture",
            "rg -n 'fn token_count' src/auth/token.rs",
            r"rg 'password\s*=\s*(.+)' src",
            "git show 4ff3d84 --stat && git log --max-count=5",
            "max_tokens=4096 temperature=0.2",
            r#"rust "invalid token" "next-auth" error"#,
            "how to rotate a github token without downtime",
            "https://example.org/docs/async?page=2&lang=en#intro",
            "git@example.org:me/repo.git",
            "claude-opus-5-5 gpt-6.3-astra x86_64-unknown-linux-gnu",
            "2026-12-21-Release-Notes-For-Desktop.md",
            "f00fa1a5-35f2-4625-982c-947161e09bf8",
            // These name a secret without revealing it.
            "Authorization: Bearer $GITHUB_TOKEN",
            "TOKEN=$(gh auth token) make deploy",
            "docker login --password-stdin < key.txt",
            "deploy --password --verbose",
            "",
        ] {
            assert_eq!(redact(text), text);
        }
        assert_eq!(
            clean(&"é".repeat(MAX_TEXT + 1)).chars().count(),
            MAX_TEXT + 1
        );
    }

    #[test]
    fn built_in_tools_only_show_known_arguments() {
        for (tool, input, expected) in [
            (
                "Grep",
                json!({"pattern":"fn main","path":"src","glob":"*.rs","-i":true,"extra":"PRIVATE"}),
                json!({"target":"fn main","args":[["Pattern","fn main"],["Path","src"],
                    ["Glob","*.rs"],["-i","true"]]}),
            ),
            (
                "grep_search",
                json!({"SearchPath":"src","Query":"fn main","Includes":["*.rs"],"toolSummary":"PRIVATE"}),
                json!({"target":"fn main","args":[["Query","fn main"],["Search path","src"],
                    ["Includes","*.rs"]]}),
            ),
            (
                "Edit",
                json!({"file_path":"a.rs","old_string":"PRIVATE","new_string":"PRIVATE","replace_all":false}),
                json!({"target":"a.rs","args":[["File path","a.rs"],["Replace all","false"]]}),
            ),
            (
                "Bash",
                json!({"command":"TOKEN=PRIVATE make","description":"Build it","timeout":5000}),
                json!({"target":"TOKEN=[hidden] make","args":[["Command","TOKEN=[hidden] make"],
                    ["Description","Build it"],["Timeout","5000"]]}),
            ),
            (
                "Agent",
                json!({"description":"Audit login","prompt":"Check sessions","subagent_type":"Explore",
                    "model":"claude-sonnet-5-5"}),
                json!({"target":"Audit login","worker":"Explore","model":"Sonnet 5.5",
                    "args":[["Description","Audit login"],["Prompt","Check sessions"]]}),
            ),
            (
                "AskUserQuestion",
                json!({"questions":[{"question":"Which file?","options":["PRIVATE"]},{"question":"When?"}]}),
                json!({"target":"Which file?","more":1,"args":[["Questions","Which file?\nWhen?"]]}),
            ),
            ("Read", json!({}), json!({"args":null})),
            ("Read", Value::Null, json!({"args":null})),
        ] {
            assert_eq!(arguments(tool, &input), expected, "{tool}");
        }
    }

    #[test]
    fn mcp_tools_show_every_argument_without_secrets_or_notes() {
        let input = json!({"api_token":"PRIVATE","body":"PRIVATE\nPRIVATE","labels":["bug","ui"],
            "meta":{"headers":[{"name":"Authorization","value":"PRIVATE"}],"page":2,"password":"PRIVATE",
                "reasoning":"PRIVATE"},
            "owner":"me","thought":"PRIVATE","title":"Fix login"});
        let meta = r#"{"headers":[{"name":"Authorization","value":"[hidden]"}],"page":2,"password":"[hidden]"}"#;
        assert_eq!(
            arguments("mcp__tracker__create_issue", &input),
            json!({"target":"Fix login","args":[["Title","Fix login"],["Owner","me"],
                ["Api token","[hidden]"],["Body","2 lines"],["Labels","bug, ui"],["Meta",meta]]})
        );
        // Typed text and scripts can hold a password, so only their size is shown.
        let input = json!({"element":"Password field","submit":true,"text":"PRIVATE"});
        assert_eq!(
            arguments("mcp__playwright__browser_type", &input),
            json!({"target":"Password field","args":[["Element","Password field"],
                ["Text","7 characters"],["Submit","true"]]})
        );
        let script = arguments("mcp__cua_repl__js", &json!({"code":"PRIVATE\nPRIVATE"}));
        assert_eq!(script, json!({"args":[["Code","2 lines"]]}));
    }

    fn row(kind: &str) -> Value {
        json!({"id":"1","role":"activity","kind":kind,"text":"Label","status":"completed"})
    }

    fn codex_fields(item: Value) -> Value {
        let view = row(item["type"].as_str().unwrap());
        let once = codex(&item, view.clone());
        // Replaying a saved thread sends the same row again.
        assert_eq!(codex(&item, once.clone()), once);
        assert!(!once.to_string().contains("PRIVATE"), "{once}");
        let mut fields = once;
        for (name, value) in view.as_object().unwrap() {
            if fields[name] == *value {
                fields.as_object_mut().unwrap().remove(name);
            }
        }
        fields
    }

    #[test]
    fn codex_searches_report_queries_pages_and_sources() {
        let started = json!({"type":"webSearch","query":"","action":null});
        assert_eq!(codex_fields(started), json!({}));
        let search = codex_fields(
            json!({"type":"webSearch","query":"rust async ...","action":{
            "type":"search","query":"rust async","queries":["rust async","rust dyn"]},
            "results":[{"title":"Book","url":"https://example.org/book","snippet":"PRIVATE"},
                {"title":"Signed","url":"https://example.org/a?token=PRIVATE"},
                {"title":"Book","url":"https://example.org/book"},{"url":"javascript:PRIVATE"}]}),
        );
        assert_eq!(
            search,
            json!({"target":"rust async","more":1,"args":[["Queries","rust async\nrust dyn"]],
                "report":"2 results","sources":[{"title":"Book","url":"https://example.org/book"},
                    {"title":"Signed","url":null}]})
        );
        let page = "https://example.org/book";
        assert_eq!(
            codex_fields(
                json!({"type":"webSearch","query":"","action":{"type":"openPage","url":page}})
            ),
            json!({"action":"openPage","target":page,"args":[["URL",page]]})
        );
        assert_eq!(
            codex_fields(
                json!({"type":"webSearch","query":"","action":{"type":"findInPage",
                "pattern":"async","url":page}})
            ),
            json!({"action":"findInPage","target":"async","args":[["Pattern","async"],["URL",page]]})
        );
        let many: Vec<_> = (0..12)
            .map(|n| json!({"title":"Page","url":format!("https://example.org/{n}")}))
            .collect();
        let many = sources(&json!({"results":many}));
        assert_eq!(many["report"], "12 results");
        assert_eq!(many["sources"].as_array().unwrap().len(), MAX_SOURCES);
    }

    #[test]
    fn codex_commands_and_edits_report_their_scope() {
        assert_eq!(
            codex_fields(
                json!({"type":"commandExecution","cwd":"/work","aggregatedOutput":"PRIVATE",
                "command":"/bin/zsh -lc 'API_KEY=PRIVATE make'"})
            ),
            json!({"text":"API_KEY=[hidden] make","args":[["Directory","/work"]]})
        );
        // Unwrapping has to be exact, or the row would show a different command.
        for command in [
            "/bin/zsh -lc 'a '\\''b'\\'''",
            "python -lc 'x'",
            "ls -lc 'x'",
        ] {
            assert_eq!(script(command), command);
        }
        let edit = codex_fields(json!({"type":"fileChange","changes":[
            {"path":"a.rs","kind":{"type":"update","move_path":null},
                "diff":"--- a.rs\n+++ a.rs\n@@ -1 +1,2 @@\n-PRIVATE\n+PRIVATE\n+PRIVATE"},
            {"path":"b.rs","kind":{"type":"add"},"diff":"PRIVATE\nPRIVATE"},
            {"path":"c.rs","kind":{"type":"update","move_path":"d.rs"},"diff":""}]}));
        assert_eq!(
            edit,
            json!({"target":"a.rs","more":2,"report":"+4 -1 lines",
                "args":[["Added","b.rs"],["Moved","c.rs → d.rs"],["Updated","a.rs"]]})
        );
    }

    #[test]
    fn codex_tools_report_the_worker_model_and_reason() {
        let agent = codex_fields(json!({"type":"collabAgentToolCall","tool":"spawnAgent",
            "prompt":"Audit the login flow\nCheck sessions","model":"gpt-6.3-astra","reasoningEffort":"high",
            "senderThreadId":"PRIVATE","receiverThreadIds":["PRIVATE"],
            "agentsStates":{"PRIVATE":{"status":"pendingInit","message":"PRIVATE"}}}));
        assert_eq!(
            agent,
            json!({"target":"Audit the login flow","worker":"1 agent","model":"Astra 6.3",
                "report":"1 pending init",
                "args":[["Task","Audit the login flow\nCheck sessions"],["Effort","high"]]})
        );
        let reply =
            r#"{"worker":"w3","model":"claude-sonnet-5-5","status":"working","reason":"PRIVATE"}"#;
        let worker = codex_fields(
            json!({"type":"mcpToolCall","server":"heldout","tool":"worker_start",
            "arguments":{"task":"review","title":"Check links","prompt":"Check every link"},
            "result":{"content":[{"type":"text","text":reply}]}}),
        );
        assert_eq!(
            worker,
            json!({"target":"Check links","worker":"w3","model":"Sonnet 5.5","report":"working",
                "args":[["Title","Check links"],["Prompt","Check every link"],["Task","review"]]})
        );
        let failed = codex_fields(
            json!({"type":"mcpToolCall","server":"files","tool":"read_file",
            "arguments":{"path":"a.rs"},"error":{"message":"ENOENT: PRIVATE"}}),
        );
        assert_eq!(
            failed,
            json!({"target":"a.rs","args":[["Path","a.rs"]],"status":"failed","error":"Not found"})
        );
        for (id, name) in [
            ("claude-haiku-4-5-20251001", Some("Haiku 4.5")),
            ("claude-opus-5-5[1m]", Some("Opus 5.5")),
            ("agy:claude-opus-5-5", Some("Opus 5.5")),
            ("sonnet", Some("sonnet")),
            ("<synthetic>", None),
            ("", None),
        ] {
            assert_eq!(model(&id.into()).as_deref(), name, "{id}");
        }
    }

    #[test]
    fn failures_use_known_reasons_instead_of_provider_text() {
        for (message, status, reason) in [
            (
                "[Request interrupted by user]",
                "interrupted",
                "Interrupted",
            ),
            (
                "The tool use was rejected (PRIVATE). Correction to the text above: this call was stopped while running, not refused before it ran.",
                "interrupted",
                "Interrupted",
            ),
            ("Cancelled: PRIVATE errored", "interrupted", "Canceled"),
            ("Permission declined", "declined", "Permission declined"),
            (
                "The tool use was rejected PRIVATE",
                "declined",
                "Permission declined",
            ),
            (
                "EACCES: permission denied, open 'PRIVATE'",
                "failed",
                "Access denied",
            ),
            ("\nFile does not exist. PRIVATE", "failed", "Not found"),
            ("Command timed out PRIVATE", "failed", "Timed out"),
            (
                "Nothing was queued. \"PRIVATE\": gpt-7: not in the catalog. Models that can take work now: a.",
                "failed",
                "Model refused",
            ),
            (
                "Nothing changed. \"PRIVATE\": m: quota used up, reset time unknown.",
                "failed",
                "Model refused",
            ),
            ("Request failed with status code 404", "failed", "HTTP 404"),
            (
                "String to replace not found in file.\nString: PRIVATE",
                "failed",
                "The text to replace must match once",
            ),
            ("PRIVATE", "failed", "Open the original client for details"),
            ("", "failed", "Open the original client for details"),
        ] {
            assert_eq!(failure(message), json!({"status":status,"error":reason}));
        }
        // A failed command's output can say anything, so only its code counts.
        assert_eq!(
            failure("Exit code 101\npermission denied PRIVATE"),
            json!({"status":"failed","exitCode":101})
        );
    }
}
