//! Names and status of the MCP servers each client already has.
//! Commands, URLs, sign-ins and errors stay with the client. No function here returns one.
//!
//! Every function returns the same snapshot:
//! `{harness, state, checked_ms, complete, workers, servers: [{name, status, tools?, plugin?}]}`.
//! - `state` is `ok`, `missing` (not installed), `timeout`, `config` (bad settings file) or `failed`.
//! - `complete` is false when part of the answer was not understood, so `servers` can be short.
//! - `status` is `connected`, `configured` (listed but not tested), `auth`, `approval`, `denied`,
//!   `disabled`, `unchecked` (the client does not trust the folder), `failed` or `unknown`.
//! - `tools` holds bare tool names. It is absent when the client did not report them.
//! - `plugin` marks a server listed by an enabled Antigravity plugin.
//! - `plugins_unavailable` is true if Antigravity's plugin list could not be read.
//! - `workers` says which Heldout workers can reach these servers (`all`, `full` or `none`).
//!
//! A check also sets `rosetta` when the client is an Intel program on a Mac with Apple silicon.
use crate::{chip, harness, local, now_ms};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{env, ffi::OsStr, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    time::{Instant, timeout_at},
};

// Claude Code starts each server it has approved and waits for an answer.
const TIMEOUT: Duration = Duration::from_secs(60);
const MAX_OUTPUT: u64 = 256 * 1024;
const MAX_SERVERS: usize = 128;
const MAX_TOOLS: usize = 1024;
const EMPTY: &str = "No MCP servers configured";

/// Clients whose workers can reach your own servers: (client, standard worker, full access worker).
/// Every other worker gets only the Heldout server. The launch flags in `harness.rs` decide this.
const WORKERS: [(&str, bool, bool); 3] = [
    ("codex", false, false),
    ("claude", false, true),
    ("agy", true, true),
];

// What Claude Code 2.1.352 prints after its mark. A bare "Connected" is handled first, because
// "Connected · tools fetch failed" leaves nothing to call.
const CLAUDE_STATES: [(&str, &str); 9] = [
    ("Connected ", "failed"),
    ("Needs authentication", "auth"),
    ("Pending approval", "approval"),
    ("Rejected", "denied"),
    ("Disabled", "disabled"),
    ("Not checked", "unchecked"),
    ("Not configured", "failed"),
    ("Failed to connect", "failed"),
    ("Connection error", "failed"),
];

pub(crate) fn worker_reaches(harness: &str, full: bool) -> bool {
    WORKERS.iter().any(|(name, standard, elevated)| {
        *name == harness && if full { *elevated } else { *standard }
    })
}

/// Ask for the client's servers in a workspace the user opened, and only when they ask.
/// Claude Code can start approved servers there. The snapshot also names the `workspace` by its ID.
/// Fails only for another client or a bad workspace.
pub async fn discover(harness: &str, cwd: &Path) -> Result<Value> {
    discover_in(&env::var_os("PATH").unwrap_or_default(), harness, cwd, None).await
}

/// As `discover`, with the PATH the desktop resolved. Apps opened from Finder start with a short one.
pub async fn discover_in(
    path: &OsStr,
    harness: &str,
    cwd: &Path,
    exe: Option<&Path>,
) -> Result<Value> {
    check(path, harness, cwd, exe, TIMEOUT).await
}

async fn check(
    path: &OsStr,
    harness: &str,
    cwd: &Path,
    exe: Option<&Path>,
    limit: Duration,
) -> Result<Value> {
    ensure!(
        matches!(harness, "claude" | "agy"),
        "Only Claude Code and Antigravity can be checked here."
    );
    let workspace = local::workspace_id(cwd)?;
    let root = cwd.canonicalize()?;
    let client = harness::desktop_harness(harness, "", exe, path, &root).await;
    let args: &[&str] = if harness == "agy" {
        &["--no-server", "mcp", "list"]
    } else {
        &["mcp", "list"]
    };
    let deadline = Instant::now() + limit;
    let mut plugins_unavailable = false;
    let (state, list) = match &client {
        Err(_) => ("missing", Listing::default()),
        Ok(client) => match timeout_at(deadline, ask(&client.exe, &client.path, &root, args)).await
        {
            Err(_) => ("timeout", Listing::default()),
            Ok(Reply::Config) if harness == "agy" => ("config", Listing::default()),
            Ok(Reply::Config | Reply::Failed) => ("failed", Listing::default()),
            Ok(Reply::Ok(text)) => {
                let mut list = read(harness, &text);
                if harness == "agy" {
                    let args = &["--no-server", "plugin", "list", "--json"];
                    let plugins = ask(&client.exe, &client.path, &root, args);
                    plugins_unavailable = match timeout_at(deadline, plugins).await {
                        Ok(Reply::Ok(json)) => list.plugins(&json).is_err(),
                        _ => true,
                    };
                    list.complete &= !plugins_unavailable;
                }
                ("ok", list)
            }
        },
    };
    let mut view = snapshot(harness, state, list);
    if plugins_unavailable {
        view["plugins_unavailable"] = true.into();
    }
    view["workspace"] = workspace.into();
    view["rosetta"] = client
        .is_ok_and(|client| chip::needs_rosetta(&client.exe, &client.path))
        .into();
    Ok(view)
}

