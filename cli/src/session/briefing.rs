//! What a new Orchestrator learns about the chat before it. The model before it writes that, or
//! Heldout puts a record together from what it stored.
use crate::store::{
    session::Record,
    tasks::{State, Task},
};

/// The longest text that goes to the new model. A client takes 128 KiB with everything around it.
const SIZE: usize = 64 * 1024;
/// What a record keeps of the user's messages, the newest first, and of each single text.
const SAID: usize = 32 * 1024;
const TEXT: usize = 4 * 1024;
const RESULT: usize = 400;
const TASKS: usize = 60;

/// What the model gets that is about to leave.
pub(super) fn request(next: &str) -> String {
    let template = include_str!("../../../prompts/switch-write.txt");
    crate::prompts::fill(template, &[("HELDOUT_MODEL", next)])
}

/// The first message for the new model. `solo` works without tasks, and `more` messages of the user follow.
pub(super) fn opening(before: &str, text: &str, written: bool, solo: bool, more: bool) -> String {
    let origin = match written {
        true => "It wrote this briefing for you.",
        false => {
            "It could not write a briefing, so Heldout put together what it stored about the chat."
        }
    };
    let tasks = match solo {
        true => "",
        false => " Tasks can have moved on since, so read task_list before you act on one.",
    };
    let next = match more {
        true => {
            "The user has already written the next message, and you get it right after this one. Only say in one \
             sentence that you have taken over."
        }
        false => {
            "Go on where the chat stopped. If work was cut off or an agreed step is due, do it. If it is the \
             user's turn, say in one or two sentences where things stand, and wait."
        }
    };
    let template = include_str!("../../../prompts/switch-read.txt").trim_end();
    let text = crate::prompts::fill(
        template,
        &[
            ("HELDOUT_MODEL", before),
            ("HELDOUT_ORIGIN", origin),
            ("HELDOUT_BRIEFING", text),
            ("HELDOUT_TASKS", tasks),
            ("HELDOUT_NEXT", next),
        ],
    );
    format!("<heldout source=\"switch\">\n{text}\n</heldout>")
}

/// A text as it may leave this chat: without keys, and not longer than a client takes.
pub(super) fn clean(text: &str) -> String {
    cut(&crate::handoff::without_keys(text.trim()), SIZE)
}

fn cut(text: &str, size: usize) -> String {
    if text.len() <= size {
        return text.to_owned();
    }
    let end = (0..=size).rev().find(|&at| text.is_char_boundary(at));
    format!("{} [cut]", &text[..end.unwrap_or_default()])
}

fn quote(text: &str) -> String {
    let lines: Vec<_> = text.lines().map(|line| format!("> {line}")).collect();
    lines.join("\n")
}

/// `questions` are the open ones: who asked, the number, the text and whether it waits on the user.
pub(super) fn record(
    before: &str,
    record: &Record,
    tasks: &[Task],
    questions: &[(String, i64, String, bool)],
) -> String {
    let mut parts = Vec::new();
    let mut room = SAID;
    let mut said = Vec::new();
    for text in record.said.iter().rev() {
        let text = quote(&cut(text.trim(), TEXT));
        if text.len() > room {
            break;
        }
        room -= text.len();
        said.push(text);
    }
    let left = record.said.len() - said.len();
    said.reverse();
    if left > 0 {
        said.insert(0, format!("{left} earlier messages are left out."));
    }
    if !said.is_empty() {
        let said = said.join("\n\n");
        parts.push(format!("## What the user wrote, oldest first\n\n{said}"));
    }
    if let Some(earlier) = &record.briefing {
        let earlier = quote(&cut(earlier, 2 * TEXT));
        parts.push(format!(
            "## The briefing that {before} or a model before it started from\n\n{earlier}"
        ));
    }
    if !record.replies.is_empty() {
        let replies: Vec<_> = record
            .replies
            .iter()
            .map(|r| quote(&cut(r, TEXT)))
            .collect();
        let replies = replies.join("\n\n");
        parts.push(format!("## The last replies of {before}\n\n{replies}"));
    }
    if !tasks.is_empty() {
        // The newest ones say more about where the work stands.
        let known = &tasks[tasks.len().saturating_sub(TASKS)..];
        let mut lines: Vec<_> = known.iter().map(task).collect();
        if known.len() < tasks.len() {
            let more = tasks.len() - known.len();
            lines.insert(0, format!("- {more} earlier tasks are left out."));
        }
        parts.push(format!("## Tasks\n\n{}", lines.join("\n")));
    }
    if !questions.is_empty() {
        let lines = questions.iter().map(|(agent, seq, text, user)| {
            let waits = if *user { ", passed on to the user" } else { "" };
            format!("- {agent} (#{seq}{waits}): {}", line(text, TEXT))
        });
        let lines = lines.collect::<Vec<_>>().join("\n");
        parts.push(format!("## Open questions of agents\n\n{lines}"));
    }
    clean(&parts.join("\n\n"))
}

