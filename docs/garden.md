# How the garden works

`fern` and `fern garden` share one daemon. Before its first session on a machine, `fern` signs you in with Google through this daemon's `/auth/callback`. [Your Fern account](account.md) covers sign-in, where the session lives and the two consent choices.

`fern` and `fern garden` both check `GET /health` on `127.0.0.1:4319`. If Fern does not answer, they launch `fern daemon` once in the background and wait up to 3000 ms for it to answer. Set `FERN_DAEMON_TIMEOUT_MS` to change the limit.

The daemon reports the number of connected viewers in `/health`. When that count is zero, `fern` keeps the chat active on the left, opens `fern garden` on the right and polls `/health` until a viewer connects (up to 5000 ms) before starting the harness.

- Inside tmux, Fern splits the current pane with `split-window -h -d`. This applies even inside Ghostty.
- In Ghostty on macOS, Fern uses AppleScript to split the focused terminal and return focus to it.

Elsewhere, Fern prints `Open the garden beside this: fern garden`. Fern skips both the split and the hint if a viewer is connected, an older daemon omits the count, or you pass `--no-garden`. The daemon still collects telemetry.

`fern garden` follows the daemon's stream and exits cleanly when the daemon stops. `fern garden --attach <run>` shows one run. Closing a viewer or ending a session leaves the daemon running. Run `fern status` to inspect the daemon, live runs, workers, quota, cloud sync and logins (`GET /status` serves runs and workers). Run `fern stop` to stop every worker and its child process tree, close garden viewers, stop the daemon and verify port 4319 is free.

1. **Ingest.** OTLP/HTTP logs and traces arrive on `127.0.0.1:4318`, protobuf or JSON. Each harness is described by a mapping file in `cli/mappings` that says which events mean usage, compaction or a tool call and which attributes hold the session, model and tokens. Claude Code's hooks, the MCP tools and the workers add the rest on `127.0.0.1:4319`.
2. **Reduce.** Every run message lands in one log, then in the reducer, which keeps each run's driver, its fill and its crew.
3. **Render.** Fern's own drawing core (the same one the Claude Code mod draws its pane with) turns a run into the garden, redrawn on each change and each resize.

The daemon binds port 4318 first. Only one daemon can hold it, even across different `FERN_HOME` directories.

## Runs

`fern` gives each session a run id and sends it as the OTLP resource attribute `fern.run`. Everything in a run shares one garden: the driver, its subagents and its workers. A session started without Fern is a run of its own.

## Worker routing

The driver gives `worker_start` a `task`, a short plain-language `title` (at most about 40 characters) and a `prompt`. Choose `small`, `medium` (the default) or `large` for `size`. An optional `role` changes the worker's prompt. The response names one harness, model and effort and gives a short reason, and `worker_status` returns the worker's `title`. A user can pin a catalog id with `model`. [Worker examples](multi-model.md) cover overrides and follow-ups.

| Task | Default role | Effort for small / medium / large |
| --- | --- | --- |
| `explore` | explorer | low / medium / high |
| `research` | researcher | medium / high / xhigh |
| `implement` | implementer | medium / high / xhigh |
| `implement_hard` | implementer-hard | high / xhigh / max |
| `review` | reviewer | medium / high / xhigh |
| `long_horizon` | long-horizon | high / xhigh / max |
| `quick` | quick-lookup | low / low / medium |

[The router](../cli/router.ts) makes one pass over the dated catalog in `cli/models.json`. Its three inputs are availability, benchmark-derived task fit and cost.

1. Fern checks the CLI logins and the most used quota window in each pool. One exhausted window rules out that pool. A signed-in account with no reported windows remains eligible with `quota unknown` and no cost penalty.
2. Fit runs from 1 to 5. Fern requires 4 (strong), or 5 (preferred) for hard implementation and long runs. Haiku and Luna can take only small or medium quick tasks. Argon is unavailable. An override has to pass the same checks.
3. Fern uses the highest supported effort up to the table entry. It estimates API cost for 8K, 64K or 300K input tokens by size, applying long rates above the catalog threshold. Output including reasoning is budgeted at 1K, 2K, 4K, 8K or 16K tokens from low through max. These estimates compare quota use. They do not predict a bill or a plan's exact token allowance.

The lowest estimated cost divided by task fit and the fraction of quota left wins. Exact ties keep catalog order. With no eligible route, or a CLI that cannot launch, `worker_start` returns an error and no worker starts. A turn that fails is reported to the driver like any other finish, without trying another model.

