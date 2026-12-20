---
title: Many models, one garden
description: Drivers, workers, garden MCP tools, access levels and milestones across Claude, GPT and Gemini.
---

# Drivers and workers

Your driver splits work into tasks and checks the results. Each worker sees its own brief. Include the workspace, constraints and checks it needs.

## Garden tools

| MCP tool | Use |
| --- | --- |
| `worker_start` | Supply `task`, `title` and `prompt`. Optionally set `size`, `role`, `model`, `cwd` or `full_access`. Fern returns a worker ID, harness, model, effort and reason. |
| `worker_status` | Poll for the last reply or error. The driver receives no automatic notification. |
| `worker_send` | Resume a worker's session with the same model and effort. |
| `worker_stop` | Stop a running worker and its child processes. |
| `roles_list` | See the [built-in roles](config.md). |
| `milestones` | Start at zero with a total and first label. Update the count and next label at each step. An optional `title` renames the task. |
| `commit` | A running worker can supply a message to stage all changes and commit with the configured Git identity. The tool returns the new commit ID. |
| `report_failure` | The main driver supplies `worker`, `kind`, `explanation` and `blame`. |

## How Fern chooses

Fern estimates token cost at the highest effort the model supports up to the task's target. Medium is the default size.

| Task | Small | Medium | Large |
| --- | --- | --- | --- |
| `quick` | low | low | medium |
| `explore` | low | medium | high |
| `research`, `implement`, `review` | medium | high | xhigh |
| `implement_hard`, `long_horizon` | high | xhigh | max |

Small, medium and large tasks require 5%, 15% and 40% left in each reported quota window. Hard implementation and long tasks need twice as much. A small quick lookup can use the last 1%.

A quota error blocks every model in that pool until reset. It does not count against the model afterward.

The cheapest eligible model wins. Fern skips models that failed the same task type in the past 14 days. Set `FERN_FAILURE_WINDOW_DAYS` before starting the daemon to change this window. If nothing qualifies, the driver gets an error.

To request a model, use its exact [catalog ID](../cli/models.json), such as `gpt-6.2-sol` or `agy:claude-opus-5-5`. This overrides price, past failures and minimum headroom. The model must be enabled and its pool signed in with quota remaining.

## What counts as a failure

Fern records a failure when a worker fails or stops, gets a follow-up while idle, or is retried with the same title and task type in one run. A rewritten brief sent to the same model counts against the driver. Driver mistakes never disqualify worker models.

Use `report_failure` for a wrong result, incomplete work, breakage, delay or excessive cost. Set `blame` to `orchestrator` if the brief was unclear or misleading, otherwise use `worker`. See [what gets shared](account.md).

## Access

Give each worker a separate, clean Git worktree. Check the diff before requesting a commit.

Codex workers can write in the workspace. Claude Code accepts edits without interactive prompts. Antigravity skips permission prompts. Use `full_access` only when you authorize it for that task. The garden marks those workers with `! full`.
