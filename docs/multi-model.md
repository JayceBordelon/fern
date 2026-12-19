# Many models, one garden

Claude Code, Codex and Antigravity can each drive Claude, GPT and Gemini workers. The driver is the big gardener. Each worker wears a badge that leads with its task title, followed by its exact model and effort in dim text.

To drive with Antigravity, run `fern pref`, select Antigravity and choose a model. Fern launches `agy` with `--dangerously-skip-permissions` and a temporary workspace directory containing the [garden MCP configuration](https://antigravity.google/docs/cli/mcp/) for this run. Fern removes the directory on exit and leaves your project and global settings alone. Continue reopens the latest conversation and Resume opens Agent View.

## Drivers and workers

- **The driver** is the session you talk to, started with `fern`. It plans, splits the work and reads what comes back.
- **A worker** is a separate Codex, Claude Code or Antigravity run the driver starts through the garden's MCP tools. It does one task and reports back.
- Keep the driver for judgment and the workers for well-scoped tasks. A worker sees only the prompt it was given, so give it everything it needs.

## The tools

The garden serves these over MCP (as `garden` in the harnesses Fern launches):

| Tool | What it does |
| --- | --- |
| `roles_list` | Built-in worker roles and their purposes. |
| `worker_start` | Takes `{task, title, prompt, size?, role?, model?, full_access?, cwd?}`. Returns `worker`, `status`, `harness`, `model`, `effort` and `reason`. |
| `worker_status` | `title`, `working`, `idle`, `failed` or `stopped`, its last reply once idle, its error once failed. |
| `worker_send` | A follow-up to an idle worker in the same session. |
| `worker_stop` | Stops a working worker. |
| `milestones` | `{agent?, done, total, label, title?}`: progress a track can show and an optional refined task title. |
| `report_failure` | Main driver only. Takes `{worker, kind, explanation, blame}` to report a worker or orchestrator failure. |

## Choosing a worker

Give the driver a task. It can call `worker_start` directly.

```json
{ "task": "review", "title": "Review parser bounds", "size": "small", "prompt": "Review the parser change for off-by-one errors." }
```

| Task | Default role | Effort for small / medium / large |
| --- | --- | --- |
| `explore` | explorer | low / medium / high |
| `research` | researcher | medium / high / xhigh |
| `implement` | implementer | medium / high / xhigh |
| `implement_hard` | implementer-hard | high / xhigh / max |
| `review` | reviewer | medium / high / xhigh |
| `long_horizon` | long-horizon | high / xhigh / max |
| `quick` | quick-lookup | low / low / medium |

Fern looks for quota left in every window of a signed-in pool. Small, medium and large tasks need at least 5%, 15% and 40% left, respectively. Hard implementation and long-horizon tasks need twice as much. A pool without reported limits counts as having enough quota. If none has enough, Fern picks from the pool with the most quota left in its tightest window and explains why. Exhausted pools are unavailable.

Fern estimates token cost at the effort the task calls for, clamped to the highest effort the model accepts. Among the models that pass the quota check, the cheapest wins unless it had a worker failure on the same kind of task in the past 14 days. Failures blamed on the driver do not count. If every eligible model has a recent failure, Fern picks the one whose latest failure is oldest. The route reason gives the estimated cost, any models skipped for recent failures and the chosen pool's quota.

Only pass `model` when the user names one. Use the exact id from the catalog in `cli/models.json`, such as `gpt-6.2-astra` or `agy:claude-opus-5-5` for a Claude model hosted by Antigravity. An override takes precedence over price, recent failures and minimum headroom. The model must still be enabled and eligible for the task, with a signed-in pool that has quota left. Light-only models are eligible for small and medium `quick` tasks.

A follow-up resumes the original session with its model and effort. For [Antigravity headless runs](https://antigravity.google/docs/cli/headless/), Fern passes the conversation id back with `--conversation`.

The driver checks on a worker with `worker_status`. Nothing wakes the driver when a worker finishes.

## Failure capture

Fern tracks failures locally in daemon memory so the router steps up immediately on retries, and uploads them only when `share_failures` is enabled. A failure is captured in four ways:

- `follow_up`: sending a follow-up with `worker_send` to an idle worker. The follow-up message is recorded as the explanation.
- `retry`: starting a new worker with the same task type and title in the same run after an earlier worker finished.
- `worker_failed`: a worker ending failed or stopped with `worker_stop`. Its error is the explanation.
- `user`: the main driver calling `report_failure(worker, kind, explanation, blame)` with a kind from `wrong_result`, `incomplete`, `broke_something`, `too_slow` or `too_costly`.

When the brief itself was under-specified or misleading, the failure has `blame: "orchestrator"` and records the driver's harness, model and effort from main-thread telemetry along with the brief it wrote. Orchestrator failures are reported through `report_failure` and are also detected automatically when a retry goes to the same model with a rewritten brief. They never count against a worker model.

For git workspaces with an `origin` remote and a `HEAD` commit, capture records the normalized remote URL, `base_sha` from `worker_start` and `head_sha` from the latest commit or a `git stash create` snapshot pinned at `refs/fern/<id>`. Outside git, capture records a gzipped copy of the reply and changed files, capped at 64 KB. See [Your Fern account](account.md) for consent and cloud sync.

## Access

- Codex runs with `-s workspace-write`, Claude with `--permission-mode acceptEdits` and no prompts answered, and Antigravity with `--dangerously-skip-permissions`.
- When a Codex worker starts in a git worktree, Fern adds `git rev-parse --git-common-dir` to `sandbox_workspace_write.writable_roots` so the worker can commit inside the sandbox.
- `full_access: true` lifts sandboxing for one task. Only set it when you asked for it. The garden marks those workers with `! full` in red so nobody misses it.
- The driver runs on your own harness login, with whatever flags you passed after `--` to `fern`.

## Milestones

- Claude Code, Codex and Antigravity workers all receive the garden MCP tools and can leave out `agent`. Antigravity workers mount them through a temporary `--add-dir` workspace that Fern removes when the turn ends.
- Report the plan first (`done: 0`, `total`, the first milestone as `label`), then again each time one is reached. Never save them for the end.
- In a Claude Code driver, subagents call the same `milestones` tool and leave out `agent`: a hook Fern passes at launch fills in the subagent's own id.

## Privacy

- The garden listens on `127.0.0.1` only and keeps metadata locally: ids, model names, token counts and outcomes.
- Fern disables content logging for all three drivers and keeps worker replies out of the local event log.
- Failure reports upload task content only when `share_failures` is turned on.
- Accounts are read only through each CLI's own status command. Fern never opens a credential file.

More runtime details live in [garden.md](garden.md).