fn line(text: &str, size: usize) -> String {
    cut(&text.split_whitespace().collect::<Vec<_>>().join(" "), size)
}

fn task(task: &Task) -> String {
    let state = match task.state {
        State::Queued => "queued",
        State::InProgress => "in progress",
        State::Done => "done",
        State::Failed => "failed",
        State::Cancelled => "cancelled",
    };
    let model = crate::commands::model_name(&task.model);
    let mut text = format!("- {} · {} · {model} · {state}", task.id, task.title);
    if let Some(agent) = &task.claimed_by {
        text += &format!(" · {agent}");
    }
    let end = task.result.as_ref().or(task.reason.as_ref());
    if let Some(end) = end {
        text += &format!(": {}", line(end, RESULT));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_keeps_the_newest_messages_and_holds_no_key() {
        let long = format!("old {}", "x".repeat(TEXT));
        let mut said = vec![long; 12];
        said.push("Use port 90.\nNot 80, key ghp_abcdefghijklmnop1234.".into());
        let done = Task {
            id: "t1".into(),
            title: "Move the port".into(),
            model: "claude-opus-5-6".into(),
            state: State::Done,
            claimed_by: Some("w1".into()),
            result: Some("Moved.\nTests pass.".into()),
            ..Default::default()
        };
        let stored = Record {
            said,
            replies: vec!["The port is moved.".into()],
            briefing: Some("The user moves ports.".into()),
        };
        let asks = [("w2".to_owned(), 7, "Which\nhost?".to_owned(), true)];
        let text = record("Opus 5.6", &stored, &[done], &asks);
        assert!(
            text.starts_with("## What the user wrote, oldest first\n\n5 earlier messages"),
            "{text}"
        );
        for part in [
            "> Use port 90.\n> Not 80, key [key removed].",
            "> The user moves ports.",
            "## The last replies of Opus 5.6\n\n> The port is moved.",
            "- t1 · Move the port · Opus 5.6 · done · w1: Moved. Tests pass.",
            "- w2 (#7, passed on to the user): Which host?",
        ] {
            assert!(text.contains(part), "{part} in {text}");
        }
        assert!(text.len() < SIZE);
        assert_eq!(record("Opus 5.6", &Record::default(), &[], &[]), "");
    }

    #[test]
    fn the_new_model_hears_who_led_before_and_what_comes_next() {
        let text = opening("Opus 5.6", "HELDOUT_NEXT stays.", false, true, true);
        assert!(text.contains("Opus 5.6 led it until now."), "{text}");
        assert!(
            text.contains("<briefing>\nHELDOUT_NEXT stays.\n</briefing>"),
            "{text}"
        );
        assert!(
            !text.contains("task_list") && text.contains("right after this one"),
            "{text}"
        );
        assert!(request("Neon").starts_with("The user has chosen Neon to"));
    }
}