/// A check can start servers of its own. Stop the whole group however the check ends.
struct Group(i32);
impl Drop for Group {
    fn drop(&mut self) {
        if self.0 > 1 {
            // SAFETY: only the private group created for this check is targeted.
            unsafe { libc::kill(-self.0, libc::SIGKILL) };
        }
    }
}

enum Reply {
    Ok(String),
    Config,
    Failed,
}

async fn read_bounded(pipe: impl tokio::io::AsyncRead + Unpin) -> std::result::Result<Vec<u8>, ()> {
    let mut text = Vec::new();
    pipe.take(MAX_OUTPUT + 1)
        .read_to_end(&mut text)
        .await
        .map_err(|_| ())?;
    if text.len() as u64 > MAX_OUTPUT {
        return Err(());
    }
    Ok(text)
}

/// The client's errors can quote its configuration, so stderr is read bounded, classified and dropped.
async fn ask(exe: &Path, path: &OsStr, root: &Path, args: &[&str]) -> Reply {
    let mut command = Command::new(exe);
    harness::clean_env(&mut command);
    for name in ["HELDOUT_RUN", "HELDOUT_AGENT", "FORCE_COLOR"] {
        command.env_remove(name);
    }
    let Ok(mut child) = command
        .args(args)
        .current_dir(root)
        .env("PATH", path)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
    else {
        return Reply::Failed;
    };
    let Some(pid) = child.id() else {
        return Reply::Failed;
    };
    let _group = Group(pid as i32);
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Reply::Failed;
    };
    let Ok((out, err)) = tokio::try_join!(read_bounded(stdout), read_bounded(stderr)) else {
        return Reply::Failed;
    };
    let Ok(status) = child.wait().await else {
        return Reply::Failed;
    };
    if !status.success() {
        let err = String::from_utf8_lossy(&err);
        let config =
            err.to_ascii_lowercase().contains("failed to parse") && err.contains("mcp_config.json");
        return if config { Reply::Config } else { Reply::Failed };
    }
    Reply::Ok(String::from_utf8_lossy(&out).into_owned())
}

#[derive(Default)]
struct Listing {
    servers: Vec<Value>,
    complete: bool,
}

impl Listing {
    /// Keep the first row for a name. An odd name, a repeat or a very long list is never shown as complete.
    fn add(&mut self, name: &str, status: &str, tools: Option<Vec<String>>) -> Option<&mut Value> {
        if !label(name)
            || self.servers.len() == MAX_SERVERS
            || self.servers.iter().any(|row| row["name"] == name)
        {
            self.complete = false;
            return None;
        }
        let mut row = json!({"name":name,"status":status});
        if let Some(tools) = tools {
            row["tools"] = tools.into();
        }
        self.servers.push(row);
        self.servers.last_mut()
    }

    // `agy mcp list` omits plugins. Ask the client which ones are enabled without opening their
    // configuration files. The plugin list reports names, never individual server health.
    fn plugins(&mut self, text: &str) -> serde_json::Result<()> {
        #[derive(serde::Deserialize)]
        struct Plugin {
            enabled: bool,
            #[serde(default, rename = "mcpServers")]
            servers: Vec<String>,
        }
        let plugins = serde_json::from_str::<Vec<Plugin>>(text)?;
        for plugin in plugins.into_iter().filter(|plugin| plugin.enabled) {
            for name in plugin.servers {
                if let Some(row) = self.add(&name, "configured", None) {
                    row["plugin"] = true.into();
                }
            }
        }
        Ok(())
    }
}