## Task verdicts

With Routing optimization on, the main driver can call `task_verdict` with `category`, `verdict` (`pass` or `fail`) and a `failure` reason for a fail. Give the `worker` ID from `worker_start` to evaluate that worker. Omit it to evaluate the driver's own run. A second verdict for the same task corrects the first. A worker finishing a turn does not by itself submit a verdict.

The driver can call `routing_profile` with an optional positive `days` window (default 90). It returns synced task and pass counts, pass rate, average known cost and last evaluation time by category, harness and model. Workers have neither tool. The router still makes the local decision described above.

## Worker results

An interactive Claude Code driver launched with `fern` and the Fern mod can hand off work with `worker_start` and go idle. Each time a worker finishes, whichever harness the router chose (Claude Code, Codex or Antigravity), Fern sends its id, status (`idle`, `failed` or `stopped`) and any final reply or error to that driver's conversation. The message wakes an idle driver or joins its running turn after the current tool calls. A follow-up with `worker_send` gets its own notification. No polling script is needed.

The mod runs `fern workers --run <id>` to keep one request open to `GET /workers`. The daemon matches its `X-Fern-Run` header to the one on `worker_start`. This stream carries live results only. It never counts as a garden viewer. The garden keeps replies out of the log. Claude Code can retain the delivered message in its own conversation history.

If the stream closes or Claude Code refuses a message, the mod reports it in the transcript. Use `worker_status` to look up a result, including from Codex or a driver without the mod. After updating Fern, stop an older daemon with `fern stop` once its workers have finished, then run `fern`.

## What each harness sends

| Signal | Claude Code | Codex |
| --- | --- | --- |
| Fill | `api_request` tokens over its `context_window_size` | `sse_event` input tokens over the window in Codex's own model catalog (`codex debug models`) |
| Pruning | `compaction`, and `/clear` through the mod's hook | none sent, so a fill drop over 40% counts as one |
| Subagents | the mod's `PreToolUse` (`Agent`/`Task` description), `SubagentStart` and `SubagentStop` hooks | not shown yet |
| Model and effort | `model`, `effort` | `model`, `reasoning_effort` |
| Workers | started by the garden itself | started by the garden itself |

Claude Code OTLP does not emit a subagent start event or tool descriptions (`OTEL_LOG_TOOL_DETAILS=0`). Instead, the mod's `PreToolUse` hook on `Agent` and `Task` reads only `tool_input.description` and `subagent_type` to pair each subagent's task title with `SubagentStart`. When no description is available, the garden falls back to `agent_type`.

Claude Code and Codex workers receive a required milestone instruction asking them to plan 3 to 7 milestones up front, call `milestones` with `done: 0` and the first label before starting, and report each milestone the moment it is reached. Both the garden `milestones` tool and the mod's `mcp__fern__milestones` tool accept an optional `title` argument so an agent can refine its title as it learns. Antigravity workers skip the milestone instruction until wired to the garden MCP server.

When a harness does not send something, the garden shows nothing for it and says so on its bottom line. It never guesses.

Gemini CLI and Cline send OTel too and could get mapping files later. Cursor CLI cannot reach localhost, and opencode, Amp and Aider send no usable OTel.

## Plan usage

The garden's **Plans** section, the Claude Code footer and **Quota** in `fern status` show how much of each plan you have used in five hours and a week. A dim `n/a` means the provider did not report a value. **Resets** shows the next reset across both windows, as time left under a day or a local weekday. Narrow tables drop resets, then bars, then shorten names. The viewer hides the section if it would crowd out the scene.

The viewer and footer read `GET /usage` at startup and once a minute. The daemon answers from memory. The viewer also requests `/stream?after=0&usage=1` for immediate changes. These snapshots stay out of the log, exports and offline replays. If the response is incompatible, `update Fern` means the CLI, daemon and plugin need matching versions.

```json
{
  "version": 1,
  "rows": [
    { "plan": "Claude Max 20x", "window": "5h", "used": 42, "resets_at": "2026-12-19T01:16:24Z" },
    { "plan": "ChatGPT", "window": "week", "used": 17, "resets_at": null }
  ]
}
```

The daemon checks logins at startup and every five minutes. The router uses the same windows.

