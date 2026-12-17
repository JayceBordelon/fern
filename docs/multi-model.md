# Many models, one garden

Any harness Fern launches can drive workers of either family: Claude driving Claudes and GPT models, Codex driving Claudes, GPT driving GPT. The driver is the big gardener. Each worker is a friend in the garden with a badge: its family mark, its role, the exact model, its effort and the profile it runs on.

## Drivers and workers

- **The driver** is the session you talk to, started with `fern start`. It plans, splits the work and reads what comes back.
- **A worker** is a separate Codex or Claude run the driver starts through the garden's MCP tools. It does one task and reports back.
- Keep the driver for judgment and the workers for well-scoped tasks. A worker sees only the prompt it was given, so give it everything it needs.
- Use the other family for review. A reviewer from a different family than the implementer catches different mistakes.

## The tools

The garden serves these over MCP (as `garden` in the harnesses Fern launches):

| Tool | What it does |
| --- | --- |
| `roles_list` | The roles you configured, each with its candidate models, the recommended one first. |
| `worker_start` | Starts a worker: `{role, model, profile?, prompt, full_access?, cwd?}`. Returns its id at once. |
| `worker_status` | `working`, `idle`, `failed` or `stopped`, its last reply once idle, its error once failed. |
| `worker_send` | A follow-up to an idle worker in the same session. |
| `worker_stop` | Stops a working worker. |
| `milestones` | `{agent?, done, total, label}`: progress a track can show. |

## Always ask which model

This is the standard: **before a driver hands out work, it asks you which model to use.**

- The driver calls `roles_list`, then offers that role's candidates as a pick list, recommended first.
- In Claude Code it asks with its AskUserQuestion tool. In other harnesses, with whatever that harness uses to ask.
- `worker_start` without a model does not guess. It returns an error that lists the choices to offer.
- Effort comes from the candidate and is always passed explicitly, since some models default low.

## Access

- Workers write in their workspace and nowhere else: Codex runs with `-s workspace-write`, Claude with `--permission-mode acceptEdits` and no prompts answered.
- `full_access: true` lifts that for one task. Only set it when you asked for it. The garden marks those workers with `! full` in red so nobody misses it.
- The driver runs with whatever its profile says (see [config.md](config.md)).

## Milestones

- Workers Fern starts are told to report milestones and are known by their own id, so they can leave out `agent`.
- Report the plan first (`done: 0`, `total`, the first milestone as `label`), then again each time one is reached. Never save them for the end.
- In Claude Code, subagents use the mod's own `mcp__fern__milestones` tool, and the mod's hooks pass their progress to the garden.

## Privacy

- The garden listens on 127.0.0.1 only and keeps metadata: ids, model names, token counts, durations, outcomes.
- Fern launches every harness with prompt, response and tool content logging off, and drops any attribute it does not need before it is stored.
- A worker's last reply is held in memory for its driver and never written down.
- Accounts are read only through each CLI's own status command. Fern never opens a credential file.

More in [garden.md](garden.md).
