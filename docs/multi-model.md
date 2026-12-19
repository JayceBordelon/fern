# Many models, one garden

Claude Code, Codex and Antigravity can each drive Claude, GPT and Gemini workers. The driver is the big gardener. Each worker wears a badge that leads with its task title, followed by its exact model and effort in dim text.

To drive with Antigravity, run `fern pref`, select Antigravity and choose a model. Fern launches `agy` with `--dangerously-skip-permissions` and a temporary workspace directory containing the [garden MCP configuration](https://antigravity.google/docs/cli/mcp/) for this run. Fern removes the directory on normal exit and leaves your project and global settings alone. Continue reopens the latest conversation and Resume opens Agent View.

## Drivers and workers

- **The driver** is the session you talk to, started with `fern`. It plans, splits the work and reads what comes back.
- **A worker** is a separate Codex, Claude Code or Antigravity run the driver starts through the garden's MCP tools. It does one task and reports back.
- Keep the driver for judgment and the workers for well-scoped tasks. A worker sees only the prompt it was given, so give it everything it needs.

## The tools

The garden serves these over MCP (as `garden` in the harnesses Fern launches):

| Tool | What it does |
| --- | --- |
| `roles_list` | Optional roles and their purposes. |
| `worker_start` | Takes `{task, title, prompt, size?, role?, model?, full_access?, cwd?}`. Returns `worker`, `status`, `harness`, `model`, `effort` and `reason`. |
| `worker_status` | `title`, `working`, `idle`, `failed` or `stopped`, its last reply once idle, its error once failed. |
| `worker_send` | A follow-up to an idle worker in the same session. |
| `worker_stop` | Stops a working worker. |
| `milestones` | `{agent?, done, total, label, title?}`: progress a track can show and an optional refined task title. |

## Choosing a worker

Give the driver a task. It can call `worker_start` directly.

```json
{ "task": "review", "title": "Review parser bounds", "size": "small", "prompt": "Review the parser change for off-by-one errors." }
```

Fern looks for quota left in every window of a signed-in pool. Small, medium and large tasks need at least 5%, 15% and 40% left, respectively. Hard implementation and long-horizon tasks need twice as much. A pool without reported limits counts as having enough quota. If none has enough, Fern picks from the pool with the most quota left in its tightest window and explains why. Exhausted pools are unavailable.

Fern estimates token cost at the effort the task calls for. Among the models that pass the quota check, the cheapest wins unless it had a worker failure on the same kind of task in the past 14 days. Failures blamed on the driver do not count. If every eligible model has a recent failure, Fern picks the one whose latest failure is oldest. The route reason gives the estimated cost, any models skipped for recent failures and the chosen pool's quota.

Only pass `model` when the user names one. Use the exact id from the catalog in `cli/models.json`, such as `gpt-6.2-astra` or `agy:claude-opus-5-5` for a Claude model hosted by Antigravity. An override takes precedence over price, recent failures and minimum headroom. The model must still be enabled and eligible for the task, with a signed-in pool that has quota left. Light-only models are eligible for small and medium `quick` tasks.

A follow-up resumes the original session with its model and effort. For [Antigravity headless runs](https://antigravity.google/docs/cli/headless/), Fern passes the conversation id back with `--conversation`.

The driver checks on a worker with `worker_status`, as [worker results](garden.md#worker-results) explains.

## Access

- Codex runs with `-s workspace-write`, Claude with `--permission-mode acceptEdits` and no prompts answered, and Antigravity with `--dangerously-skip-permissions`.
- `full_access: true` lifts that for one task. Only set it when you asked for it. The garden marks those workers with `! full` in red so nobody misses it.
- The driver runs on your own harness login, with whatever flags you passed after `--` to `fern`.

## Milestones

- Claude Code and Codex workers receive the garden MCP tools and can leave out `agent`. Antigravity workers report start and finish through Fern. The driver can send milestones for them by id.
- Report the plan first (`done: 0`, `total`, the first milestone as `label`), then again each time one is reached. Never save them for the end.
- In a Claude Code driver, subagents call the same `milestones` tool and leave out `agent`: a hook Fern passes at launch fills in the subagent's own id.

## Privacy

- The garden listens on 127.0.0.1 only and keeps metadata: ids, model names, token counts, durations, outcomes.
- Fern disables content logging for all three drivers and keeps Antigravity worker replies out of the log.
- A worker's last reply is held in memory for its driver and never written down.
- Accounts are read only through each CLI's own status command. Fern never opens a credential file.

More in [garden.md](garden.md).

See [Learning from checked work](feedback.md) for verdicts, context matching and the comparison tests.
