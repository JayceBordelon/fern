//! Fill the placeholders of the templates in `prompts/` and read the tool catalog there.
use serde_json::Value;

/// Replace each `(placeholder, value)` pair in one pass over the template.
///
/// Inserted values are never scanned again, so a value that names another placeholder stays
/// literal. A `HELDOUT_` word with no matching pair is left as written.
/// When one name is a prefix of another, the longer name is the placeholder.
pub(crate) fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(at) = rest.find("HELDOUT_") {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        // The longest name wins, so HELDOUT_TOOL is not cut short by a HELDOUT_TO listed first.
        let found = values
            .iter()
            .filter(|(name, _)| tail.starts_with(name))
            .max_by_key(|(name, _)| name.len());
        match found {
            Some((name, value)) => {
                out.push_str(value);
                rest = &tail[name.len()..];
            }
            None => {
                out.push_str("HELDOUT_");
                rest = &tail["HELDOUT_".len()..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The tools as an agent sees them, or with what only the Orchestrator has. Everything about grading
/// is in the second file, so that no agent hears of it.
pub(crate) fn tools(orchestrator: bool) -> Vec<Value> {
    let read = |text| -> Vec<Value> { serde_json::from_str(text).expect("tool catalog") };
    let mut tools = read(include_str!("../../prompts/tools.json"));
    if orchestrator {
        for more in read(include_str!("../../prompts/tools-orchestrator.json")) {
            match tools.iter_mut().find(|t| t["name"] == more["name"]) {
                Some(tool) => merge(tool, more),
                None => tools.push(more),
            }
        }
    }
    tools
}

/// Who asks for the tools.
#[derive(Clone, Copy, Default)]
pub(crate) struct Caller {
    pub(crate) run: bool,
    /// An agent, not the Orchestrator.
    pub(crate) agent: bool,
    /// An agent that may queue tasks of its own.
    pub(crate) queues: bool,
    /// Heldout sends messages to this Orchestrator, so it never waits for one.
    pub(crate) push: bool,
    pub(crate) desktop: bool,
}

impl Caller {
    /// The Orchestrator of a chat in the app.
    pub(crate) const DESKTOP: Self = Self {
        run: true,
        agent: false,
        queues: false,
        push: true,
        desktop: true,
    };
    /// An agent of a run, with the queue tools that the daemon leaves out at the depth limit.
    pub(crate) const AGENT: Self = Self {
        run: true,
        agent: true,
        queues: true,
        push: false,
        desktop: false,
    };
}

/// The tools the daemon offers this caller. Whatever has to name them, such as a permission list,
/// takes them from here.
pub(crate) fn offered(caller: Caller) -> Vec<Value> {
    let Caller {
        run,
        agent,
        queues,
        push,
        desktop,
    } = caller;
    let mut tools = tools(!agent);
    tools.retain(|tool| match tool["name"].as_str() {
        Some("roles_list" | "milestones") => true,
        Some("commit" | "say" | "worker_state" | "tell_parent" | "tell_worker") => agent && run,
        Some("task_done" | "note_search") => run,
        Some(
            "task_queue" | "task_list" | "task_release" | "task_retry" | "task_cancel"
            | "task_claim" | "worker_status" | "routing_guide",
        ) => run && (!agent || queues),
        Some("worker_wait") => !agent && run && !push,
        Some(
            "report_failure" | "queue_extend" | "refer_to_user" | "task_grade" | "task_amend"
            | "rubric_guide" | "note_save" | "note_delete",
        ) => !agent && run,
        _ => !agent,
    });
    if desktop {
        tools.extend([crate::handoff::tool(), crate::view::tool()]);
    }
    tools
}

/// Puts `more` over `into`. Objects are joined, everything else is replaced.
fn merge(into: &mut Value, more: Value) {
    match (into, more) {
        (Value::Object(into), Value::Object(more)) => {
            for (key, value) in more {
                merge(into.entry(key).or_insert(Value::Null), value);
            }
        }
        (into, more) => *into = more,
    }
}

#[cfg(test)]
mod tests {
    use super::fill;

    /// Every template under `prompts/` that the CLI fills, with the placeholders it must contain.
    const TEMPLATES: &[(&str, &[&str])] = &[
        (
            include_str!("../../prompts/worker.txt"),
            &["HELDOUT_AGENT_ID", "HELDOUT_ANSWER"],
        ),
        (
            include_str!("../../prompts/worker-workspace.txt"),
            &["HELDOUT_WORKSPACE", "HELDOUT_BRANCH", "HELDOUT_BASE"],
        ),
        (
            include_str!("../../prompts/reply-question.txt"),
            &["HELDOUT_FROM", "HELDOUT_SEQ"],
        ),
        (
            include_str!("../../prompts/reply-answer.txt"),
            &["HELDOUT_RE"],
        ),
        (include_str!("../../prompts/notes.txt"), &["HELDOUT_NOTES"]),
        (
            include_str!("../../prompts/questions-replied.txt"),
            &["HELDOUT_QUESTIONS"],
        ),
        (
            include_str!("../../prompts/message-corrected.txt"),
            &["HELDOUT_EARLIER"],
        ),
        (
            include_str!("../../prompts/switch-write.txt"),
            &["HELDOUT_MODEL"],
        ),
        (
            include_str!("../../prompts/switch-read.txt"),
            &[
                "HELDOUT_MODEL",
                "HELDOUT_ORIGIN",
                "HELDOUT_BRIEFING",
                "HELDOUT_TASKS",
                "HELDOUT_NEXT",
            ],
        ),
        (
            include_str!("../../prompts/question-sent.txt"),
            &["HELDOUT_SEQ", "HELDOUT_RECIPIENT"],
        ),
        (
            include_str!("../../prompts/nudge-no-answer.txt"),
            &["HELDOUT_TO", "HELDOUT_SEQ", "HELDOUT_TEXT"],
        ),
        (
            include_str!("../../prompts/workspace-copy.txt"),
            &["HELDOUT_LEAD", "HELDOUT_PATH"],
        ),
        (
            include_str!("../../prompts/workspace-shared.txt"),
            &["HELDOUT_LEAD"],
        ),
        (
            include_str!("../../prompts/handoff-brief.txt"),
            &["HELDOUT_SERVER", "HELDOUT_TOOL", "HELDOUT_ARGUMENTS"],
        ),
        (
            include_str!("../../prompts/earlier-work.txt"),
            &["HELDOUT_BRANCH", "HELDOUT_OPEN"],
        ),
        (
            include_str!("../../prompts/earlier-work-fresh.txt"),
            &["HELDOUT_OPEN"],
        ),
    ];

    /// The placeholder words in a template, in order of appearance.
    fn placeholders(template: &str) -> Vec<&str> {
        template
            .match_indices("HELDOUT_")
            .map(|(at, _)| {
                let rest = &template[at..];
                let len = rest
                    .find(|c: char| !(c.is_ascii_uppercase() || c == '_'))
                    .unwrap_or(rest.len());
                &rest[..len]
            })
            .collect()
    }

    #[test]
    fn each_placeholder_gets_its_own_value_and_nothing_else_changes() {
        let longer = "To HELDOUT_TO. Tool HELDOUT_TOOL.";
        type Values<'a> = &'a [(&'a str, &'a str)];
        let cases: &[(&str, &str, Values, &str)] = &[
            (
                "a value that names another placeholder stays literal",
                "HELDOUT_SERVER\nHELDOUT_TOOL\nHELDOUT_ARGUMENTS",
                &[
                    ("HELDOUT_SERVER", "HELDOUT_TOOL"),
                    ("HELDOUT_TOOL", "HELDOUT_ARGUMENTS"),
                    ("HELDOUT_ARGUMENTS", "{\"path\":\"HELDOUT_SERVER\"}"),
                ],
                "HELDOUT_TOOL\nHELDOUT_ARGUMENTS\n{\"path\":\"HELDOUT_SERVER\"}",
            ),
            (
                "a short name listed first does not cut a longer one",
                longer,
                &[("HELDOUT_TO", "w2"), ("HELDOUT_TOOL", "read")],
                "To w2. Tool read.",
            ),
            (
                "a long name listed first does not hide a shorter one",
                longer,
                &[("HELDOUT_TOOL", "read"), ("HELDOUT_TO", "w2")],
                "To w2. Tool read.",
            ),
            (
                "a word without a value stays as written",
                "Set HELDOUT_HOME for HELDOUT_TO.",
                &[("HELDOUT_TO", "w2")],
                "Set HELDOUT_HOME for w2.",
            ),
        ];
        let mut failed = Vec::new();
        for (name, template, values, wanted) in cases {
            let filled = fill(template, values);
            if filled != *wanted {
                failed.push(format!("{name}: expected {wanted:?}, got {filled:?}"));
            }
        }
        for (template, names) in TEMPLATES {
            let mut found = placeholders(template);
            found.sort_unstable();
            found.dedup();
            let mut wanted = names.to_vec();
            wanted.sort_unstable();
            let values: Vec<_> = names.iter().map(|name| (*name, "x")).collect();
            if found != wanted || fill(template, &values).contains("HELDOUT_") {
                failed.push(format!(
                    "{template:.40}: expected {wanted:?}, got {found:?}"
                ));
            }
        }
        assert!(failed.is_empty(), "prompts.rs\n{}", failed.join("\n"));
    }
}
