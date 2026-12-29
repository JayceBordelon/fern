//! What follows `fern` on the command line. The app reads its own launches with the same parser.
use anyhow::{Context, Result, bail, ensure};

/// The commands that the terminal of the app opens by name.
pub const TERMINAL: [&str; 7] = [
    "pref", "status", "failures", "login", "logout", "stop", "help",
];

// Flags that take no value. Other supported options take the next argument.
const BOOLEAN: [&str; 9] = [
    "claude-channel",
    "no-orchestrator",
    "new",
    "continue",
    "resume",
    "help",
    "version",
    "clear",
    "share-failures",
];

#[derive(Default)]
pub struct Args {
    pub positional: Vec<String>,
    pub rest: Vec<String>,
    pub flags: std::collections::HashMap<String, String>,
}

impl Args {
    pub fn has(&self, key: &str) -> bool {
        self.flags.contains_key(key)
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.flags.get(key).map(String::as_str)
    }
    pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Self> {
        let mut parsed = Self::default();
        let mut it = args.into_iter();
        while let Some(arg) = it.next() {
            if arg == "--" {
                parsed.rest = it.collect();
                break;
            }
            let key = match arg.as_str() {
                "-v" => "version",
                "-h" => "help",
                s if s.starts_with("--") => &s[2..],
                s if s.starts_with('-') && s != "-" => bail!("unknown option {s}."),
                _ => {
                    parsed.positional.push(arg);
                    continue;
                }
            };
            let value = if BOOLEAN.contains(&key) {
                String::new()
            } else if matches!(
                key,
                "driver" | "model" | "run" | "agent" | "worker-cwd" | "after"
            ) {
                it.next()
                    .filter(|v| !v.starts_with('-'))
                    .with_context(|| format!("--{key} needs a value"))?
            } else {
                bail!("unknown option --{key}. Put harness flags after --.");
            };
            parsed.flags.insert(key.into(), value);
        }
        ensure!(
            !parsed.has("claude-channel") || parsed.positional.first().is_some_and(|s| s == "mcp"),
            "--claude-channel is only for fern mcp. Set FERN_CLAUDE_CHANNEL=1 for a terminal Claude Orchestrator."
        );
        Ok(parsed)
    }

    /// The client, model and run of `fern session`, which only the app starts.
    pub fn session(&self) -> Result<(String, String, String)> {
        let harness = self.get("driver").context("Missing harness")?;
        let model = self.get("model").context("Missing model")?;
        ensure!(
            crate::router::driver_model(harness, model),
            "Unavailable model for this harness"
        );
        let run = self.get("run").context("Missing run")?;
        ensure!(
            run.len() == 33
                && run.starts_with('r')
                && run[1..].bytes().all(|v| v.is_ascii_hexdigit()),
            "Invalid run"
        );
        Ok((harness.to_owned(), model.to_owned(), run.to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_needs_a_model_of_its_client_and_a_run() {
        const RUN: &str = "r00000000000000000000000000000000";
        for (driver, model, run, ok) in [
            ("codex", "gpt-6.3-astra", RUN, true),
            ("claude", "claude-opus-5-5", RUN, true),
            ("agy", "agy:claude-opus-5-5", RUN, true),
            ("claude", "gpt-6.3-astra", RUN, false),
            ("agy", "gemini-4-argon", RUN, false),
            ("agy", "gemini-4-neon", "r1", false),
        ] {
            let args = [
                "session", "--driver", driver, "--model", model, "--run", run,
            ];
            let args = Args::parse(args.map(str::to_owned)).unwrap();
            assert_eq!(args.session().is_ok(), ok, "{driver} {model} {run}");
        }
    }
}
