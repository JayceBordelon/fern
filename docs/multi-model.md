---
title: Workers and routing
description: Delegate tasks, choose models and report failures.
---

Fern asks the main agent, called the Orchestrator, to start a worker early for substantive tasks and handle simple requests directly. To work alone, ask the Orchestrator to stay solo or pass `--no-orchestrator` to skip the prompt for this launch. Workers can use a different harness and cannot start or manage other Fern workers.

New, continued and resumed sessions get the [same prompt](../prompts/driver.txt). Fern appends it to Claude Code's system prompt or Codex's developer instructions. Antigravity gets an `AGENTS.md` in a temporary workspace removed on exit. Fern leaves your project files and harness settings unchanged.

The Orchestrator assigns one writer per shared change and checks progress before reassigning it. It asks workers for evidence and any checks they could not run. Independent reviewers submit their findings before the Orchestrator shares their conclusions.

Fern gives Codex up to 15 seconds to start and return the current developer instructions. If that request times out, Fern stops the launch so the existing instructions are preserved. Codex receives the combined developer instructions in a `-c` argument. Anyone who can inspect the process arguments can see those instructions.

Fern checks executable copies on `PATH`, in `~/.local/bin` and under nvm. The newest reported harness version wins, with search order breaking ties. Claude 5.6 models require Claude Code 2.1.354 or later. Fern checks versions in parallel and allows 15 seconds for a newly installed client to start. If a check times out, Fern names the copy whose version is unknown and stops the comparison. Try again after the client finishes starting.

## Fern tools

