# Prompts

These files hold the static text and catalogs that Fern sends to agents. The `fern` executable embeds them at build time, so an edit takes effect after the next build. The agent receives the text exactly as written, apart from the placeholders named below.

| File | Who receives it | Where it is loaded |
| --- | --- | --- |
| `driver.txt` | The Orchestrator on Claude Code, Codex and Antigravity. Appended to the system prompt or developer instructions, and sent as the MCP server instructions. | `cli/src/harness.rs`, `cli/src/daemon.rs` |
| `worker.txt` | Each worker, appended to its first prompt. `FERN_AGENT_ID` and `FERN_ANSWER` are replaced for each worker. | `cli/src/harness.rs`, `cli/src/daemon/signals.rs` |
| `driver-desktop.txt` | Appended to `driver.txt` and to the MCP instructions for Fern Desktop drivers only. | `cli/src/harness.rs`, `cli/src/daemon.rs` |
| `child-results.txt` | An agent that ended its turn to wait for child tasks, when Fern resumes it. `FERN_RESULTS` lists each child with its state and result. | `cli/src/tasks.rs` |
| `reply-done.txt` | The line Fern adds above a child task's result when it reaches a parent that is still working. | `cli/src/workers/mailbox.rs` |
| `resume-interrupted.txt` | An agent that was working when the daemon stopped, when Fern resumes it. | `cli/src/workers/recovery.rs` |
| `tools.json` | The MCP tool list that Orchestrators and workers see, with each tool's description and input schema. | `cli/src/harness.rs`, `cli/src/daemon.rs`, `cli/src/workers.rs` |
| `routing-guide.json` | The Orchestrator, when it calls `routing_guide`. The guide is advice and does not change routing. | `cli/src/daemon.rs` |
| `worker-workspace.txt` | Each worker, after its prompt. `FERN_WORKSPACE`, `FERN_BRANCH` and `FERN_BASE` are replaced with the worker's workspace, branch and base commit. | `cli/src/workers.rs` |
| `worker-network.txt` | Claude workers without full access, after the prompt and before the workspace note. | `cli/src/workers.rs` |
| `workspace-copy.txt` | A worker whose project was copied. `FERN_LEAD` and `FERN_PATH` are the Orchestrator's project and the worker's copy. | `cli/src/workspace.rs` |
| `workspace-shared.txt` | A worker that shares the Orchestrator's directory because the project is too large to copy. `FERN_LEAD` is that directory. | `cli/src/workspace.rs` |
| `driver-push.txt` and `driver-wait.txt` | The end of the Orchestrator's MCP instructions. Push delivery sends `driver-push.txt`, and the other mode sends `driver-wait.txt`. | `cli/src/daemon.rs` |
| `worker-answer-claude.txt` and `worker-answer-resume.txt` | The answer rule in `worker.txt`. Claude workers stay available, and other harnesses end their turn and resume. | `cli/src/harness.rs` |
| `reply-question.txt` and `reply-answer.txt` | The reply hints that Fern adds to a question or an answer in a worker's inbox. `FERN_FROM`, `FERN_SEQ` and `FERN_RE` are the sender and sequence numbers. | `cli/src/workers/mailbox.rs` |
| `question-sent.txt` | The result a worker gets after it asks a question. `FERN_SEQ` and `FERN_RECIPIENT` are filled in. | `cli/src/workers/mailbox.rs` |
| `nudge-no-answer.txt` | The message to the Orchestrator when a question has no answer after two minutes. `FERN_TO`, `FERN_SEQ` and `FERN_TEXT` are the worker, the sequence number and the question. | `cli/src/workers/mailbox.rs` |
| `handoff-tool.json` | The `handoff` tool definition, offered only to Fern Desktop drivers. | `cli/src/handoff.rs` |
| `show-tool.json` | The `show` tool definition, offered only to Fern Desktop drivers. | `cli/src/view.rs` |
| `handoff-brief.txt` | The brief the other signed-in client receives for one approved call. `FERN_SERVER`, `FERN_TOOL` and `FERN_ARGUMENTS` are the approved call. | `cli/src/handoff.rs` |
| `handoff-acknowledged.txt` | The `next` step returned after a driver asks for a handoff. | `cli/src/handoff.rs` |
| `handoff-declined.txt` | The reason sent to the other client when the user declines the call. | `cli/src/handoff/session.rs` |
| `handoff-report-declined.txt` | The outcome sent to the Orchestrator when the user declines a handoff call. `FERN_CALL` is replaced with the server and operation name. | `desktop/src-tauri/src/chat.rs`, `desktop/ui/handoff.js` |
| `handoff-report-reply.txt` | The introduction before a quoted client reply in a handoff update. `FERN_CLIENT` is replaced with the client name. | `desktop/src-tauri/src/chat.rs`, `desktop/ui/handoff.js` |

Placeholders are plain uppercase words such as `FERN_AGENT_ID`, replaced in code with `str::replace`. Test code also reads these files, so a change that breaks a test assertion needs the test updated in the same commit.
