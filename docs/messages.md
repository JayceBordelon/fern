---
title: Agent messages and activity
description: How agents report, ask and talk, and what a client receives.
---

Agents report back, ask questions and talk to each other. The Heldout daemon numbers, stores and delivers every message.

## Messages

A message is a `note`, a `question`, an `answer` or a final result (`done`), with up to 16 KiB of UTF-8 text. Heldout takes the sender from the connection's credentials, not from what the agent writes.

| From | Tool | Reaches |
|---|---|---|
| Orchestrator | `worker_send` | One agent, or `*` for every working, waiting or idle agent |
| Agent | `tell_parent` | Whoever queued its task: the Orchestrator or a parent agent |
| Agent | `tell_worker` | Another agent in the same run |

- A task's final reply goes to whoever queued it, so child results reach the parent agent.
- Once the parent agent has ended, a `tell_parent` message and every result after a child's first go to the Orchestrator.
- An agent reads each message under a header such as `[note #12 from the Orchestrator]`, and an answer also names its question.
- A result names what it answers: `replies_to` lists the messages the agent read since its last result, and `task` names its task the first time.

### Send a message

- A message resumes an idle or waiting agent. `wake: false` holds it for the next turn, broadcasts included.
- A message brings back an agent's removed worktree folder from its branch. If that fails, or the agent never started a session, the sender gets an error.
- A broadcast returns each agent it reached, and the message lists them as `recipients` on the stream.
- An agent that would exceed the [running limit](config.md#limits) isn't resumed, and the sender gets an error. An answer to its question, a message between it and its parent or child, and the results of its child tasks always resume it.
- An agent whose task was cancelled takes no message, held ones included.
- `worker_send` says when that agent still waits on a question.
- An agent holds up to 32 unread messages. After that the sender gets an error until it reads one.
- `worker_status` shows an agent's latest reply and what it answers, history, open questions, pending and unanswered numbers and last delivery.

### Copies and limits

Messages between agents that aren't parent and child:

- Ten per agent in any minute, and 200 per run.
- Heldout copies each one to the Orchestrator as a note.

## Questions and answers

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/question-life-dark.svg">
  <img src="diagrams/question-life-light.svg" alt="The states of a question. While it is open, the asker is waiting. If another agent has not answered after two minutes, it escalates to the Orchestrator. The first answer closes it. If the asker ends first, it closes unanswered." width="440">
</picture>

- Only an answer with the question's number in `re` closes it. Notes and other messages leave it open.
- The recipient answers with `re` set to that number: the Orchestrator through `worker_send`, an agent through `tell_worker` with kind `answer`. An answer can't go to `*` or take `wake: false`.
- A question takes one answer. A second is refused and told who answered first.
- An answer that never reaches the asker doesn't count, and the question opens again.
- An agent can have several questions open.
- A question to another agent, parent or child included, with no answer after two minutes also goes to the Orchestrator. It is the same question under a second number.
- A question closes unanswered once its asker finishes its task or stops.
- Only your decisions reach you: the Orchestrator marks the question with `refer_to_user`, asks in chat and passes your reply on.
- The question stops waiting on you once the Orchestrator's client has your next message, or when it is answered or closed. A message that quotes a question, as **Reply in chat** does, counts for that one only. Any other counts for all of them, except a Claude Code command such as `/compact`.
- It stays open for the agent. Heldout adds a note for the Orchestrator below your message, which names the questions and says to pass the answer on or to call `refer_to_user` again. The chat doesn't show the note.
- A Claude Code agent is asked to keep its turn open while it waits, and Codex and Antigravity agents end theirs. A turn that ends with a question open leaves the agent waiting without a slot.

## Delivery

| Agent | Reads a message | Delivery confirmed when |
|---|---|---|
| Claude Code | During its turn | It replays the message as top-level user text (`isReplay: true`) |
| Codex, Antigravity | At its next turn | The resumed turn starts |

- After a Claude agent's input closes, Heldout reads background turns and uses the last result. Ten silent minutes mark the work incomplete.
- An agent that shows nothing for 15 minutes in the middle of a turn goes on, and the Orchestrator hears of it once per silence. A single command can take ten minutes, so a shorter silence says nothing.
- While the database can't be written, for example on a full disk, you can still look at agents and stop them. Heldout saves how a turn ended as soon as it can, and refuses messages to that agent until then.
- Questions and results reach the Orchestrator at once, with earlier notes in order. Notes alone arrive at most every 30 seconds.
- The daemon delivers them as a turn of their own, or adds them to the running one.
- One client at a time can receive a run's Orchestrator inbox.
- The result of [a command you ran](app.md#run-a-command) reaches the Orchestrator in the same two ways, marked as data and not as instructions.

### After a restart

A daemon restart ends every agent that hadn't finished, and nothing restarts one by itself.

- Their tasks are cancelled as "Interrupted by a restart", and the app shows them as ended.
- The Orchestrator gets a result for each agent it queued. A child agent's result usually waits for its parent.
- A result has status `stopped`, what the agent had already reported and the messages it never read. The Orchestrator reads it after your next message.
- An agent that had a session is marked `interrupted`. `worker_send` lets it go on, and `task_retry` gives its task to a new agent. Neither counts as an attempt or against its model.
- Open questions close. A finished agent keeps its session and the messages held for it.
- Queued tasks stay [paused](multi-model.md#why-a-task-waits).

## Desktop integration

For clients that act as the Orchestrator. Heldout trusts your user account, so read [who can read your data](account.md#who-can-read-your-data).

### Relay

- Start one per run: `heldout mcp --run <run> --worker-cwd <absolute-workspace>`, with the daemon's `HELDOUT_HOME` and ports. Leave `HELDOUT_WORKER_TOKEN`, `--agent` and `--claude-channel` unset.
- The workspace argument marks a Desktop Orchestrator and sets the default folder for agents.
- Send plain JSON-RPC on stdin. The relay registers on the private socket and adds `X-Heldout-Run` and `X-Heldout-Token` to each request. Only `POST /mcp` needs them.
- Closing it revokes the token. It registers again when a new daemon rejects the token, and never repeats a tool call after an unclear network failure.
- A new Orchestrator process can reconnect to the same run and its agents. An agent or its child processes can't register as one.
- Agent relays add `X-Heldout-Agent` with their own token. The daemon drops any `X-Heldout-Desktop` header from callers.
- Without push delivery, `worker_wait` collects messages and returns within 20 seconds. A broken connection can repeat a batch, so match sequence numbers.

### Event stream

- Read `GET /stream?run=<run>&to=lead&after=<seq>` over the Unix socket `ipc/api.sock` in the [state folder](config.md#where-things-live). Use HTTP with a loopback host, an explicit port and no `Origin` header.
- Advance the cursor after injecting each message and deduplicate on `(msg.run, msg.seq)`. A client with its own cursor doesn't call `worker_wait` or `heldout/ack`.
- An inbox read without a valid run returns 400, and a second reader gets 409. Leave out `to` to watch activity.
- On a single run’s activity stream, `snapshot=1` also repeats questions and rejected answers through your cursor. Apply these updates by sequence number before showing who is waiting.
- Without `to`, each task also arrives as `{"task":{…}}`. Its `rubric` holds the criteria, grades, changes and returns, and is `null` for a child task. A stream across all runs leaves out `brief`, `result`, `folder` and `rubric`.
- Direct messages have `from` and `to`, and only broadcasts have `recipients`. Copies carry `copy_of` and `recipient`, and escalations `escalated_from`.

### Desktop tools

- `handoff` takes `server`, `operation`, `resource`, `arguments` and an optional `recipient`. Never include credentials. `asked` means the request is valid, and the app still asks you before anything runs.
- `show` opens a file, an agent's changes or a rendered result in the viewer.

## File changes

The stream reports file changes as records like this, for one run with `run=<run>` and otherwise for all of them. `heldout files --run <run>` prints the object inside `file`:

```json
{"file":{"seq":81,"run_id":"r7","agent_id":"w2","path":"src/main.rs","kind":"change","ts_ms":1797886924322}}
```

- A new stream replays earlier changes only with `files=1`. New ones arrive either way.
- `kind` is `create`, `change` or `delete`. Only paths and timing are stored, so diff the worktree against its base commit.
- Paths are relative to the agent's workspace. Edits in a shared folder show under `lead`.
- Heldout merges rapid writes, skips common generated folders and honors Git's ignore rules when Git is available.
