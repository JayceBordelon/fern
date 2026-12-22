---
title: Worker messages and activity
description: Follow progress, answer questions and inspect local activity.
---

## Messages

The Orchestrator can send a message to a worker by ID. A broadcast reaches working, waiting and resumable idle workers. Its `recipients` field lists the worker IDs that accepted the message at send time. Replay uses the same list. Messages are limited to 16 KiB of UTF-8. Use `worker_status` to see the latest reply, the full reply history, pending sequence numbers and the last delivered sequence.

Claude workers can receive a message during a turn. Delivery remains pending until Claude replays a top-level user text message with `isReplay: true` and no parent tool call. Subagent prompts and tool results cannot acknowledge mail. After input closes Fern keeps reading through background turns and uses the last result before exit. Ten minutes of silence after input closes marks the work incomplete. Codex and Antigravity workers finish the current turn first. Fern sends their replies to the Orchestrator and starts the next turn with the queued messages. By default a message wakes an idle worker. Set `wake: false` on `worker_send` to leave mail in an idle worker’s inbox until its next turn. This also works on broadcasts.

When a Codex or Antigravity worker asks a question, it ends the turn. The worker stays in the waiting state until an answer resumes the session. Fern confirms queued delivery when the harness reports that the resume started.

At startup Fern restores idle sessions and open questions across runs, including Claude questions. Answer with `worker_send` and the original question’s `seq` in `re`. Only pending messages start a process automatically. Each broadcast recipient has its own delivery record. Fern keeps the session ID and workspace information locally. If the session is missing or the workspace changed, the Orchestrator receives a failure with the undelivered messages.

A worker can use `tell_worker` to send another worker in the same run a note, question or answer. An answer must set `re` to the sequence of a question addressed to that worker. Each worker can send ten messages per rolling minute, with a limit of 200 per run. The Orchestrator receives a note for each message. After two minutes without an answer, Fern sends the Orchestrator a question. Reply with `worker_send` using the sequence of that new question.

Without push delivery, the Orchestrator uses `worker_wait` to collect messages. A question or completion wakes the Orchestrator immediately and includes earlier notes in sequence order. Notes on their own arrive in bundles at most once every 30 seconds. A wait returns an empty list after at most 20 seconds. If a connection breaks before acknowledgement, a batch may repeat. Use the sequence numbers to identify repeats.

For a terminal Claude Code Orchestrator, set `FERN_CLAUDE_CHANNEL=1` before launching Fern to opt in to channel notifications. The relay starts polling only after the client declares channel support and completes initialization. Desktop receives messages directly over the run’s event stream. Only one consumer can receive a run’s Orchestrator inbox at a time.

Direct messages use `from` and `to` for the two participants. Only broadcasts have `recipients`. The Orchestrator’s note carries `copy_of` and `recipient` so a client watching the whole run can avoid drawing the same message twice. An escalation carries `escalated_from`.

## Desktop integration

Fern trusts programs running as your operating system user, including full-access workers. The owner-only socket, relay credentials and worker ancestry checks prevent accidental mix-ups. Another process running as you can deliberately read environment tokens through tools such as `ps -E`. Use separate operating system accounts for mutually untrusted programs.

The Orchestrator harness starts one relay per run with `fern mcp --run <run> --worker-cwd <absolute-workspace>`. Use the daemon’s `FERN_HOME` and port settings. Leave `FERN_WORKER_TOKEN`, `--agent` and `--claude-channel` unset. The workspace argument marks the Orchestrator as Desktop and supplies the default worker directory. Once the relay disconnects, a new Orchestrator process can reconnect to the same run and reach its existing workers. A worker or its descendants cannot register as the Orchestrator for any run, even in another process group.

Desktop sends user answers over the private socket with the `reply` operation and the fields `run`, `worker`, `message` and `re` (the question sequence). It must not open a second relay.

Only `POST /mcp` requires relay authentication. Send ordinary JSON-RPC over the relay’s stdin. The relay registers on the private IPC socket and adds `X-Fern-Run` and `X-Fern-Token` to every HTTP request. Closing the registration revokes the token. An open Orchestrator relay registers again when a new daemon rejects its previous token. It never repeats a tool call after an ambiguous network failure. Worker relays use their own attempt token and add `X-Fern-Agent`. The daemon discards any caller-supplied `X-Fern-Desktop` header.

From the native client, use the loopback host with an explicit port and no `Origin` header. Read `GET /stream?run=<encoded-run>&to=lead&after=<seq>` without a token. Advance the cursor after injecting each message and deduplicate by `(msg.run, msg.seq)`. An Orchestrator subscription without a valid run returns HTTP 400. Another consumer of that run’s inbox receives HTTP 409 until the connection closes. Omit `to` for a separate activity viewer. Desktop owns its delivery cursor and does not call `worker_wait` or `fern/ack`.

Send `handoff` as a Desktop Orchestrator `tools/call` on the same relay. Supply `server`, `operation`, `resource`, an `arguments` object and an optional `recipient`. Keep credentials out of the call. A response of `asked` means the daemon validated the request. Desktop still presents the exact call for approval and handles execution locally.

## File changes

Run `fern files --run <run>` to list file changes as JSON lines. Use `--agent w2` to filter by worker or `--after <seq>` to continue. Desktop receives live and replayed `file` records on `/stream?run=<run>`. An unfiltered stream includes live changes. Request `/stream?files=1` to include file history for all runs.

```json
{"file":{"seq":81,"run_id":"r7","agent_id":"w2","path":"src/main.rs","kind":"change","ts_ms":1797886924322}}
```

A path is relative to the worker's workspace root. The watcher reports `create`, `change` and `delete`. It stores paths and timing only. Use the worktree and its base commit for the actual diff. Shared-directory edits appear under `lead` because file events do not identify the author. Fern combines rapid writes to each path and skips common generated directories. In a Git checkout it also checks batches against Git’s ignore rules when Git is available.

## Plan usage

Run `fern status` to check the reported five-hour and weekly limits for each provider.

## Local data

Use `fern history search` in a workspace to inspect its local activity, or `fern history export` to print every metadata row. Add `--after <seq>` to start after a sequence number. Confirmed preferences are available with `fern memory list` and `fern memory recall`. The private Unix socket in the state directory connects these commands and Desktop Settings to the daemon’s SQLite writer. Set `FERN_HOME` consistently across clients to choose a different root. Do not move a database while Fern is running.

Fern stores message text, including worker replies, in the local ledger for up to 30 days. History search and export include only metadata. Telemetry events expire after a day. One-line status updates go only to live subscribers. Harness providers may retain tool transcripts.

See [what shared failure reports contain](account.md#share-failures).