| Tool | Use |
| --- | --- |
| `routing_guide` | The Orchestrator can read model recommendations by domain. Takes no arguments. |
| `worker_start` | Give a task type, title and prompt. Fern returns the worker ID and resolved settings immediately. Questions and final replies arrive automatically with push delivery. |
| `worker_status` | Check the latest reply, reply history, pending messages, last delivered sequence or error. |
| `task_list` | List each worker’s model, effort, access, workspace, progress and estimated cost. |
| `tell_worker` | Send a note, question or answer to a peer in the same run. The Orchestrator gets a copy. |
| `worker_send` | Send a message to one worker or `*` for working, waiting and resumable idle workers. Pass the question’s sequence in `re` to answer it. Set `wake: false` to leave an idle worker asleep. |
| `tell_lead` | Workers send notes and questions to the lead. |
| `worker_wait` | Leads without push delivery wait up to 20 seconds for messages. |
| `worker_stop` | Stop a running worker and its child processes. |
| `milestones` | Start at zero with a total and the first label. Update the count and next label at each milestone. Set `title` to rename the task. |
| `say` | A running worker can show a one-line status. |
| `worker_state` | A running worker can report `waiting` with an optional reason, then return to `working`. |
| `report_failure` | The Orchestrator records a worker failure and who is to blame. See [Failures](#failures). |
| `commit` | A running worker commits its changes in its own worktree and returns the commit ID. |

### Roles and status

Use the optional `role` on `worker_start` to select the brief and avatar. The task still determines routing and the default workspace. Ask the Orchestrator to call `roles_list` for the full list with purposes.

- Find answers with `researcher`, `explorer`, `librarian` or `quick-lookup`.
- Build with `implementer`, `implementer-hard`, `coder` or `long-horizon`.
- Check quality with `reviewer`, `debugger`, `tester` or `profiler`.
- Create with `designer`, `writer` or `animator`.
- Plan and analyze with `planner`, `architect` or `analyst`.
- Operate with `operator`.

Workers can call `say({"text":"I found the resize bug."})` independently of milestones. Keep it to one sentence of at most 44 characters. Use plain language that is safe for anyone watching. A new line replaces only that worker's previous status. Leave secrets, code and private inputs out. Neither tool accepts a target worker.

## Model selection

The Orchestrator can call `routing_guide` to load [model recommendations](../prompts/routing-guide.json). They draw on external benchmarks, where models attempt a set of tasks and are scored against stated criteria. Fern does not grade each worker’s answer or use these scores for automatic routing. The Orchestrator should set `model` only when you name a model.

Omit `effort` in `worker_start` to use the selected model’s [catalog default](../cli/models.json). Claude Opus 5.6 and Sonnet 5.6 both start at `medium`. Task size defaults to `medium` and affects the quota requirement and cost estimate. Fern compares costs at each candidate’s resolved effort.

A retry is a new `worker_start` in the same run with the same task type and the latest matching worker’s original or current title. Fern ignores extra whitespace and preserves case. You can revise the prompt or change models. A follow-up with `worker_send` continues the existing worker at the same effort.

If the previous attempt failed or you used `report_failure` for an incomplete or incorrect result, Fern raises effort one level from that attempt, from `medium` to `high`, then `xhigh`, then `max`. The selected model’s highest supported level is the ceiling. A successful attempt without a failure report resets the next start to the model default.

An explicit `effort` takes precedence. Fern keeps it across failed retries until you choose a different level. A named model that cannot honor it returns the supported choices. The start result and `task_list` show `effort` and `effort_source` (`explicit`, `default` or `climbed`), access and workspace. A retry at the ceiling still reports `climbed`.

Fern starts with the cheapest eligible model. On later starts of the same task type, it skips models with recent worker failures and steps up by cost. If all eligible models have failed, Fern returns an error. Set `FERN_FAILURE_WINDOW_DAYS` before starting the daemon to change the default 14-day window.

Small, medium and large tasks require 5%, 15% and 40% quota left in every reported window. `implement_hard` and `long_horizon` need twice as much. A small `quick` task needs 1%. A recognized quota error blocks the pool until reset, or until the failure window ends if no reset is known.

To override cost, failure history and minimum headroom, pass an exact [model ID](../cli/models.json) in `model`. It still needs to be enabled, signed in and below its quota limit.

## Failures

Fern records a failure when a running worker fails or is stopped. A retry in the same run with the same title and task type also counts if that turn has no failure yet. A message that resumes a worker does not count as a retry. Fern blames the Orchestrator for a recorded retry with a rewritten brief on the same model.

Before retrying a wrong, incomplete, broken, slow or costly result, the Orchestrator should call `report_failure` once if Fern has not already recorded it. Pass `worker`, `kind`, `explanation` and `blame`. Use `orchestrator` for a bad brief and `worker` for a worker error. Only worker blame affects model selection.

Run `fern failures` to see recent counts by worker model and by driver model. Review [failure sharing](account.md#share-failures) before sending reports to your account.

## Workspace access

The Orchestrator's directory defaults to the terminal or chat workspace. An explicit `cwd` can point to another checkout. Relative paths resolve from the Orchestrator's directory.

Writing tasks get their own worktree at `runs/<run>/<worker>` on branch `fern/<run>/<worker>`, based on the Orchestrator's HEAD. Other tasks use the Orchestrator's directory. Set `workspace` to `own` or `shared` to override the task default. The worker prompt and start result identify the path, branch and base commit.

Outside Git, Fern copies the project into the worker directory and leaves results there for the Orchestrator to collect. Fern skips links, special files and common build and dependency directories. If the copy would exceed 100 MiB or 10,000 entries, the worker shares the original directory. The start result reports this in `workspace.shared` and `workspace.note`. Fern keeps and lists changed copies during pruning.

A running worker can use `commit` to stage its changes and return the commit ID for the Orchestrator to integrate.

Workers run with full access by default. Set `full_access: false` to sandbox file access. Sandboxed Codex and Antigravity workers can use the network.

**Sandboxed Claude has no general shell network access.** WebFetch and WebSearch remain available. For Bash commands such as `curl`, Fern preapproves up to 128 HTTP or HTTPS host and port pairs from URLs in the current launch text. Include every required URL, including redirect destinations, in the task or resume message. Repeat them on each resume. A mid-turn message cannot change a running sandbox.

The [Claude Code sandbox settings](https://code.claude.com/docs/en/settings-reference#sandbox-network-alloweddomains) support individual domains and subdomains. A bare wildcard does not grant general outbound access. The start result’s `access.internet` includes web tools.
