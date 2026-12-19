# Agents

Notes for coding agents working on Fern: the `fern` CLI and its garden pane, all in `cli/`.

The hosted store is a Supabase project in `server/`. Its local tests and deploy steps are in [server/README.md](server/README.md). Never run a command there that touches a real project unless asked.

## Where things live

- `cli/`: the `fern` command (`cli/fern.ts`) and the garden daemon. `cli/draw` is the drawing core, `cli/tests` holds the tests (`bun test cli`, 18 files, about 180 tests) and `cli/models.json` the router's catalog.
- `scripts/`: `setup` and `check` for contributors and CI, `release.ts` for the release tarballs. `site/` is fern-agent.com: Vercel serves it as committed from main, and `./scripts/check` rebuilds the page and fails until the rebuilt `site/index.html` is committed. `site/install` is the install script served at /install. `packaging/homebrew/` holds the formula template and its renderer.
- `server/`: the Supabase project (`supabase/migrations`, `supabase/functions/api`, `supabase/tests` for pgTAP, `supabase/functions/tests` for the API).
- `docs/`: user docs. `DESIGN.md`: the look. `assets/`: README art and its build scripts.
- `package.json` is the one place the version lives (`cli/tests/repo.test.ts` checks). `fern --version`, `fern --help`, the daemon's `/health`, the release tag and the Homebrew formula all read it.

## Run

- README art: `uv run --with fonttools python assets/src/build_demo.py assets` and `uv run --with fonttools python assets/src/build_banner.py assets`, then `python3 assets/src/still.py <svg> assets/png/<name>.png <seconds>` for the PNG stills. Both draw the garden pane through bun from Fern's own `paneLines` (`assets/src/pane_frames.ts`). Glyph outlines come from the local Geist Mono, so a build on another machine can change every SVG: commit only the art you meant to change.

## The CLI and the garden

