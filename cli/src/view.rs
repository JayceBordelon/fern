//! The viewer on the right of Fern Desktop. A driver only asks to open something. The daemon keeps
//! nothing, and Desktop resolves and verifies the path before it reads or shows anything.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

/// The Fern tool as Claude Code and Antigravity name it. It only changes the view, so the desktop
/// can answer yes when Claude Code asks about a valid call.
pub const TOOL: &str = "mcp__fern__show";

const FIELDS: [&str; 5] = ["path", "agent", "view", "line", "end_line"];
const MAX_PATH: usize = 4096;
const UNCLEAR: &str =
    "Name a path, a worker or both. view is file, diff or render, and lines count from 1.";

/// The `tools/list` entry. Offer it only to a driver that runs in Fern Desktop, because only Desktop
/// has a viewer.
pub fn tool() -> Value {
    serde_json::from_str(include_str!("../../prompts/show-tool.json")).unwrap()
}

/// Validates the driver's `show` call. Every error is safe to show the driver and repeats nothing
/// it sent.
pub fn acknowledge(args: &Value) -> Result<Value> {
    let all = args.as_object().context(UNCLEAR)?;
    ensure!(
        all.keys().all(|key| FIELDS.contains(&key.as_str())),
        UNCLEAR
    );
    let path = text(args, "path")?;
    let agent = text(args, "agent")?;
    ensure!(path.is_some() || agent.is_some(), UNCLEAR);
    ensure!(
        path.is_none_or(|p| p.len() <= MAX_PATH && !p.chars().any(char::is_control)),
        UNCLEAR
    );
    ensure!(agent.is_none_or(worker_id), UNCLEAR);
    ensure!(
        text(args, "view")?.is_none_or(|v| matches!(v, "file" | "diff" | "render")),
        UNCLEAR
    );
    let line = number(args, "line")?;
    let end = number(args, "end_line")?;
    ensure!(
        end.is_none_or(|end| line.is_some_and(|line| line <= end)),
        UNCLEAR
    );
    Ok(json!({"status":"requested"}))
}

fn worker_id(id: &str) -> bool {
    id.strip_prefix('w').is_some_and(|n| {
        !n.starts_with('0') && !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
    })
}

fn text<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>> {
    args.get(key)
        .map(|v| v.as_str().filter(|s| !s.trim().is_empty()).context(UNCLEAR))
        .transpose()
}

fn number(args: &Value, key: &str) -> Result<Option<u64>> {
    args.get(key)
        .map(|v| v.as_u64().filter(|&n| n > 0).context(UNCLEAR))
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_a_worker_or_both_open_and_nothing_else_does() {
        for good in [
            json!({"path":"src/main.rs"}),
            json!({"agent":"w2"}),
            json!({"path":"a.md","agent":"w12","view":"render"}),
            json!({"path":"a","view":"file","line":3,"end_line":3}),
        ] {
            assert_eq!(acknowledge(&good).unwrap()["status"], "requested", "{good}");
        }
        for bad in [
            json!({}),
            json!({"view":"diff"}),
            json!({"path":""}),
            json!({"path":"a\nb"}),
            json!({"path":"a".repeat(MAX_PATH + 1)}),
            json!({"agent":"lead"}),
            json!({"agent":"w0"}),
            json!({"path":"a","view":"run"}),
            json!({"path":"a","line":0}),
            json!({"path":"a","end_line":2}),
            json!({"path":"a","line":3,"end_line":2}),
            json!({"path":"a","script":"x"}),
            json!([]),
        ] {
            assert!(acknowledge(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_tool_offers_exactly_the_accepted_fields() {
        let tool = tool();
        let mut offered: Vec<_> = tool["inputSchema"]["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        offered.sort_unstable();
        let mut fields = FIELDS;
        fields.sort_unstable();
        assert_eq!(offered, fields);
        assert_eq!(
            TOOL,
            format!("mcp__fern__{}", tool["name"].as_str().unwrap())
        );
    }
}