- Claude Code reads the session's own limits even when the garden is offline. On the default account launched by Fern, the mod posts its windows at startup and on changes. The daemon gets the plan name from `claude auth status --json` and expires the readings after five minutes.
- ChatGPT usage comes from one Codex app server. Fern reads a snapshot at each login check and merges updates by window duration. Some plans report only a weekly limit.
- Antigravity reports the fraction left through `agy usage --json`. Fern converts it to percent used and keeps Gemini (`Antigravity`) separate from hosted Claude and GPT models (`Antigravity Claude/GPT`, shortened to `AG 3p`).

Usage failures go to standard error. When Fern starts the daemon in the background it saves standard error in `daemon.log` beside `fern.db`.

## The log

One SQLite file in WAL mode, opened by a dedicated worker thread so the daemon's event loop never waits on it. The daemon alone writes and reads it. Viewers read through `GET /stream?after=<seq>`.

| OS | Path |
| --- | --- |
| macOS | `~/Library/Application Support/fern/fern.db` |
| Linux | `$XDG_STATE_HOME/fern/fern.db`, else `~/.local/state/fern/fern.db` |
| Windows | `%LOCALAPPDATA%\fern\fern.db` |

`FERN_HOME` overrides it and must be on a local disk.

- Tables: `runs`, `agents` (including each member's `title`) and `events`. Events are numbered by the log's own sequence and deduplicated on a hash, so a retried OTLP request is stored once. The `outbox`, `memory_sync` and `meta` tables belong to cloud sync, as [Your Fern account](account.md#cloud-sync) describes.
- Events older than 24 hours are dropped hourly, and a run or agent goes once it has no events left. The file is then shrunk with an incremental vacuum and a WAL truncate.
- `fern garden --replay <file>` plays a saved JSON lines recording back without contacting the daemon.

## Privacy

- Every listener binds `127.0.0.1`.
- Any local client can read `/usage`, `/status` and `/sync`. They return only usage percentages, run ids, harnesses, models and statuses, and for `/sync` consent flags, counts and the last error, with no account identity or prompt content. The daemon keeps usage figures out of the log.
- The decoder keeps only the attributes a mapping reads. Emails, user and org ids, prompts, responses, tool arguments and tool output are dropped before anything is stored. A log body is kept only when it is a bare event name. The `PreToolUse` hook on `Agent` and `Task` reads only `tool_input.description` and `subagent_type`, never `prompt`.
- `fern` turns off `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT`, `OTEL_LOG_RAW_API_BODIES` and Codex's `log_user_prompt`.
- Fern's own session sits in `session.json` in the config dir, readable by the user alone. It holds Fern's Supabase tokens and nothing from a harness or Google.
- Sign-in checks use only `claude auth status --json`, `codex login status` and `agy login --status`. Fern never reads `.credentials.json`, `.claude.json`, Codex's `auth.json`, the Keychain or any token. Note that `claude auth status` itself creates a `.claude.json` in a fresh config dir.
- Fern never reads a harness's own session logs.
- Raw telemetry, token counts, tool calls and task titles stay local. With Routing optimization on, the daemon uploads a task ID, time, category, harness, model, effort and estimated cost when known, a verdict and a fixed failure reason for failed tasks. The task ID is derived locally from the run and optional worker ID.
- Personalization separately syncs auto-memory file names and up to 2,000 characters of each file, including any sensitive text in those files. [Your Fern account](account.md) explains both switches, what the server stores and how to turn sync off.

Those native logs are the harnesses' own. To keep less of them:

- `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` stops Claude Code's prompt history, and with it resume.
- Claude Code's `cleanupPeriodDays` setting keeps recent sessions for resume and drops older ones.
- Codex's `[history] persistence = "none"` or `max_bytes` trims its history.
- `--ephemeral` (Codex) and `--no-session-persistence` (Claude) suit one-shot work that is never resumed.

## Setting a harness up by hand

`fern` does all of this. Without it, the garden can still watch a session, though worker tools need a run and so need `fern`.

Claude Code:

```sh
export CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
```

Codex, in `config.toml`:

```toml
[otel]
exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "binary" } }
log_user_prompt = false
```

If managed settings set OTLP variables for Claude Code, it ignores yours.

## The Claude Code mod

- It draws the same garden in a pane beside the chat. Toggle it with `/agents-pane`. Beside a garden that `fern` launched, it waits until you ask for it.
- Its hooks post `Agent`/`Task` titles (`PreToolUse`), subagents starting and stopping, `/clear` and its milestones tool to the garden. The daemon receives them even with no viewer open.
- It looks for a new release at most once a day with one request for the published `plugin.json`, and says so in a dim line under the prompt. `FERN_UPDATE_CHECK=0` turns that off, and so does `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.