- Set up with `./scripts/setup`, which puts the Bun pinned in `.bun-version` in `.tools/bun` (git ignores it) and installs the dependencies. `./scripts/check` runs the type-check and `bun test cli`, the same as CI. Run the CLI from the checkout with `.tools/bun/bin/bun cli/fern.ts <command>`. The tests bind ephemeral ports and stub Supabase, so they leave a running daemon alone.
- The release is a compiled binary per platform (`scripts/release.ts`). The store worker is a second entrypoint to `bun build --compile` beside `cli/fern.ts`, and both must stay in `cli/`: `new URL('./store-worker.ts', import.meta.url)` resolves inside the binary only when the two entrypoints share a folder. Each tarball holds only `bin/fern`.
- `fern help` lists the user commands: `fern`, `pref`, `status`, `stop`, `login` and `logout`. Internal commands are `fern garden [--attach <run>] [--replay <file>]`, `fern daemon [stop]`, `fern hook --run <run>` (Claude Code's hooks) and `fern mcp --run <run> [--agent <id>]` (stdio shim for Codex and Antigravity).
- Server integration tests need Docker. From `server/`, run `bunx supabase start`, `bunx supabase test db`, `bunx supabase functions serve`, then `deno test` with the env from `bunx supabase status -o env`. Set the two Google variables to any value for local tests. Stop the stack with `bunx supabase stop`. Leave the root `deno.lock` uncommitted. See `server/README.md` for the exact commands.
- The drawing core is `cli/draw/{tokens,garden,crew,pane,badge,plans,types}.ts`. It is plain drawing from data and a clock, so a test can draw any moment of it.
- The flow is ingest (`cli/otlp.ts`, `cli/ingest.ts` and the mapping files in `cli/mappings`), the log (`cli/store.ts` backed by a dedicated Bun Worker in `cli/store-worker.ts`), the reducer (`cli/reducer.ts`), then the view (`cli/view.ts`, `cli/tui.ts`). Every message takes that one path.
- `fern` and the live `fern garden` viewer call `ensureDaemon` in `cli/daemon.ts` before connecting. Only `fern daemon` owns the log and binds ports 4318 (the lock) and 4319 (including `/health`, `/status`, `/sync` and `/sync/pull`). Replay stays offline.
- Only the daemon's `cli/sync.ts` calls hosted memory, evaluation and profile routes. `fern login` and each `fern` launch trigger `POST /sync/pull` on the daemon. Raw SQLite telemetry stays on the machine and is pruned hourly after 24 hours with incremental vacuum and WAL truncation.
- Routing optimization keeps the consent key `traces`. Only a main driver can call `task_verdict` for its own run or a worker in that run. The daemon looks up the route and usage in SQLite and estimates cost from the catalog. `cli/outbox.ts` derives a stable UUID v5 per run and optional worker. Corrections replace the pending row for that account and task. The daemon flushes up to 100 rows to `POST /v1/evaluations` every 60 seconds, at 100 rows or on shutdown. Acknowledged rows clear and unacknowledged rows expire after 30 days. The driver's `routing_profile` tool reads `GET /v1/routing-profile` through the daemon. The automatic router does not read it.
- Notice 3 covers failure steps and cross-user analysis. Only failed tasks include `failure_trace`. Keep the latest 4 KiB of complete step tuples for that run and agent. Never send content, tool arguments, paths or raw errors. The server purges traces older than 180 days on writes. Only the maintainer's `fern_analyst` role reads `fern_analytics` views across opted-in accounts.
- Personalization (`memory`) watches Claude Code's active project auto-memory directory (`~/.claude/projects/<project>/memory/`, discovered from `transcript_path` or `cwd` in Claude Code's `SessionStart` hook and `fern` / `fern login` `cwd`), maps each relative `.md` path to a stable UUID v5, sends only the file name as `name` alongside the kind and instruction, debounces bursts, skips unchanged hashes, reuses the old id on delete+create renames in the same debounce window, and pulls missing or older files via `GET /v1/memories` without overwriting newer local files. `CLAUDE_CONFIG_DIR` overrides `~/.claude` in tests.
- `fern` runs the sign-in gate in `cli/account.ts` before anything else ([docs/account.md](docs/account.md)). Google sign-in through Supabase with PKCE S256. The daemon's half is `cli/callback.ts`: `GET /auth/wait?state=` holds the CLI's request and `GET /auth/callback` hands the code only to a matching state. The verifier and tokens never reach the daemon.
- Supabase Auth allows any loopback IP in `redirect_to` (checked on the hosted project, Dec 2026), so the state rides in the callback's query and comes back beside the code. The exact callback URL is also in `server/supabase/config.toml` so `supabase config push` matches what is live.
- The session is `session.json` in the config dir, mode 0600. Tests stub Supabase with a local `Bun.serve` and never call the real project. A live check that needs no click: the authorize URL answers 302 to `accounts.google.com`, and the API answers 401 without a token. The API refuses a request that carries only the project key, so send it the user's bearer token alone.
- `fern` only opens a right split when `/health` reports zero viewers. Count live stream subscribers. In `cli/launch.ts`, tmux takes precedence over Ghostty on macOS. Other terminals get a hint. `--no-garden` skips both the split and the hint.
- `fern` launches a Claude Code driver with `--settings` holding its hooks: `SessionStart`, `PreToolUse` on `Agent`, `Task` and `mcp__garden__milestones`, `SubagentStart` and `SubagentStop`. Each runs `fern hook --run <run>` in exec form (`command` and `args`, no shell). It posts the hook to the daemon's `/hook`, except on the milestones tool, where it answers with `updatedInput` carrying the subagent's `agent_id` (checked on claude 2.1.352: `--settings` takes hooks, `agent_id` reaches `PreToolUse` inside a subagent and `updatedInput` with `permissionDecision: "allow"` rewrites the call).
- A driver of any harness checks on its workers with `worker_status`. Nothing wakes it when a worker finishes.
- `cli/workers.ts` finishes each turn once, on every routed harness including Antigravity. A launch that cannot start throws from `worker_start` and sends nothing. Keep results out of the viewer count, log, replay and exports.
- Test the Ghostty script as text. Running it splits the focused terminal in the front window.
- A daemon outlives its viewers and sessions. Check both ports before a live test since `FERN_HOME` does not isolate them. Stop the test daemon with `bun cli/fern.ts daemon stop` when done.
- Test with a throwaway `FERN_HOME`, or the real config dir gets a `roles.json`. tmux keeps its server's environment, so pass `FERN_HOME` inside the command a tmux pane runs.
- What the harnesses actually send, checked on claude 2.1.352 and codex 0.178.0:
  - Claude Code puts the bare event name in the `event.name` attribute (`api_request`) and `context_window_size` on every `api_request`. Main thread requests carry `query_source` `repl_main_thread` (interactive) or `sdk` (`-p`), subagent ones carry `agent_id`. Side requests (titles and the like) carry neither and are skipped.
  - Codex puts its event name in `event.name` too (`codex.sse_event`), sends many token counts as strings, and sends no context window: the garden reads `codex debug models` once at start.
  - Antigravity 1.6.0 reads the garden config from a temporary `--add-dir` root. Its usage events carry a conversation id, response id and token counts without a window size. Keep the driver on `--no-server` so its telemetry belongs to this launch.
  - Codex honors `OTEL_RESOURCE_ATTRIBUTES`, so `fern.run` reaches the garden from both.
  - Codex asks approval for MCP tools even under `approval_policy = never` and then refuses, so Fern sets `mcp_servers.garden.default_tools_approval_mode = "approve"` (values: `auto`, `prompt`, `writes`, `approve`).
  - `codex exec resume` takes neither `-s` nor `-C`: the sandbox goes in as `-c sandbox_mode=...` and the workspace is the process's own cwd.