fn snapshot(harness: &str, state: &str, list: Listing) -> Value {
    let workers = if worker_reaches(harness, false) {
        "all"
    } else if worker_reaches(harness, true) {
        "full"
    } else {
        "none"
    };
    json!({"harness":harness,"state":state,"checked_ms":now_ms(),
        "complete":list.complete,"workers":workers,"servers":list.servers})
}

/// Slashes and equals signs are refused, so a path, URL or setting cannot pass for a name.
fn label(name: &str) -> bool {
    name.trim() == name
        && (1..=80).contains(&name.chars().count())
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || " _-.:@&()+,'".contains(c))
}

/// Rows start after a fixed heading. A value can hold a line break, so stop at the first line that is
/// not a whole row. The rest of that value must never read as another server.
fn read(harness: &str, text: &str) -> Listing {
    let heading = if harness == "claude" {
        "Checking MCP server health"
    } else {
        "NAME"
    };
    let mut lines = text.lines().map(str::trim_end).filter(|s| !s.is_empty());
    let mut list = Listing::default();
    let Some(head) = lines.find(|line| {
        let line = line.trim_start();
        line.starts_with(heading) || line.starts_with(EMPTY)
    }) else {
        return list;
    };
    list.complete = true;
    if head.trim_start().starts_with(EMPTY) {
        return list;
    }
    for line in lines {
        let row = if harness == "claude" {
            claude_row(line)
        } else {
            agy_row(line, head)
        };
        let Some((name, status)) = row else {
            list.complete = false;
            break;
        };
        list.add(name, status, None);
    }
    list.complete &= !list.servers.is_empty();
    list
}

/// Claude Code prints `name: target - mark status`. The target can hold a token, so it is dropped here.
fn claude_row(line: &str) -> Option<(&str, &'static str)> {
    let (name, rest) = line.split_once(": ")?;
    let (_, state) = rest.rsplit_once(" - ")?;
    let state = state.trim_start_matches(|c: char| !c.is_ascii_alphabetic());
    if state == "Connected" {
        return Some((name, "connected"));
    }
    CLAUDE_STATES
        .iter()
        .find(|(text, _)| state.starts_with(text))
        .map(|(_, status)| (name, *status))
}

/// Antigravity prints NAME, TYPE, STATUS and COMMAND/URL from its settings and tests nothing, so an
/// enabled server is only `configured`. The last column is dropped here.
fn agy_row<'a>(line: &'a str, head: &str) -> Option<(&'a str, &'static str)> {
    let [name, kind, state] = cells(line, head)?;
    if kind.is_empty() || !kind.chars().all(|c| c.is_ascii_alphabetic() || c == '-') {
        return None;
    }
    let state = state.to_ascii_lowercase();
    let status = if state.starts_with("enabled") {
        "configured"
    } else if state.starts_with("disabled") {
        "disabled"
    } else if state.is_empty() {
        return None;
    } else {
        "unknown"
    };
    Some((name, status))
}

/// The first three cells. Columns are split by tabs, or line up under the heading in whole characters.
fn cells<'a>(line: &'a str, head: &str) -> Option<[&'a str; 3]> {
    if head.contains('\t') {
        let mut parts = line.splitn(4, '\t').map(str::trim);
        return Some([parts.next()?, parts.next()?, parts.next()?]);
    }
    let start = |title: &str| {
        let column = head[..head.find(title)?].chars().count();
        let at = line
            .char_indices()
            .nth(column)
            .map_or(line.len(), |(i, _)| i);
        // A column follows a gap. Text running across it belongs to a longer value.
        (at == line.len() || line[..at].ends_with(' ')).then_some(at)
    };
    let (kind, state, target) = (start("TYPE")?, start("STATUS")?, start("COMMAND/URL")?);
    Some([
        line[..kind].trim(),
        line.get(kind..state)?.trim(),
        line.get(state..target)?.trim(),
    ])
}

fn bare_tools<'a>(names: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut names: Vec<_> = names
        .filter(|name| {
            (1..=128).contains(&name.len())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
        })
        .map(str::to_owned)
        .collect();
    names.sort();
    names.dedup();
    names.truncate(MAX_TOOLS);
    names
}

