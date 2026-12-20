//! The specialties `worker_start` accepts and the guidance each adds to a worker's brief.
//! A specialty names the kind of work. It never changes the role, the access or the model.
use anyhow::{Result, bail};
use serde_json::Value;

pub(super) struct Specialist {
    pub name: &'static str,
    pub guidance: &'static str,
}

/// Every name `worker_start` accepts, lowercase. The garden draws one portrait for each.
pub(super) static SPECIALISTS: [Specialist; 15] = [
    Specialist {
        name: "researcher",
        guidance: "Prefer primary sources and cite one for each claim. Separate what you found from what you infer, and note what you could not confirm.",
    },
    Specialist {
        name: "coder",
        guidance: "Write in the style the code already uses. Keep the diff small, handle failure paths and run the project's checks.",
    },
    Specialist {
        name: "reviewer",
        guidance: "Read the whole diff in context. Report bugs and broken rules first with file and line references, and leave style nits last.",
    },
    Specialist {
        name: "debugger",
        guidance: "Reproduce the problem first and find the root cause before changing code. Report the cause, the evidence and the smallest fix.",
    },
    Specialist {
        name: "tester",
        guidance: "Test observable behavior. Cover edge and failure cases, keep tests deterministic and say which checks you ran.",
    },
    Specialist {
        name: "profiler",
        guidance: "Measure before and after on a realistic case. Fix the biggest cost first and report the numbers.",
    },
    Specialist {
        name: "designer",
        guidance: "Match the project's visual language and tokens. Check the result as rendered, including spacing, states and contrast.",
    },
    Specialist {
        name: "writer",
        guidance: "Write for a reader new to the project. Keep it short and plain, and check every command, path and claim against the source.",
    },
    Specialist {
        name: "animator",
        guidance: "Keep motion purposeful and brief. Check the timing frame by frame, let things rest between actions and respect reduced motion.",
    },
    Specialist {
        name: "planner",
        guidance: "Break the goal into ordered steps that each have a check. Flag risks and open questions and say what to do first.",
    },
    Specialist {
        name: "explorer",
        guidance: "Map where things live and how they connect. Answer with file and line references and say what you did not look at.",
    },
    Specialist {
        name: "architect",
        guidance: "Weigh the options against the code as it stands, state the trade-offs and recommend one design. Name the files and interfaces it touches.",
    },
    Specialist {
        name: "analyst",
        guidance: "Check the shape and quality of the data before drawing conclusions. State assumptions and show the figures behind each claim.",
    },
    Specialist {
        name: "operator",
        guidance: "Prefer small, reversible changes to builds, pipelines and environments. Say what runs where and how to roll back.",
    },
    Specialist {
        name: "librarian",
        guidance: "Find the exact source, file or fact. Answer briefly and say where it came from.",
    },
];

/// The specialty a `worker_start` call names. A call that omits it or sends null names none.
pub(super) fn named(args: &Value) -> Result<Option<&'static Specialist>> {
    let value = &args["specialist"];
    if value.is_null() {
        return Ok(None);
    }
    let found = value
        .as_str()
        .and_then(|name| SPECIALISTS.iter().find(|s| s.name == name));
    if found.is_none() {
        let names: Vec<_> = SPECIALISTS.iter().map(|s| s.name).collect();
        bail!(
            "Unknown specialist. Choose one of {} or leave it out.",
            names.join(", ")
        );
    }
    Ok(found)
}

/// What a worker starts from: its role's preamble, the specialty's guidance when one is named, then the task.
pub(super) fn brief(preamble: &str, specialist: Option<&Specialist>, prompt: &str) -> String {
    match specialist {
        Some(s) => format!(
            "{preamble}\n\nSpecialty: {}. {}\n\n{prompt}",
            s.name, s.guidance
        ),
        None => format!("{preamble}\n\n{prompt}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_name_is_accepted_and_nothing_else() {
        assert_eq!(SPECIALISTS.len(), 15);
        for s in &SPECIALISTS {
            let found = named(&json!({"specialist": s.name})).unwrap().unwrap();
            assert!(std::ptr::eq(found, s));
        }
        for bad in [
            json!(""),
            json!(" reviewer"),
            json!("reviewer "),
            json!("Reviewer"),
            json!("REVIEWER"),
            json!("reviewers"),
            json!("revi\u{0435}wer"),
            json!("implementer"),
            json!("quick-lookup"),
            json!("worker"),
            json!("unknown"),
            json!(7),
            json!(true),
            json!(["reviewer"]),
            json!({"name": "reviewer"}),
        ] {
            let err = named(&json!({"specialist": bad.clone()}))
                .err()
                .unwrap_or_else(|| panic!("{bad} was accepted"));
            let message = err.to_string();
            assert!(
                message.starts_with("Unknown specialist."),
                "{bad}: {message}"
            );
            for s in &SPECIALISTS {
                assert!(message.contains(s.name), "{message} omits {}", s.name);
            }
            assert!(
                !message.contains(&bad.to_string()),
                "the error repeats {bad}"
            );
        }
    }

    #[test]
    fn leaving_it_out_names_none() {
        for args in [
            json!({"task": "review"}),
            json!({"specialist": null}),
            json!({}),
            Value::Null,
            json!([]),
        ] {
            assert!(named(&args).unwrap().is_none(), "{args}");
        }
    }

    #[test]
    fn the_table_is_lowercase_unique_and_short() {
        let mut seen = std::collections::HashSet::new();
        for s in &SPECIALISTS {
            assert!(
                !s.name.is_empty() && s.name.bytes().all(|b| b.is_ascii_lowercase()),
                "{}",
                s.name
            );
            assert!(seen.insert(s.name), "{} is listed twice", s.name);
            assert!(
                !s.guidance.is_empty() && s.guidance.len() <= 180,
                "{}",
                s.name
            );
            assert!(s.guidance.ends_with('.'), "{}", s.name);
            assert!(!s.guidance.contains('\n'), "{}", s.name);
        }
    }

    #[test]
    fn the_brief_keeps_the_task_last_and_changes_nothing_without_a_specialty() {
        let plain = brief("You are a reviewer.", None, "Check the diff.");
        assert_eq!(plain, "You are a reviewer.\n\nCheck the diff.");
        let tagged = brief(
            "You are a reviewer.",
            Some(&SPECIALISTS[0]),
            "Check the diff.",
        );
        let expected = format!(
            "You are a reviewer.\n\nSpecialty: {}. {}\n\nCheck the diff.",
            SPECIALISTS[0].name, SPECIALISTS[0].guidance
        );
        assert_eq!(tagged, expected);
    }

    #[test]
    fn the_tool_schema_lists_the_same_names() {
        let tools: Value = serde_json::from_str(include_str!("../../assets/tools.json")).unwrap();
        let start = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "worker_start")
            .unwrap();
        let property = &start["inputSchema"]["properties"]["specialist"];
        assert_eq!(property["type"], "string");
        assert!(
            !start["inputSchema"]["required"]
                .as_array()
                .unwrap()
                .contains(&json!("specialist"))
        );
        let mut listed: Vec<_> = property["enum"]
            .as_array()
            .expect("the schema's specialist needs an enum")
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let mut known: Vec<_> = SPECIALISTS.iter().map(|s| s.name).collect();
        listed.sort_unstable();
        known.sort_unstable();
        assert_eq!(listed, known);
    }
}
