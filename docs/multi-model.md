---
title: Workers and routing
description: Delegate tasks, choose models and report failures.
---

Fern asks the main agent, called the driver, to start a worker early for substantive tasks and handle simple requests directly. To work alone, ask the driver to stay solo or pass `--no-orchestrator` to skip the prompt for this launch. Workers can use a different harness and cannot start or manage other Fern workers.

New, continued and resumed sessions get the [same prompt](../cli/assets/driver.txt). Fern appends it to Claude Code's system prompt or Codex's developer instructions. Antigravity gets an `AGENTS.md` in a temporary workspace removed on exit. Fern leaves your project files and harness settings unchanged.

The driver assigns one writer per shared change and checks progress before reassigning it. It asks workers for evidence and any checks they could not run. Independent reviewers submit their findings before the driver shares their conclusions.

Codex receives the combined developer instructions in a `-c` argument. Anyone who can inspect the process arguments can see those instructions.

## Garden tools

| Tool | Use |
| --- | --- |
| `routing_guide` | The driver can read model recommendations by domain. Takes no arguments. |
| `worker_start` | Give a task type, title and prompt. Fern returns a worker ID and explains its model and effort choice. |
| `worker_status` | Check progress, the last reply or an error. |
| `task_list` | List this run’s workers, progress and estimated costs. |
| `worker_send` | Correct a finished worker in the same session. Start a new worker for unrelated work. |
| `worker_stop` | Stop a running worker and its child processes. |
| `milestones` | Start at zero with a total and the first label. Update the count and next label at each milestone. Set `title` to rename the task. |
| `say` | A running worker can show a short sentence above its character for four seconds. |
| `worker_state` | A running worker can report `waiting` with an optional reason, then return to `working`. |

### Specialists and speech

Set the optional `specialist` on `worker_start` to give the worker a focused brief and matching character. Its role, model routing and permissions still apply. With no specialty, the garden uses the existing role to choose a character.

- Build with `researcher`, `coder` or `reviewer`.
- Check quality with `debugger`, `tester` or `profiler`.
- Create with `designer`, `writer` or `animator`.
- Plan with `planner`, `explorer` or `architect`.
- Operate with `analyst`, `operator` or `librarian`.

Workers can call `say({"text":"I found the resize bug."})` independently of milestones. Keep it to one sentence of at most 44 characters. Use plain language that is safe for anyone watching. A new line replaces only that worker's previous bubble. Leave secrets, code and private inputs out. Neither tool accepts a target worker.

## Model selection

The driver can call `routing_guide` to load [model recommendations](../cli/routing-guide.json). They draw on external benchmarks, where models attempt a set of tasks and are scored against stated criteria. Fern does not grade each worker’s answer or use these scores for automatic routing. The driver should set `model` only when you name a model.

Set the task type and size in `worker_start`. Size defaults to medium. Fern picks the highest supported effort up to the task's target, then compares estimated token costs.

Fern starts with the cheapest eligible model. On later starts of the same task type, it skips models with recent worker failures and steps up by cost. If all eligible models have failed, Fern returns an error. Set `FERN_FAILURE_WINDOW_DAYS` before starting the daemon to change the default 14-day window.

Small, medium and large tasks require 5%, 15% and 40% quota left in every reported window. `implement_hard` and `long_horizon` need twice as much. A small `quick` task needs 1%. A recognized quota error blocks the pool until reset, or until the failure window ends if no reset is known.

To override cost, failure history and minimum headroom, pass an exact [model ID](../cli/models.json) in `model`. It still needs to be enabled, signed in and below its quota limit.

## Failures

Fern records a failure when a running worker fails or is stopped. An idle follow-up or a retry in the same run with the same title and task type also counts if that turn has no failure yet. Fern blames the driver for a recorded retry with a rewritten brief on the same model.

Before retrying a wrong, incomplete, broken, slow or costly result, the driver should call `report_failure` once if Fern has not already recorded it. Pass `worker`, `kind`, `explanation` and `blame`. Use `orchestrator` for a bad brief and `worker` for a worker error. Only worker blame affects model selection.

Run `fern failures` to see recent counts by worker model and by driver model. Review [failure sharing](account.md#share-failures) before sending reports to your account.

## Workspace access

Assign each worker a clean Git worktree with `cwd`. A running worker can use `commit` with a message to stage all changes in that worktree and commit with the configured Git identity. The tool returns the commit ID.

Codex workers can write in their workspace. Claude Code workers accept edits without prompting. Antigravity workers skip permission prompts. Authorize `full_access` per task to bypass Codex sandboxing and approvals or Claude Code permission checks. The garden marks those workers with `! full`.
