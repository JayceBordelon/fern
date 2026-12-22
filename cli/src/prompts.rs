//! Fill the placeholders of the templates in `prompts/`.

/// Replace each `(placeholder, value)` pair in one pass over the template.
///
/// Inserted values are never scanned again, so a value that names another placeholder stays
/// literal. A `FERN_` word with no matching pair is left as written.
/// When one name is a prefix of another, the longer name is the placeholder.
pub(crate) fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(at) = rest.find("FERN_") {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        // The longest name wins, so FERN_TOOL is not cut short by a FERN_TO listed first.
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
                out.push_str("FERN_");
                rest = &tail["FERN_".len()..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::fill;

    /// Every template under `prompts/` that the CLI fills, with the placeholders it must contain.
    const TEMPLATES: &[(&str, &[&str])] = &[
        (
            include_str!("../../prompts/worker.txt"),
            &["FERN_AGENT_ID", "FERN_ANSWER"],
        ),
        (
            include_str!("../../prompts/worker-workspace.txt"),
            &["FERN_WORKSPACE", "FERN_BRANCH", "FERN_BASE"],
        ),
        (
            include_str!("../../prompts/reply-question.txt"),
            &["FERN_FROM", "FERN_SEQ"],
        ),
        (include_str!("../../prompts/reply-answer.txt"), &["FERN_RE"]),
        (
            include_str!("../../prompts/question-sent.txt"),
            &["FERN_SEQ", "FERN_RECIPIENT"],
        ),
        (
            include_str!("../../prompts/nudge-no-answer.txt"),
            &["FERN_TO", "FERN_SEQ", "FERN_TEXT"],
        ),
        (
            include_str!("../../prompts/workspace-copy.txt"),
            &["FERN_LEAD", "FERN_PATH"],
        ),
        (
            include_str!("../../prompts/workspace-shared.txt"),
            &["FERN_LEAD"],
        ),
        (
            include_str!("../../prompts/handoff-brief.txt"),
            &["FERN_SERVER", "FERN_TOOL", "FERN_ARGUMENTS"],
        ),
    ];

    /// The placeholder words in a template, in order of appearance.
    fn placeholders(template: &str) -> Vec<&str> {
        template
            .match_indices("FERN_")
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
    fn a_value_naming_another_placeholder_stays_literal() {
        let template = "Server: FERN_SERVER\nTool: FERN_TOOL\nArguments:\nFERN_ARGUMENTS";
        let out = fill(
            template,
            &[
                ("FERN_SERVER", "FERN_TOOL"),
                ("FERN_TOOL", "FERN_ARGUMENTS"),
                ("FERN_ARGUMENTS", "{\"path\":\"FERN_SERVER\"}"),
            ],
        );
        assert_eq!(
            out,
            "Server: FERN_TOOL\nTool: FERN_ARGUMENTS\nArguments:\n{\"path\":\"FERN_SERVER\"}"
        );
    }

    #[test]
    fn a_short_name_listed_first_does_not_cut_a_longer_one() {
        let template = "To FERN_TO. Tool FERN_TOOL.";
        let out = fill(template, &[("FERN_TO", "w2"), ("FERN_TOOL", "read")]);
        assert_eq!(out, "To w2. Tool read.");
        let reversed = fill(template, &[("FERN_TOOL", "read"), ("FERN_TO", "w2")]);
        assert_eq!(reversed, "To w2. Tool read.");
    }

    #[test]
    fn every_placeholder_in_each_template_is_filled() {
        for (template, expected) in TEMPLATES {
            let mut found = placeholders(template);
            found.sort_unstable();
            found.dedup();
            let mut wanted = expected.to_vec();
            wanted.sort_unstable();
            assert_eq!(found, wanted, "{template:.40}");
            let values: Vec<(&str, &str)> = expected.iter().map(|name| (*name, "x")).collect();
            let out = fill(template, &values);
            assert!(!out.contains("FERN_"), "{out:.80}");
        }
    }
}
