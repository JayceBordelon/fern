# How the garden works

`fern` and `fern garden` share one daemon. Before its first session on a machine, `fern` signs you in with Google through this daemon's `/auth/callback`. [Your Fern account](account.md) covers sign-in, the session and failure sharing.

`fern` and `fern garden` both check `GET /health` on `127.0.0.1:4319`. If Fern does not answer, they launch `fern daemon` once in the background and wait up to 3000 ms for it to answer. Set `FERN_DAEMON_TIMEOUT_MS` to change the limit.

The daemon reports the number of connected viewers in `/health`. When that count is zero, `fern` keeps the chat active on the left, opens `fern garden` on the right and polls `/health` until a viewer connects (up to 5000 ms) before starting the harness.

- Inside tmux, Fern splits the current pane with `split-window -h -d`. This applies even inside Ghostty.
- In Ghostty on macOS, Fern uses AppleScript to split the focused terminal and return focus to it.

Elsewhere, Fern prints `Open the garden beside this: fern garden`. Fern skips both the split and the hint if a viewer is connected, an older daemon omits the count, or you pass `--no-garden`. The daemon still collects telemetry.

`fern garden` follows the daemon's stream and exits cleanly when the daemon stops. `fern garden --attach <run>` shows one run. Closing a viewer or ending a session leaves the daemon running.

After an upgrade, starting Fern or a live garden replaces an older daemon if it reports no live workers. This closes its viewers. If workers are still running or their status is unavailable, Fern connects to the existing daemon.

Run `fern status` to inspect the daemon, live runs, workers, quota, cloud sync and logins (`GET /status` serves runs and workers). Run `fern stop` to stop every worker and its child process tree, close garden viewers, stop the daemon and verify port 4319 is free.

1. **Ingest.** OTLP/HTTP protobuf logs arrive on `127.0.0.1:4318/v1/logs`. Each harness is described by a mapping file in `cli/mappings` that says which events mean usage, compaction or a tool call and which attributes hold the session, model and tokens. Claude Code's hooks, the MCP tools and the workers add the rest on `127.0.0.1:4319`.
2. **Reduce.** Every run message lands in one log, then in the reducer, which keeps each run's driver, its fill and its crew.
3. **Render.** Fern's drawing core in `cli/draw` turns a run into the garden, redrawn on each change and each resize.

The daemon binds port 4318 first. Only one daemon can hold it, even across different `FERN_HOME` directories.

## Runs and workers

`fern` gives each session a run id and sends it as the OTLP resource attribute `fern.run`. Everything in a run shares one garden: the driver, its subagents and its workers. A session started without Fern is a run of its own.

Worker routing, failure capture and MCP tool definitions live in [multi-model.md](multi-model.md).

## What each harness sends

| Signal | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Fill | `api_request` tokens over its `context_window_size` | `sse_event` input tokens over the window in Codex's own model catalog (`codex debug models`) | token counts only, no window size |
| Pruning | `compaction`, and `/clear` through Fern's `SessionStart` hook | none sent, so a fill drop over 40% counts as one | none sent |
| Subagents | Fern's `PreToolUse` (`Agent`/`Task` description), `SubagentStart` and `SubagentStop` hooks | not shown yet | not shown yet |
| Model and effort | `model`, `effort` | `model`, `reasoning_effort` | `gen_ai.response.model`, no effort |
| Workers | started by the garden itself | started by the garden itself | started by the garden itself |

Claude Code OTLP does not emit a subagent start event or tool descriptions (`OTEL_LOG_TOOL_DETAILS=0`). So `fern` launches a Claude Code driver with hooks in `--settings`, each running the internal `fern hook` command, which posts to the daemon. The `PreToolUse` hook on `Agent` and `Task` reads only `tool_input.description` and `subagent_type` to pair each subagent's task title with `SubagentStart`. When no description is available, the garden falls back to `agent_type`.

All workers (Claude Code, Codex and Antigravity) receive the garden MCP server and a required milestone instruction asking them to plan 3 to 7 milestones up front, call `milestones` with `done: 0` and the first label before starting, and report each milestone the moment it is reached. The `milestones` tool accepts an optional `title` argument so an agent can refine its title as it learns. A Claude Code driver's subagents call it too and leave out `agent`: Fern's `PreToolUse` hook on it fills in the subagent's own id.

When a harness does not send something, the garden shows nothing for it and says so on its bottom line. It never guesses.

## Plan usage

The garden's **Plans** section and **Quota** in `fern status` show how much of each plan you have used in five hours and a week. [DESIGN.md](../DESIGN.md) owns the table layout and colors.

`fern garden` connects to `/stream?after=0&usage=1` and receives the current usage snapshot as the first line on the stream, followed by immediate updates whenever usage changes. `fern status` reads `GET /usage` directly from daemon memory. Usage snapshots stay out of the log, exports and offline replays. If the response is incompatible, `update Fern` means the CLI and daemon need matching versions.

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

- Claude Code reports its 5h and week windows to its status line. A session Fern launches sets that status line to `fern statusline`, which shows the model and posts the windows to the garden. Until a Fern session has drawn its status line, or five minutes after the last report, there is no Claude row and the router counts a signed-in Claude account as `quota unknown`.
- ChatGPT usage comes from one Codex app server. Fern reads a snapshot at each login check and merges updates by window duration. Some plans report only a weekly limit.
- Antigravity reports the fraction left through `agy usage --json`. Fern converts it to percent used and keeps Gemini separate from hosted Claude and GPT models for routing.

Usage failures go to standard error. When Fern starts the daemon in the background it saves standard error in `daemon.log` beside `fern.db`.

## The log

One SQLite file (`fern.db`) in WAL mode in Fern's [state directory](config.md), opened by a dedicated worker thread so the daemon's event loop never waits on it. The daemon alone writes and reads it. Viewers read through `GET /stream?after=<seq>`.

- Tables: `runs` (`run_id`, `harness`, `started_ms`), `agents`, `events` and `outbox`. Events are numbered by the log's own sequence and deduplicated on a hash, so a retried OTLP request is stored once. Replay selects only the nine fields the reducer reads.
- Events older than 24 hours are dropped hourly, and a run goes once its `started_ms` is past 24 hours, it has no events left and it has no live worker. Orphan agents go with it, and `outbox` rows expire after 30 days. The file is then shrunk with an incremental vacuum and a WAL truncate.
- `fern garden --replay <file>` plays a saved JSON lines recording back without contacting the daemon.

## Privacy

- Every listener binds `127.0.0.1`.
- Any local client can read `/usage`, `/status` and `/sync`. They return only usage percentages, run ids, harnesses, models and statuses, and for `/sync` the sharing state, counts and last error, with no account identity or prompt content.
- The OTLP decoder keeps only allowlisted metadata, including harness version and recognized error codes. Emails, user and org ids, prompts, responses, tool arguments and tool output are dropped before anything is stored. A log body is kept only when it is a bare event name.
- `fern` turns off `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT`, `OTEL_LOG_RAW_API_BODIES` and Codex's `log_user_prompt`.
- Sign-in checks use only `claude auth status --json`, `codex login status` and `agy login --status`. Fern never reads `.credentials.json`, `.claude.json`, Codex's `auth.json`, the Keychain or any token.
- Fern never reads a harness's own session logs.
- Hosted failure sharing is opt-in and off by default, as [account.md](account.md) describes.

Native logs belong to each harness. To keep less of them:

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