/// What Codex reports through `mcpServerStatus/list`. Pass one page's result, its `data` array or the
/// joined rows of every page. Descriptions, schemas and resources are dropped.
pub fn codex_page(data: &Value) -> Value {
    let rows = data.as_array().or_else(|| data["data"].as_array());
    let mut list = Listing {
        complete: rows.is_some(),
        ..Default::default()
    };
    for row in rows.into_iter().flatten() {
        let name = row["name"].as_str().unwrap_or_default();
        let prefix = format!("mcp__{name}__");
        let tools = row["tools"].as_object().into_iter().flat_map(|t| t.keys());
        let tools = bare_tools(tools.map(|tool| tool.strip_prefix(&prefix).unwrap_or(tool)));
        let status = if row["authStatus"] == "notLoggedIn" {
            "auth"
        } else if tools.is_empty() {
            "configured"
        } else {
            "connected"
        };
        list.add(name, status, Some(tools));
    }
    let state = if rows.is_some() { "ok" } else { "failed" };
    snapshot("codex", state, list)
}

/// What one Claude Code session can use, from its stream-json `system` `init` event.
/// Unlike `discover` this names tools, so the router can match an exact operation.
pub fn claude_session(init: &Value) -> Value {
    let servers = init["mcp_servers"].as_array();
    let tools = init["tools"].as_array();
    let reported = servers.is_some() && tools.is_some();
    let prefixes: Vec<_> = servers
        .into_iter()
        .flatten()
        .map(|row| claude_prefix(row["name"].as_str().unwrap_or_default()))
        .collect();
    let mut list = Listing {
        complete: reported,
        ..Default::default()
    };
    for (row, prefix) in servers.into_iter().flatten().zip(&prefixes) {
        let status = match row["status"].as_str() {
            Some("connected") => "connected",
            Some("needs-auth") => "auth",
            Some("disabled") => "disabled",
            Some("failed") => "failed",
            _ => "unknown",
        };
        let own = tools.into_iter().flatten().filter_map(|tool| {
            let tool = tool.as_str()?;
            // `a` and `a__b` share a start. The longer server name owns the tool.
            let longer = |p: &String| p.len() > prefix.len() && tool.starts_with(p.as_str());
            if prefixes.iter().any(longer) {
                None
            } else {
                tool.strip_prefix(prefix.as_str())
            }
        });
        list.add(
            row["name"].as_str().unwrap_or_default(),
            status,
            Some(bare_tools(own)),
        );
    }
    snapshot("claude", if reported { "ok" } else { "failed" }, list)
}

