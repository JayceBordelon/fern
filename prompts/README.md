# Prompts

The fixed text and tool catalogs Heldout sends to agents. `heldout` and the app embed them at build time, so an edit takes effect after the next build.

- Agents get each text as written, with its `HELDOUT_` placeholders filled in one pass, so inserted values are never expanded.
- The driver and worker texts, the tool catalogs and the roles make up a hash that Heldout keeps with the [result of each task](../docs/learning.md#results-of-tasks), so an edit starts a new series.
- Tests read these files. Update a broken assertion in the same commit.
- No agent hears that its work is graded. Words about it belong only in the files under Orchestrator and in `tools-orchestrator.json`.

The "Loaded in" paths are under `cli/src/` unless noted.

## Orchestrator

| File | Sent | Loaded in |
|---|---|---|
| `driver.txt` | As system prompt or developer instructions. Its first paragraph is also the MCP server instructions | `harness.rs`, `daemon.rs` |
| `driver-desktop.txt` | After the prompt and the MCP instructions, in the app only | `harness.rs`, `daemon.rs` |
| `driver-agy.txt` | After those, to Antigravity in the app only: ask in the reply, because its own question tool reaches nobody there | `harness.rs` |
| `driver-push.txt`, `driver-wait.txt` | In the MCP instructions after that paragraph, by delivery mode | `daemon.rs` |
| `routing-guide.json` | Under the live model facts, when it calls `routing_guide` | `router.rs` |
| `rubric-library.json` | When it calls `rubric_guide`: how to write criteria and the ones for a kind of work or an area. `task_grade` returns its rules for grading | `rubric.rs` |

## Agents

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
| `earlier-work.txt` | Below the task of a new agent on a retry: where the earlier work is and what still has to change | `rubric.rs` |
| `earlier-work-fresh.txt` | Instead of that, on a retry with `fresh`: what went wrong, without the branch | `rubric.rs` |
| `reply-question.txt`, `reply-answer.txt` | As the reply hint on a question or answer | `workers/mailbox.rs` |
| `questions-replied.txt` | To the Orchestrator, below a message of the user: which questions stopped waiting on them | `session/replies.rs` |
| `message-corrected.txt` | To the Orchestrator, below a message of the user that corrects an earlier one: how that one began | `session/replies.rs` |
| `join-messages.txt` | As the only instructions of the model that joins waiting messages of the user. It gets them as JSON | `session/join.rs` |
| `switch-write.txt` | To the Orchestrator, when the user chose another model for the chat: write the briefing for it | `session/briefing.rs` |
| `switch-read.txt` | To the new Orchestrator as its first message: that briefing, or the record by Heldout | `session/briefing.rs` |
| `notes.txt` | To the Orchestrator, below the first message of a chat in the app, or in the MCP instructions in a terminal: notes that fit | `memory/recall.rs` |
| `command-result.txt` | To the Orchestrator: a shell command that the user ran in the chat, how it ended and its output | `session/command.rs` |
| `question-sent.txt` | As the result of asking a question | `workers/mailbox.rs` |
| `nudge-no-answer.txt` | To the Orchestrator after two minutes without an answer | `workers/mailbox.rs` |
| `reply-done.txt` | Above a child's result, to a parent still working | `workers/mailbox.rs` |
| `child-results.txt` | When resuming an agent that waited for child tasks | `tasks.rs` |

## Tools

| File | Holds | Loaded in |
|---|---|---|
| `tools.json` | Orchestrator and agent tools | `prompts.rs` |
| `tools-orchestrator.json` | What only the Orchestrator gets, put over `tools.json` by name: everything about grading | `prompts.rs` |
| `show-tool.json` | `show`, app only | `view.rs` |
| `handoff-tool.json` | `handoff`, app only | `handoff.rs` |

## Handoffs

| File | Sent | Loaded in |
|---|---|---|
| `handoff-brief.txt` | To the other client, for one approved call | `handoff.rs` |
| `handoff-acknowledged.txt` | As the next step after the Orchestrator asks | `handoff.rs` |
| `handoff-declined.txt` | To the other client when you decline | `handoff/session.rs` |
| `handoff-report-declined.txt`, `handoff-report-reply.txt` | To the Orchestrator: your decline, or the client's reply | `desktop/src-tauri/src/chat.rs`, `desktop/app/src/state/handoffs.ts` |
