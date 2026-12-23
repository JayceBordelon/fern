# Prompts

The fixed text and tool catalogs Fern sends to agents. `fern` and the app embed them at build time, so an edit takes effect after the next build.

- Agents get each text as written, with its `FERN_` placeholders filled in one pass, so inserted values are never expanded.
- Tests read these files. Update a broken assertion in the same commit.

The "Loaded in" paths are under `cli/src/` unless noted.

## Orchestrator

| File | Sent | Loaded in |
|---|---|---|
| `driver.txt` | As system prompt or developer instructions. Its first paragraph is also the MCP server instructions | `harness.rs`, `daemon.rs` |
| `driver-desktop.txt` | After the prompt and the MCP instructions, in the app only | `harness.rs`, `daemon.rs` |
| `driver-push.txt`, `driver-wait.txt` | In the MCP instructions after that paragraph, by delivery mode | `daemon.rs` |
| `routing-guide.json` | When it calls `routing_guide`. Advice only | `daemon.rs` |

## Workers

| File | Sent | Loaded in |
|---|---|---|
| `worker.txt` | Appended to each first prompt | `harness.rs`, `daemon/signals.rs` |
| `worker-answer-claude.txt`, `worker-answer-resume.txt` | As the answer rule in `worker.txt`: Claude stays available, others end and resume | `harness.rs` |
| `worker-workspace.txt` | After the prompt: workspace, branch and base | `workers.rs` |
| `worker-network.txt` | To sandboxed Claude, before the workspace note | `workers.rs` |
| `workspace-copy.txt` | When the project was copied | `workspace.rs` |
| `workspace-shared.txt` | When the project is too large to copy | `workspace.rs` |

## Messages and tasks

| File | Sent | Loaded in |
|---|---|---|
| `reply-question.txt`, `reply-answer.txt` | As the reply hint on a question or answer | `workers/mailbox.rs` |
| `question-sent.txt` | As the result of asking a question | `workers/mailbox.rs` |
| `nudge-no-answer.txt` | To the Orchestrator after two minutes without an answer | `workers/mailbox.rs` |
| `reply-done.txt` | Above a child's result, to a parent still working | `workers/mailbox.rs` |
| `child-results.txt` | When resuming an agent that waited for child tasks | `tasks.rs` |
| `resume-interrupted.txt` | When resuming after the daemon stopped | `workers/recovery.rs` |

## Tools

| File | Holds | Loaded in |
|---|---|---|
| `tools.json` | Orchestrator and worker tools | `harness.rs`, `daemon.rs`, `workers.rs` |
| `show-tool.json` | `show`, app only | `view.rs` |
| `handoff-tool.json` | `handoff`, app only | `handoff.rs` |

## Handoffs

| File | Sent | Loaded in |
|---|---|---|
| `handoff-brief.txt` | To the other client, for one approved call | `handoff.rs` |
| `handoff-acknowledged.txt` | As the next step after a driver asks | `handoff.rs` |
| `handoff-declined.txt` | To the other client when you decline | `handoff/session.rs` |
| `handoff-report-declined.txt`, `handoff-report-reply.txt` | To the Orchestrator: your decline, or the client's reply | `desktop/src-tauri/src/chat.rs`, `desktop/ui/handoff.js` |
