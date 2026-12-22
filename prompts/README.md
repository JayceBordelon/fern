# Prompts

These files hold the static text and catalogs that Fern sends to agents. The `fern` executable embeds them at build time, so an edit takes effect after the next build. The agent receives the text exactly as written, apart from the placeholders named below.

| File | Who receives it | Where it is loaded |
| --- | --- | --- |
| `driver.txt` | The Orchestrator on Claude Code, Codex and Antigravity. Appended to the system prompt or developer instructions, and sent as the MCP server instructions. | `cli/src/harness.rs`, `cli/src/daemon.rs` |
| `worker.txt` | Each worker, appended to its first prompt. `FERN_AGENT_ID` and `FERN_ANSWER` are replaced for each worker. | `cli/src/harness.rs`, `cli/src/daemon/signals.rs` |
| `tools.json` | The MCP tool list that Orchestrators and workers see, with each tool's description and input schema. | `cli/src/harness.rs`, `cli/src/daemon.rs`, `cli/src/workers.rs` |
| `routing-guide.json` | The Orchestrator, when it calls `routing_guide`. The guide is advice and does not change routing. | `cli/src/daemon.rs` |

Test code also reads these files, so a change that breaks a test assertion needs the test updated in the same commit.
