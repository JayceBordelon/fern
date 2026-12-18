# Many models, one garden

Claude Code, Codex and Antigravity can each drive Claude, GPT and Gemini workers. The driver is the big gardener. Each worker wears a badge with its family mark, role, exact model, effort and profile.

## Drivers and workers

- **The driver** is the session you talk to, started with `fern start` (or `fern agy`). It plans, splits the work and reads what comes back.
- **A worker** is a separate Codex, Claude Code or Antigravity run the driver starts through the garden's MCP tools. It does one task and reports back.
- Keep the driver for judgment and the workers for well-scoped tasks. A worker sees only the prompt it was given, so give it everything it needs.

## The tools

The garden serves these over MCP (as `garden` in the harnesses Fern launches). Claude Code gets it over HTTP and Codex through Fern's stdio shim, each with the run on its command line. agy reads MCP servers only from its user-level `mcp_config.json`, so `fern start` runs `agy mcp add garden -- fern mcp` before each launch. That one entry serves every session: the shim takes its run from `FERN_RUN`, which agy passes to the servers it starts, and Fern launches agy with `--no-server` so a shared server cannot start them in another environment. A plain `agy` session sees the entry too, and the server fails to start there since no run is set. Remove it with `agy mcp remove garden`.

| Tool | What it does |
| --- | --- |
| `roles_list` | Optional roles and their purposes. |
| `worker_start` | Takes `{task, prompt, size?, role?, model?, profile?, full_access?, cwd?}`. Returns `worker`, `status`, `harness`, `model`, `effort` and `reason`. |
| `worker_status` | `working`, `idle`, `failed` or `stopped`, its last reply once idle, its error once failed. |
| `worker_send` | A follow-up to an idle worker in the same session. |
| `worker_stop` | Stops a working worker. |
| `milestones` | `{agent?, done, total, label}`: progress a track can show. |

## Choosing a worker

Give the driver a task. It can call `worker_start` directly.

```json
{ "task": "review", "size": "small", "prompt": "Review the parser change for off-by-one errors." }
```

Fern [chooses one route](garden.md#worker-routing) and explains it. Only pass `model` when the user names one. Use the exact id from [the catalog](../cli/models.json), such as `gpt-6.2-astra` or `agy:claude-opus-5-5` for a Claude model hosted by Antigravity. The same sign-in, quota and quality checks apply to an override. A follow-up resumes the original session with its model and effort. For [Antigravity headless runs](https://antigravity.google/docs/cli/headless/), Fern passes the conversation id back with `--conversation`. An interactive Claude Code driver with the Fern mod is told each time a turn finishes, so it needs no polling ([worker results](garden.md#worker-results)). Codex and Antigravity drivers have no way to receive that message, so they ask `worker_status`.

## Access

- Codex runs with `-s workspace-write`, Claude with `--permission-mode acceptEdits` and no prompts answered, and Antigravity with `--sandbox --mode accept-edits`.
- `full_access: true` lifts that for one task. Only set it when you asked for it. The garden marks those workers with `! full` in red so nobody misses it.
- The driver runs with whatever its profile says (see [config.md](config.md)).

## Milestones

- Claude Code and Codex workers receive the garden MCP tools and can leave out `agent`. Antigravity workers report start and finish through Fern. The driver can send milestones for them by id.
- Report the plan first (`done: 0`, `total`, the first milestone as `label`), then again each time one is reached. Never save them for the end.
- In Claude Code, subagents use the mod's own `mcp__fern__milestones` tool, and the mod's hooks pass their progress to the garden.

## Privacy

- The garden listens on 127.0.0.1 only and keeps metadata: ids, model names, token counts, durations, outcomes.
- Fern disables content logging for Claude Code and Codex telemetry and keeps Antigravity replies out of the log. agy 1.6.0 documents no content switch for its telemetry, and it sent no content.
- A worker's last reply is held in memory for its driver and never written down.
- Accounts are read only through each CLI's own status command. Fern never opens a credential file.

More in [garden.md](garden.md).
