---
title: Tasks and models
description: How tasks run, when their work is accepted, who chooses each agent's model and what an agent can touch.
---

The Orchestrator, the agent you chat with, can queue tasks. Each task gets its own agent on Claude Code, Codex or Antigravity. Its [built-in rules](learning.md#the-rules-it-starts-with) say how to split the work:

- **One agent keeps** connected work, even a lot of it: steps that build on each other, change the same files or need the same understanding. If that is too big for one, it settles the interface first and others follow.
- **It splits** work only into parts that can be done and checked alone, and runs them in parallel, usually 2 to 5.
- **A second agent** on the same work needs a reason, such as an independent review.
- **No task** is queued for a simple request or anything you ask it to do solo.
- **Legwork**, such as much reading, searching or a long test run, can go to a small, fast model, from the Orchestrator or from an agent that can queue tasks.

`heldout desktop --no-orchestrator` leaves the delegation prompt out of an empty session.

## Tasks

`task_queue` takes up to 20 tasks at a time. Each needs a title, a prompt, a [model](#model-choice) and a kind: `explore`, `research`, `implement`, `implement_hard`, `review`, `long_horizon` or `quick`. The Orchestrator's tasks also need the criteria that decide whether their work is accepted. Results go back to whoever queued the task.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/task-lifecycle-dark.svg">
  <img src="diagrams/task-lifecycle-light.svg" alt="The states of a task. It is queued until an agent claims it, then in progress. It ends done, failed or cancelled with task_cancel. A done task is accepted once every criterion passes. A follow-up with worker_send moves a done or failed task back to in progress, and task_retry moves a failed task, or a done one that failed a criterion or was reported with report_failure, back to queued. Both also take a task that a restart interrupted." width="440">
</picture>

- A task stays in progress while its agent waits for an answer.
- `worker_send` reopens the task of an agent that is done, failed or interrupted by a restart. `task_retry` queues a failed or interrupted task again, or a done one that failed a criterion or was reported with `report_failure`.
- A daemon restart cancels the tasks of the agents it interrupts, with the reason "Interrupted by a restart". [Nothing restarts them](messages.md#after-a-restart) by itself.

### Why a task waits

| A task shows | Meaning |
|---|---|
| Ready | Starts next |
| Starting | Its agent takes longer to start, for example because Git checks out a big repository. Other agents start and stop meanwhile |
| After t1, t2 | Waits for those tasks |
| After t1 is accepted | t1 is done, but not accepted yet |
| Not accepted yet | Done, but not every criterion [passes](#acceptance) |
| Not accepted, attempts used up | A criterion failed and no [attempt](#acceptance) is left |
| Held for review | Waits for `task_release` |
| Dependency failed, Dependency cancelled | Retry that task or cancel this one |
| Paused | In the app, Heldout restarted and you haven't written yet. In a terminal, the Orchestrator's client is closed |
| Waiting for a free agent | The [running limit](config.md#limits) is reached |
| Start limit reached | Today's [starts](config.md#limits) are used up. The Orchestrator asks you in chat before `queue_extend` allows 60 more. The task also starts by itself the next day |
| Not signed in | Starts within a minute of the next [sign-in](account.md) |
| Low disk space | Below the [free space minimum](config.md#limits) |
| Settings cannot be read | `config.json` or `HELDOUT_MIN_FREE_GB` is invalid |
| Usage lookup failed | Heldout couldn't read your plan usage |
| A model and why | The [model can't start](#model-choice) |
| Launch failed | It produced nothing. Gets one more try with the same model and effort |

### Dependencies and child tasks

- `after` waits until other tasks are accepted, and `hold` waits for `task_release`.
- A task that depends on a writer with its own branch stays held until that branch is merged and the task released. One queued after the merge starts by itself.
- An agent can queue child tasks, [three levels](config.md#limits) deep by default. Its turn ends, and it resumes with their results once none of them can progress without it. A child that fails or whose model can't start resumes it at once.
- An agent commits before it queues tasks that write. Without full access it can only queue read-only tasks.

## Acceptance

The Orchestrator writes 1 to 16 criteria for each task it queues. A criterion has an area, one sentence that is true or false, a way to check it and its basis: words of the task, a file of the project or common practice. Heldout refuses one that asks for something nobody said, such as a number found neither in the task nor in a file that the task or the criterion names.

When the agent is done:

1. The Orchestrator checks the work against each criterion and records pass, fail or unknown with evidence through `task_grade`.
2. A fail counts once a second look confirms it. Unknown is not a pass.
3. What fails goes back as an ordinary follow-up that says what is wrong, where, what is required and how to reproduce it. `worker_send` gives it to the same agent, `task_retry` to a new one. With `fresh` the new agent starts from the base again: it reads what went wrong, but not where the earlier work is.
4. The task is accepted once every criterion passes. Only then do tasks that wait on it with `after` start. A fault that no criterion names can still get through.

- A task has 3 attempts ([`limits.attempts`](config.md#limits)). After the last one the Orchestrator tells you what still fails and asks how to go on.
- Any new turn of the agent makes earlier grades outdated.
- `task_amend` corrects a criterion that turns out to be wrong. The old text and the reason stay visible.

Who sees what:

- You see the criteria, grades and evidence in the task's details in the app. They stay on your computer.
- Agents get only their task and hear nothing about criteria or grades. An agent with full access runs on the same computer, so this is no protection against one that goes looking.
- Child tasks that an agent queues have no criteria. The Orchestrator grades the parent's whole result.
- A task the Orchestrator does itself shows "Not graded, done by the Orchestrator".

## Tools

The Orchestrator has these for every task. An agent that may queue child tasks has them for its own:

| Tool | What it does |
|---|---|
| `task_queue` | Queue tasks. Returns each ID, state, position and reason, plus the agent and settings of those already started. A note names the Orchestrator's tasks that will miss uncommitted changes in their folder |
| `task_list` | Show tasks with state, reason and parent, and each agent's model, effort, access, workspace, progress, estimated cost and open questions |
| `task_release` | Start a held task, or change the kind, prompt, model or effort of one that hasn't started |
| `task_retry` | Queue a [task again](#tasks), optionally with another prompt, model or effort. The Orchestrator can set `fresh`, for when the approach failed |
| `task_cancel` | Cancel a task and every task queued beneath it, or give up finished work that is not accepted |
| `task_claim`, `task_done` | Take a queued task and record a result. The Orchestrator can take only one that no agent has worked on, and that work isn't graded. If it fails and `task_retry` gives it to an agent, its criteria count again |
| `worker_status` | Read an agent's latest reply and what it answers, history, open questions, pending and unanswered messages or error |
| `routing_guide` | Read which models can start now, with price, efforts, quota left, what to avoid and how benchmarks compare them. The Orchestrator also sees recent failures, how often work was accepted at the first grading and the [results](learning.md#results-of-tasks) in this project |

Only the Orchestrator:

| Tool | What it does |
|---|---|
| `rubric_guide` | Read how to write criteria, with examples for each kind of work, and which areas failed in this project |
| `task_grade` | Record pass, fail or unknown with evidence for each criterion. With only the task, it returns the criteria and the grading rules. A note says when an agent named in `by` runs on a model of the same provider as the one that did the work |
| `task_amend` | Change, add or drop a criterion, with a reason |
| `worker_send` | [Message](messages.md#send-a-message) one agent or `*`, or answer a question with `re` |
| `worker_stop` | Stop a working or waiting agent and cancel its task tree |
| `worker_wait` | Collect messages without push delivery |
| `queue_extend` | Allow 60 more agent starts today, after you agree |
| `refer_to_user` | Mark an agent's question as waiting on you |
| `note_save`, `note_delete` | Save a [note](learning.md#notes-the-orchestrator-saves) for later chats with any model, or delete one that an Orchestrator saved |
| `report_failure` | Record a [failure](learning.md#when-a-task-goes-wrong) with `worker`, `kind`, `explanation` and `blame` |
| `handoff`, `show` | [Desktop only](messages.md#desktop-integration): propose a connector operation, open something in the viewer |

Only agents:

| Tool | What it does |
|---|---|
| `tell_parent`, `tell_worker` | [Send notes and questions](messages.md) |
| `say` | Show a one-line status of at most 44 characters |
| `worker_state` | Report `waiting` with a reason, then `working` |
| `commit` | Commit changes in its own worktree |

Every agent, the Orchestrator included, has `milestones` (report progress and set the task's title), `roles_list`, `note_search` (find [saved notes](learning.md#saved-notes)) and `task_done`.

## Roles

A task's optional `role` picks the agent's instructions and avatar. Without one, the task's kind picks the role.

| Work | Roles |
|---|---|
| Find answers | `researcher`, `explorer`, `librarian`, `quick-lookup` |
| Build | `implementer`, `implementer-hard`, `coder`, `long-horizon` |
| Check quality | `reviewer`, `debugger`, `tester`, `profiler` |
| Create | `designer`, `writer`, `animator` |
| Plan and analyze | `planner`, `architect`, `analyst` |
| Operate | `operator` |

## Model choice

Whoever queues a task names its model: the Orchestrator, or an agent for its child tasks. Heldout never picks or replaces one.

The Orchestrator's [prompt](../prompts/driver.txt) tells it to:

- Read `routing_guide` before it first queues, and again when a task fails or a model is refused.
- Take the model it is confident will do the task, and a stronger one when in doubt. Price and quota left only decide between models it trusts equally.
- Take the lowest effort it is confident in. `routing_guide` names each model's default.
- Take `max` only if a mistake could lose data or go unnoticed, the cause is still unknown after somebody looked or a lower effort fell short.
- Use a model or effort you name, and otherwise a preference in your notes.
- Have an independent review done by another model family, or at least another model, than the one that did the work.

Heldout only checks that the model can start: it is in the [catalog](../cli/models.json) and turned on, its client is signed in, its quota isn't used up and it supports the effort. Otherwise `task_queue` queues nothing, says why and lists the models that can start.

When a model can no longer start while its task waits:

- The task shows why, for example `gpt-6.3-astra: quota used up until 2026-12-22 22:05`, and starts by itself once that ends.
- Whoever queued it is told once and can name another model with `task_release`.
- A plan limit error from an agent closes that quota until the reset time it reports, or for up to five hours without one.

Without `effort`, the model's catalog default applies, and the agent reports `effort_source` as `default` instead of `explicit`. A retry keeps the model and effort unless the caller names others.

The app shows who chose each agent's model. The comparisons in `routing_guide` come from [outside benchmarks](../prompts/routing-guide.json) and rank models in general, not on your task.

## Workspace access

| Task kind | Works in |
|---|---|
| `implement`, `implement_hard`, `long_horizon` | Its own git worktree at `runs/<run>/<agent>` on the branch `heldout/<run>/<agent>`, from the commit checked out there when it starts |
| Everything else | The directory of whoever queued it, with what is not committed |

- In a repository with a branch named `heldout`, Git allows no branch below that name. There the branch of an agent is `heldout-agents/<run>/<agent>`. Heldout leaves your branch alone.
- Git gets ten minutes to check a worktree out, because big repositories, filters such as Git LFS and hooks take time. A checkout that takes longer or that nobody needs any more is ended and removed.
- `workspace: own` or `shared` overrides the default. The agent and the start result name the path, branch and base commit.
- The Orchestrator works in the session's folder. A task's `cwd` can point elsewhere. Relative paths resolve from the queuer, and a sandboxed agent can't point outside its own folder.
- Outside git, a writer gets a copy without links, special files, build or dependency folders, and results stay there to collect. Past 100 MiB or 10,000 entries it shares the original, and `workspace.note` says so.
- `commit` returns the commit ID for whoever queued the task to merge.
- Programs an agent started, such as a development server, end with its task. They run on while it waits for an answer or for its child tasks.

### Worktree cleanup

An hour after an agent finishes, and at once on `/restart`, its worktree folder goes if nothing would be lost. The branch stays, and a message to the agent brings the folder back.

A folder stays, and the task's `folder` field says why, while:

- it has uncommitted changes, changes hidden from `git status` or ignored files other than build output,
- it holds an initialized submodule, a git lock or a commit on no branch,
- a program works in it, the viewer shows it, an open task needs it, its task is not accepted yet or its agent has unread messages.

A folder kept for what it holds still loses what a build recreates: directories named `node_modules`, a link of that name, and directories holding a `CACHEDIR.TAG` file.

### Sandbox

Agents run with full access unless a task sets `full_access: false`.

- A sandbox limits file access. Codex and Antigravity keep the network.
- **Sandboxed Claude has no general shell network.** WebFetch and WebSearch work. Bash commands reach up to 128 HTTP or HTTPS host and port pairs named as URLs in the launch or resume message.
- List redirect targets too, and repeat the URLs on every resume. A message sent mid-turn can't widen the sandbox. See [Claude's domain rules](https://code.claude.com/docs/en/settings-reference#sandbox-network-alloweddomains).

### Stopping processes

Agents and the Orchestrator are told to stop only processes they started, by exact PID, because other agents and your programs run on the same computer. When their shell calls `pkill` or `killall` by name, Heldout refuses with exit status 126 and says to use the PID instead. `kill <pid>` works as usual.

- Heldout sets `ZDOTDIR`, `BASH_ENV` and `CLAUDE_ENV_FILE` for what it starts, so an agent's zsh or bash puts the refusal first on `PATH` after your own shell files have run. Your terminal, shell files and client settings stay unchanged.
- It prevents accidents and is no sandbox. An absolute path such as `/usr/bin/pkill` and `kill` with the output of `pgrep` still work.
- It also misses a login `sh`, an interactive `bash`, other shells such as fish, programs started without a shell, and an Orchestrator on Codex whose `shell_environment_policy` drops these variables.

## Client details

- Every Orchestrator session gets the [same prompt](../prompts/driver.txt): Claude Code as appended system prompt, Codex as developer instructions, Antigravity as a temporary `AGENTS.md`. The desktop app adds instructions for its viewer. Your project files and client settings stay unchanged.
- Codex receives its instructions in a `-c` argument, visible to anyone who can list processes. If Codex doesn't return its own instructions within 15 seconds, Heldout stops the launch rather than lose them.
- Heldout picks the newest client version on `PATH`, in `~/.local/bin` and under nvm. The desktop app also looks in `~/.cargo/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.
- A version check that times out after 15 seconds stops the launch, so try again.
- Claude 5.6 models need Claude Code 2.1.354 or later.