/// Claude Code builds a tool's full name from the server name, with other characters replaced.
fn claude_prefix(server: &str) -> String {
    let mut name: String = server
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if server.starts_with("claude.ai ") {
        let words: Vec<_> = name.split('_').filter(|word| !word.is_empty()).collect();
        name = words.join("_");
    }
    format!("mcp__{name}__")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Read, os::unix::fs::PermissionsExt};
    use tokio::time::timeout;

    fn rows(view: &Value) -> Vec<(&str, &str)> {
        view["servers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                (
                    row["name"].as_str().unwrap(),
                    row["status"].as_str().unwrap(),
                )
            })
            .collect()
    }

    fn listed(harness: &str, text: &str) -> Value {
        snapshot(harness, "ok", read(harness, text))
    }

    #[test]
    fn claude_rows_keep_only_the_name_and_a_known_status() {
        let view = listed(
            "claude",
            "Checking MCP server health…\n\n\
             github: https://user:PRIVATE@example.org/mcp?key=PRIVATE (HTTP) - ✔ Connected\n\
             plugin:docs:search: npx -y server --token PRIVATE - ✔ Connected\n\
             claude.ai Google Drive: https://example.org/PRIVATE - ! Needs authentication\n\
             tools: run - me - ! Connected · tools fetch failed\n\
             project: ./PRIVATE - ⏸ Pending approval (run `claude` here and approve when asked)\n\
             refused: ./PRIVATE - ✘ Rejected (see settings)\n\
             paused: ./PRIVATE - ⊘ Disabled for this project (re-enable via /mcp)\n\
             folder: ./PRIVATE - - Not checked (folder not trusted; run `claude` here)\n\
             blank:  - - Not configured\n\
             down: ./PRIVATE - ✘ Failed to connect\n",
        );
        assert_eq!(
            rows(&view),
            [
                ("github", "connected"),
                ("plugin:docs:search", "connected"),
                ("claude.ai Google Drive", "auth"),
                ("tools", "failed"),
                ("project", "approval"),
                ("refused", "denied"),
                ("paused", "disabled"),
                ("folder", "unchecked"),
                ("blank", "failed"),
                ("down", "failed"),
            ]
        );
        assert_eq!(view["complete"], true);
        assert!(!view.to_string().contains("PRIVATE"));
        assert!(!view.to_string().contains("example.org"));
    }

    #[test]
    fn a_value_that_spans_lines_cannot_add_a_server_or_leak_its_tail() {
        let head = "Checking MCP server health...\n\nfirst: run - ✓ Connected\n";
        for tail in [
            // The second line of an argument imitates a healthy server.
            "shell: sh -c one\nPRIVATE: two - ✓ Connected\n",
            "shell: sh -c one - two\nPRIVATE: three - ✓ Connected\n",
            "shell: run - ✓ Something new\nPRIVATE: two - ✓ Connected\n",
            "  PRIVATE\n",
        ] {
            let view = listed("claude", &format!("{head}{tail}"));
            assert_eq!(rows(&view), [("first", "connected")], "{tail}");
            assert_eq!(view["complete"], false);
            assert!(!view.to_string().contains("PRIVATE"));
        }
        // A readable row with an unsafe name is dropped, and the list says so.
        for name in [
            "https://PRIVATE",
            "KEY=PRIVATE",
            "PRIVATE\u{202e}",
            " PRIVATE",
            "",
        ] {
            let view = listed("claude", &format!("{head}{name}: run - ✓ Connected\n"));
            assert_eq!(rows(&view), [("first", "connected")], "{name}");
            assert_eq!(view["complete"], false);
        }
        let repeat = listed(
            "claude",
            &format!("{head}first: run - ✘ Failed to connect\n"),
        );
        assert_eq!(rows(&repeat), [("first", "connected")]);
        assert_eq!(repeat["complete"], false);
    }

    #[test]
    fn only_an_explicit_empty_answer_counts_as_no_servers() {
        let claude = "No MCP servers configured. Use `claude mcp add` to add a server.\n";
        for (harness, text, complete) in [
            ("claude", claude, true),
            ("agy", "  No MCP servers configured.\n", true),
            ("claude", "", false),
            ("claude", "Checking MCP server health…\n\n", false),
            ("claude", "PRIVATE: run - ✓ Connected\n", false),
            ("agy", "NAME  TYPE  STATUS  COMMAND/URL\n", false),
            ("agy", "NAME  KIND\nPRIVATE  stdio\n", false),
        ] {
            let view = listed(harness, text);
            assert_eq!(view["servers"], json!([]), "{text}");
            assert_eq!(view["complete"], complete, "{text}");
        }
    }

    #[test]
    fn antigravity_columns_are_read_by_position_and_never_past_status() {
        let aligned = "A new version is available\n\
            NAME       TYPE   STATUS    COMMAND/URL\n\
            files      stdio  enabled   npx server --key PRIVATE enabled\n\
            büro 文     http   disabled  https://example.org/PRIVATE\n\
            later      sse    waiting   https://example.org/PRIVATE\n";
        let expected = [
            ("files", "configured"),
            ("büro 文", "disabled"),
            ("later", "unknown"),
        ];
        let view = listed("agy", aligned);
        assert_eq!(rows(&view), expected);
        assert_eq!(view["complete"], true);
        assert!(!view.to_string().contains("PRIVATE"));

        let tabs = "NAME\tTYPE\tSTATUS\tCOMMAND/URL\nfiles\tstdio\tenabled\tnpx\tPRIVATE\n";
        assert_eq!(rows(&listed("agy", tabs)), [("files", "configured")]);

        let broken = format!(
            "{aligned}PRIVATE second line of a command enabled\nlast       stdio  enabled   x\n"
        );
        let view = listed("agy", &broken);
        assert_eq!(rows(&view), expected);
        assert_eq!(view["complete"], false);
        assert!(!view.to_string().contains("PRIVATE"));
    }

    #[test]
    fn codex_pages_keep_names_sign_in_state_and_bare_tool_names() {
        let data = json!([
            {"name":"github","authStatus":"oAuth","resources":[{"uri":"file:///PRIVATE"}],
             "tools":{"mcp__github__create_issue":{"description":"PRIVATE"},"close_issue":{"inputSchema":"PRIVATE"},"bad/name":{}}},
            {"name":"linear","authStatus":"notLoggedIn","tools":{"list":{}}},
            {"name":"slow","authStatus":"unsupported","tools":{}},
        ]);
        let page = codex_page(&data);
        assert_eq!(
            page["servers"],
            json!([
                {"name":"github","status":"connected","tools":["close_issue","create_issue"]},
                {"name":"linear","status":"auth","tools":["list"]},
                {"name":"slow","status":"configured","tools":[]},
            ])
        );
        assert_eq!(page["harness"], "codex");
        assert!(!page.to_string().contains("PRIVATE"));
        let result = codex_page(&json!({"data":data,"nextCursor":"PRIVATE"}));
        assert_eq!(result["servers"], page["servers"]);
        assert!(!result.to_string().contains("PRIVATE"));

        let odd = codex_page(&json!([{"name":"a/PRIVATE"},{"tools":{}}]));
        assert_eq!(
            (&odd["servers"], &odd["complete"]),
            (&json!([]), &json!(false))
        );
        let failed = codex_page(&json!({"error":"PRIVATE"}));
        assert_eq!(
            (&failed["state"], &failed["servers"]),
            (&json!("failed"), &json!([]))
        );
    }

    #[test]
    fn a_claude_session_gives_each_server_its_own_tools() {
        let view = claude_session(&json!({"type":"system","subtype":"init","cwd":"PRIVATE",
            "mcp_servers":[{"name":"a","status":"connected"},{"name":"a__b","status":"connected"},
                {"name":"claude.ai Google Drive","status":"connected"},{"name":"mail","status":"needs-auth"},
                {"name":"new","status":"PRIVATE"}],
            "tools":["Bash","mcp__a__read","mcp__a__b__write","mcp__claude_ai_Google_Drive__search"]}));
        assert_eq!(
            view["servers"],
            json!([
                {"name":"a","status":"connected","tools":["read"]},
                {"name":"a__b","status":"connected","tools":["write"]},
                {"name":"claude.ai Google Drive","status":"connected","tools":["search"]},
                {"name":"mail","status":"auth","tools":[]},
                {"name":"new","status":"unknown","tools":[]},
            ])
        );
        assert!(!view.to_string().contains("PRIVATE"));
        assert_eq!(
            claude_session(&json!({"mcp_servers":[]}))["state"],
            "failed"
        );
    }

    #[test]
    fn worker_access_matches_the_launch_flags() {
        // These flags keep your servers out of a worker. The tests beside the flags cover when each applies.
        let source = include_str!("harness.rs");
        let launch = source.split("#[cfg(test)]").next().unwrap();
        for flag in [
            "--strict-mcp-config",
            "--ignore-user-config",
            "\"apps\"",
            "\"plugins\"",
        ] {
            assert_eq!(launch.matches(flag).count(), 1, "{flag}");
        }
        let reach =
            |full| ["codex", "claude", "agy", "other"].map(|name| worker_reaches(name, full));
        assert_eq!(reach(false), [false, false, true, false]);
        assert_eq!(reach(true), [false, true, true, false]);
        for (client, workers) in [("codex", "none"), ("claude", "full"), ("agy", "all")] {
            assert_eq!(listed(client, EMPTY)["workers"], workers);
        }
    }

    fn client(dir: &Path, name: &str, script: &str) {
        let exe = dir.join(name);
        fs::write(&exe, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[tokio::test]
    async fn antigravity_merges_only_names_from_enabled_plugins() {
        let (bin, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let global = "NAME     TYPE   STATUS    COMMAND/URL\nreports  stdio  disabled  PRIVATE";
        for (servers, plugins, expected, complete, unavailable) in [
            (
                EMPTY,
                r#"echo '[{"enabled":true,"path":"PRIVATE","mcpServers":["maps","trails"]},
                {"enabled":false,"mcpServers":["PRIVATE"]},{"enabled":true}]'"#,
                vec![("maps", "configured"), ("trails", "configured")],
                true,
                false,
            ),
            (
                global,
                r#"echo '[{"enabled":true,"mcpServers":["reports","docs","https://PRIVATE"]}]'"#,
                vec![("reports", "disabled"), ("docs", "configured")],
                false,
                false,
            ),
            (
                global,
                r#"echo '[{"enabled":true,"mcpServers":[{"name":"PRIVATE"}]}]'"#,
                vec![("reports", "disabled")],
                false,
                true,
            ),
            (
                global,
                "echo PRIVATE >&2; exit 1",
                vec![("reports", "disabled")],
                false,
                true,
            ),
        ] {
            let script = format!(
                r#"case "$*" in
                "--no-server mcp list") echo '{servers}' ;;
                "--no-server plugin list --json") {plugins} ;;
                *) exit 1 ;;
            esac"#
            );
            client(bin.path(), "agy", &script);
            let view = discover_in(bin.path().as_os_str(), "agy", root.path(), None)
                .await
                .unwrap();
            assert_eq!(rows(&view), expected);
            assert_eq!(view["complete"], complete);
            assert_eq!(view["plugins_unavailable"] == true, unavailable);
            for row in view["servers"].as_array().unwrap() {
                assert_eq!(row["plugin"] == true, row["name"] != "reports");
            }
            assert!(!view.to_string().contains("PRIVATE"));
        }
    }

    #[tokio::test]
    async fn a_check_runs_the_native_list_in_the_workspace_and_hides_its_errors() {
        let (bin, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let work = root.path().join("project");
        fs::create_dir(&work).unwrap();
        client(
            bin.path(),
            "claude",
            r#"[ "$*" = "mcp list" ] && [ -z "$HELDOUT_RUN$HELDOUT_AGENT" ] || exit 3
echo "Checking MCP server health..."
echo "${PWD##*/}: run --key PRIVATE - ✓ Connected"
echo PRIVATE >&2"#,
        );
        client(bin.path(), "agy", "echo PRIVATE; echo PRIVATE >&2; exit 1");
        let path = bin.path().as_os_str();
        let view = discover_in(path, "claude", &work, None).await.unwrap();
        assert_eq!(rows(&view), [("project", "connected")]);
        assert_eq!(
            (&view["state"], &view["complete"]),
            (&json!("ok"), &json!(true))
        );
        assert_eq!(view["workspace"], local::workspace_id(&work).unwrap());
        assert!(now_ms() - view["checked_ms"].as_i64().unwrap() < 60_000);
        assert!(!view.to_string().contains("PRIVATE"));

        let failed = discover_in(path, "agy", &work, None).await.unwrap();
        assert_eq!(
            (&failed["state"], &failed["servers"]),
            (&json!("failed"), &json!([]))
        );
        assert!(!failed.to_string().contains("PRIVATE"));

        for (harness, cwd) in [("codex", work.as_path()), ("claude", Path::new("project"))] {
            assert!(discover_in(path, harness, cwd, None).await.is_err());
        }
    }

    #[tokio::test]
    async fn a_client_from_the_workspace_is_never_run() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("node_modules/.bin");
        fs::create_dir_all(&bin).unwrap();
        client(&bin, "claude", ": > \"$0.ran\"");
        let other = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(bin.join("claude"), other.path().join("claude")).unwrap();
        fs::write(other.path().join("agy"), "").unwrap();
        let path = env::join_paths([bin.as_path(), Path::new("."), other.path()]).unwrap();
        for name in ["claude", "agy"] {
            let view = discover_in(&path, name, root.path(), None).await.unwrap();
            assert_eq!(view["state"], "missing");
        }
        assert!(!bin.join("claude.ran").exists());
    }

    #[tokio::test]
    async fn a_stalled_or_endless_check_stops_with_everything_it_started() {
        let (bin, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let pipe = bin.path().join("pipe");
        let made = std::process::Command::new("mkfifo").arg(&pipe).status();
        assert!(made.unwrap().success());
        // The client starts a server that holds the pipe open, then never answers.
        client(
            bin.path(),
            "claude",
            "/bin/sleep 60 > \"${0%/*}/pipe\" & wait",
        );
        client(bin.path(), "agy", "while :; do echo NAME; done");
        let path = bin.path().as_os_str();
        let stalled = check(path, "claude", root.path(), None, Duration::ZERO)
            .await
            .unwrap();
        assert_eq!(
            (&stalled["state"], &stalled["servers"]),
            (&json!("timeout"), &json!([]))
        );
        let endless = check(path, "agy", root.path(), None, TIMEOUT)
            .await
            .unwrap();
        assert_eq!(endless["state"], "failed");

        // Dropping the check, as closing the window does, also ends the server it started.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        std::thread::spawn(move || {
            let mut end = fs::File::open(pipe).unwrap();
            let _ = tx.send("held");
            let _ = end.read_to_end(&mut Vec::new());
            let _ = tx.send("released");
        });
        let mut open = Box::pin(check(path, "claude", root.path(), None, TIMEOUT));
        tokio::select! {
            _ = &mut open => panic!("the client never answers"),
            word = rx.recv() => assert_eq!(word, Some("held")),
        }
        drop(open);
        let word = timeout(Duration::from_secs(20), rx.recv()).await;
        assert_eq!(word.expect("the server kept running"), Some("released"));
    }

    #[tokio::test]
    async fn antigravity_config_parse_error_classifies_as_config_and_drops_stderr_keys() {
        let (bin, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let work = root.path().join("project");
        fs::create_dir(&work).unwrap();
        let canary = "sk-live-FAKE_KEY_CANARY_987654321";

        // Broken ~/.gemini/config/mcp_config.json prints a parse error with a secret key on stderr.
        client(
            bin.path(),
            "agy",
            &format!(
                "echo 'failed to parse ~/.gemini/config/mcp_config.json: {canary} invalid character' >&2; exit 1"
            ),
        );
        let path = bin.path().as_os_str();
        let broken = discover_in(path, "agy", &work, None).await.unwrap();
        assert_eq!(
            (&broken["state"], &broken["complete"], &broken["servers"]),
            (&json!("config"), &json!(false), &json!([]))
        );
        let text = broken.to_string();
        assert!(!text.contains(canary));
        assert!(!text.contains("failed to parse"));
        assert!(!text.contains("mcp_config.json"));

        // Non-config stderr errors with a fake key stay failed and drop stderr.
        client(
            bin.path(),
            "agy",
            &format!("echo 'auth token {canary} invalid' >&2; exit 1"),
        );
        let other = discover_in(path, "agy", &work, None).await.unwrap();
        assert_eq!(other["state"], "failed");
        assert!(!other.to_string().contains(canary));

        // Missing either phrase stays failed, and Claude never maps to Antigravity config.
        client(
            bin.path(),
            "agy",
            "echo 'failed to parse something else' >&2; exit 1",
        );
        assert_eq!(
            discover_in(path, "agy", &work, None).await.unwrap()["state"],
            "failed"
        );
        client(
            bin.path(),
            "agy",
            "echo 'touched mcp_config.json' >&2; exit 1",
        );
        assert_eq!(
            discover_in(path, "agy", &work, None).await.unwrap()["state"],
            "failed"
        );
        client(
            bin.path(),
            "claude",
            "echo 'failed to parse mcp_config.json' >&2; exit 1",
        );
        assert_eq!(
            discover_in(path, "claude", &work, None).await.unwrap()["state"],
            "failed"
        );

        // Concurrent stdout + stderr larger than a pipe buffer (below MAX_OUTPUT) never deadlocks.
        client(
            bin.path(),
            "agy",
            &format!(
                "x=0123456789abcdef; x=$x$x$x$x$x$x$x$x; x=$x$x$x$x$x$x$x$x; \
                 i=0; while [ \"$i\" -lt 80 ]; do printf '%s' \"$x\"; printf '%s' \"$x\" >&2; i=$((i+1)); done; \
                 echo ' failed to parse mcp_config.json {canary}' >&2; exit 1"
            ),
        );
        let big = discover_in(path, "agy", &work, None).await.unwrap();
        assert_eq!(big["state"], "config");
        assert!(!big.to_string().contains(canary));

        // Endless stderr stops at MAX_OUTPUT without hanging or leaking keys.
        client(
            bin.path(),
            "agy",
            &format!("while :; do echo 'failed to parse mcp_config.json {canary}' >&2; done"),
        );
        let flooded = discover_in(path, "agy", &work, None).await.unwrap();
        assert_eq!(flooded["state"], "failed");
        assert!(!flooded.to_string().contains(canary));

        // Healthy agy after fixing config returns ok.
        client(
            bin.path(),
            "agy",
            r#"if [ "$2" = plugin ]; then echo '[]'; else echo 'No MCP servers configured.'; fi"#,
        );
        let healthy = discover_in(path, "agy", &work, None).await.unwrap();
        assert_eq!(
            (&healthy["state"], &healthy["complete"], &healthy["servers"]),
            (&json!("ok"), &json!(true), &json!([]))
        );
    }
}