- Never read credential files, the Keychain or `.claude.json`. Check sign-in only through `claude auth status --json` (`loggedIn`), `codex login status` and `agy login --status` (exit codes).
- `worker_start` takes `task` and `prompt`, plus optional `size` (small, medium or large). Set `model` only for an explicit user override. Roles supply prompts. Ignore legacy candidate lists.
- Keep the decision in `cli/router.ts`. Use only availability from `Usage.available`, token cost and task fit from `cli/models.json`. Keep its version date and source URLs current. Enforce the same floor on overrides, keep Argon off and never retry a different route.
- Codex workers run with `-s workspace-write`. A git worktree keeps its git dir under the main checkout's `.git/worktrees`, outside that sandbox, so a Codex worker cannot commit there. Have it leave the changes in the tree and commit from the driver, and use `full_access` only when the user asked for it.
- `cli/workers.ts` passes effort explicitly and resumes the chosen session on follow-ups. Antigravity uses `agy --output-format stream-json` and `--conversation`. The worker tests use fixture executables.
- Plan usage in the garden and `fern status`, checked on claude 2.1.352, codex 0.178.0 and agy 1.6.0:
  - Claude Code's windows arrive through the status line Fern sets (`fern statusline` posts `rate_limits` to `POST /usage` with `x-fern-claude: 1`). Without a report in five minutes there is no Claude row and the router counts Claude as quota unknown.
  - The daemon (`cli/usage.ts`) checks Codex and Antigravity logins at startup and every five minutes. Use only the exit codes. Status output can name the account.
  - When `codex login status` exits 0, the daemon keeps one `codex app-server` open over stdio. It reads `account/rateLimits/read` after initialization and on each login check, since other sessions run their own turns. Merge sparse `account/rateLimits/updated` windows by `windowDurationMins` (300 and 10080).
  - When `agy login --status` exits 0, the daemon runs `agy usage --json`. Its `command.data.groups[].buckets[]` carry an `id` (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`) and `remaining_fraction`, the share left. Routing keeps `gemini` and `3p` separate. [DESIGN.md](DESIGN.md) owns how the plan table shows them.

## Design

[DESIGN.md](DESIGN.md) is the source of truth for colors, glyphs, words, motion and layout. Read it before changing anything drawn. Colors come only from `cli/draw/tokens.ts`.

## Releases

- The whole release: bump `version` in `package.json`, add its section to `CHANGELOG.md` and merge the release pull request. Patch for fixes, minor for new things, major for changes that break how people use it. Everything else follows from that one number.
- On every push to `main`, `.github/workflows/release.yml` looks for a release named `v<version>`. When there is none it runs `./scripts/setup` and `./scripts/check`, builds the four tarballs and `SHA256SUMS` with `scripts/release.ts`, and publishes them as the latest release `v<version>` on the merged commit, its notes taken from that version's `CHANGELOG.md` section. A missing section fails the job before anything is built. The install script takes the latest release. A second job renders `packaging/homebrew/fern.rb.tmpl` with the version and checksums and pushes it to the `JayceBordelon/homebrew-fern` tap with that repository's deploy key, kept in the `HOMEBREW_TAP_KEY` secret.
- The tag is the workflow's job, never a person's.
- Check the formula in a scratch tap, never the real one. `brew audit` on macOS refuses to run with an outdated Xcode, and the `homebrew/brew` container works. Homebrew reads the version from a GitHub release URL, but from a `file://` URL it reads `64` out of `arm64`, so a scratch copy that points at local tarballs needs its own `version` line.
- A release ships as one pull request to `main`, squash merged. Work from parallel branches or agents is integrated on one release branch first, never sent as a stack.
- A release that changes `server/` deploys it after the merge, from `server/`: `bunx supabase db push --remote` (without `--remote` it pushes to the local stack) and `bunx supabase functions deploy api`. Never run `supabase config push` without the Google client id and secret, or it clears them, and a release needs it only when `config.toml` changed. Deploying is the maintainer's step, not an agent's.

## Commits and pull requests

- One topic per commit. Subject in the form `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Keep diffs small. Match the style of the file you touch.
- Never more than one link in a paragraph of markdown.
- See [CONTRIBUTING.md](CONTRIBUTING.md). There is no promise of review or merge.
