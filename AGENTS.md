# Agents

Notes for coding agents working on Fern: a Claude Code mod in `fern/` and the `fern` CLI with its standalone garden in `cli/`.

The hosted store is a Supabase project in `server/`. Its local tests and deploy steps are in [server/README.md](server/README.md). Never run a command there that touches a real project unless asked.

## Where things live

- `fern/`: the Claude Code mod. `fern/hooks` is the code (`register.tsx` is the entry, the rest draws), `fern/tests` its engine tests, `fern/themes` the generated theme and `fern/.claude-plugin/plugin.json` the plugin manifest and version.
- `cli/`: the `fern` command (`cli/fern.ts`) and the garden daemon. `cli/tests` holds its tests (`bun test cli`, 15 files, about 120 tests) and `cli/models.json` the router's catalog.
- `scripts/`: `setup` and `check` for contributors and CI, `release.ts` for the release tarballs. `site/install` is the install script served at fern-agent.com/install. `packaging/homebrew/` holds the formula template and its renderer.
- `server/`: the Supabase project (`supabase/migrations`, `supabase/functions/api`, `supabase/tests` for pgTAP, `supabase/functions/tests` for the API).
- `docs/`: user docs. `DESIGN.md`: the look. `assets/`: README art and its build scripts. `.claude-plugin/marketplace.json`: the marketplace.
- `fern/.claude-plugin/plugin.json` is the one place the version lives. `package.json` and `marketplace.json` carry none (`cli/tests/repo.test.ts` checks). `fern --version`, the release tag and the Homebrew formula all read it.

## Run

- Tests: `claude plugin test fern` from the repo root. All must pass.
- Validate: `claude plugin validate fern`.
- Try it: `claude --plugin-dir fern`. A `--plugin-dir` copy takes the place of an installed Fern for that session, and only a `--plugin-dir` folder hot-reloads. An installed copy loads from the plugin cache and changes only on update.
- After changing `fern/hooks/tokens.ts` or `fern/hooks/theme.ts`, regenerate the theme with `bun fern/scripts/theme.ts`.
- README art: `uv run --with fonttools python assets/src/build_demo.py assets`, then `python3 assets/src/still.py <svg> assets/png/<name>.png <seconds>` for the PNG stills. The garden, the Agents pane and its crew are drawn by the mod itself through bun (`assets/src/garden_frames.ts` and `assets/src/pane_frames.ts`), and `assets/src/engine_shim.ts` stands in for the `claude-code` module there. `build_preview.py` and `build_banner.py` draw the preview and the banner the same way. Glyph outlines come from the local Geist Mono, so a build on another machine can change every SVG: commit only the art you meant to change.
- The context bar and the big fern read `context.tokens` over `context.breakdown.rawMaxTokens` (`$.session.usage({ breakdown: 'summary' })`, a local estimate), the window the session compacts at. `context.window` and `context.percent` are of the model's own limit, which can be larger (checked on claude 2.1.352: 1,000,000 against a 400,000 compaction window for fable, opus and sonnet). A test that gives `session.usage` a context answers a `breakdown` with `rawMaxTokens` too.
- Engine tests and the garden: the big fern's height follows the context window (`session.usage`, then each `session.measure`), so a test that needs a tall fern, or a pod, answers `session.usage` with a percent. A test that raises `session.compact` passes at least one message and its core answers with at least one, or the engine refuses it. A `/clear` reaches the mod as `session.end` with reason `clear`.
- Before rebuilding the demo SVGs, rebuild them once from an unchanged checkout into a scratch folder: if even those differ from the committed ones, the local Geist Mono build differs, so leave the demos as they are.
- Type-check: `bunx -p typescript tsc -p fern`. Its types are laid by the engine in `fern/.claude-plugin/types` (ignored by git) once a session loads the mod. A fresh worktree has none, so copy that folder from a checkout a session has loaded.

## The CLI and the garden

- Set up with `./scripts/setup`, which puts the Bun pinned in `.bun-version` in `.tools/bun` (git ignores it) and installs the dependencies. `./scripts/check` runs the type-check and `bun test cli`, the same as CI. Run the CLI from the checkout with `.tools/bun/bin/bun cli/fern.ts <command>`. The tests bind ephemeral ports and stub Supabase, so they leave a running daemon alone.
- The release is a compiled binary per platform (`scripts/release.ts`). The store worker is a second entrypoint to `bun build --compile` beside `cli/fern.ts`, and both must stay in `cli/`: `new URL('./store-worker.ts', import.meta.url)` resolves inside the binary only when the two entrypoints share a folder. Each tarball holds only `bin/fern`.
- `fern help` lists the user commands: `fern`, `pref`, `status`, `stop`, `login` and `logout`. Internal commands are `fern garden [--attach <run>] [--replay <file>]`, `fern daemon [stop]`, `fern workers --run <run>` (the mod's result stream) and `fern mcp --run <run> [--agent <id>]` (Codex's stdio shim).
- Server tests need Docker. From `server/`, run `bunx supabase start`, `bunx supabase test db` (52 pgTAP checks), `bunx supabase functions serve`, then `deno test` with the env from `bunx supabase status -o env` (7 API tests). Set the two Google variables to any value for local tests. Stop the stack with `bunx supabase stop`. Leave the root `deno.lock` uncommitted. See `server/README.md` for the exact commands.
- The drawing core is `fern/hooks/{tokens,garden,crew,pane,badge,words}.ts`. It must never import `claude-code`, since the CLI draws with it outside Claude Code (`cli/tests/repo.test.ts` checks).
- The flow is ingest (`cli/otlp.ts`, `cli/ingest.ts` and the mapping files in `cli/mappings`), the log (`cli/store.ts` backed by a dedicated Bun Worker in `cli/store-worker.ts`), the reducer (`cli/reducer.ts`), then the view (`cli/view.ts`, `cli/tui.ts`). Every message takes that one path.
- `fern` and the live `fern garden` viewer call `ensureDaemon` in `cli/daemon.ts` before connecting. Only `fern daemon` owns the log and binds ports 4318 (the lock) and 4319 (including `/health`, `/status`, `/sync` and `/sync/pull`). Replay stays offline.
- Only the daemon's `cli/sync.ts` calls hosted memory, evaluation and profile routes. `fern login` and each `fern` launch trigger `POST /sync/pull` on the daemon. Local SQLite telemetry stays on the machine and is pruned hourly after 24 hours with incremental vacuum and WAL truncation.
- Routing optimization keeps the consent key `traces`. Only a main driver can call `task_verdict` for its own run or a worker in that run. The daemon looks up the route and usage in SQLite and estimates cost from the catalog. `cli/outbox.ts` derives a stable UUID v5 per run and optional worker. Corrections replace the pending row for that account and task. The daemon flushes up to 100 rows to `POST /v1/evaluations` every 60 seconds, at 100 rows or on shutdown. Acknowledged rows clear and unacknowledged rows expire after 30 days. The driver's `routing_profile` tool reads `GET /v1/routing-profile` through the daemon. The automatic router does not read it.
- Personalization (`memory`) watches Claude Code's active project auto-memory directory (`~/.claude/projects/<project>/memory/`, discovered from `transcript_path` or `cwd` in Claude Code hooks and `fern` / `fern login` `cwd`), maps each relative `.md` path to a stable UUID v5, sends only the file name as `name` alongside the kind and instruction, debounces bursts, skips unchanged hashes, reuses the old id on delete+create renames in the same debounce window, and pulls missing or older files via `GET /v1/memories` without overwriting newer local files. `CLAUDE_CONFIG_DIR` overrides `~/.claude` in tests.
- `fern` runs the sign-in gate in `cli/account.ts` before anything else ([docs/account.md](docs/account.md)). Google sign-in through Supabase with PKCE S256. The daemon's half is `cli/callback.ts`: `GET /auth/wait?state=` holds the CLI's request and `GET /auth/callback` hands the code only to a matching state. The verifier and tokens never reach the daemon.
- Supabase Auth allows any loopback IP in `redirect_to` (checked on the hosted project, Dec 2026), so the state rides in the callback's query and comes back beside the code. The exact callback URL is also in `server/supabase/config.toml` so `supabase config push` matches what is live.
- The session is `session.json` in the config dir, mode 0600. Tests stub Supabase with a local `Bun.serve` and never call the real project. A live check that needs no click: the authorize URL answers 302 to `accounts.google.com`, and the API answers 401 without a token. The API refuses a request that carries only the project key, so send it the user's bearer token alone.
- `fern` only opens a right split when `/health` reports zero viewers. Count live stream subscribers. In `cli/launch.ts`, tmux takes precedence over Ghostty on macOS. Other terminals get a hint. `--no-garden` skips both the split and the hint.
- An interactive Claude Code driver with the Fern mod gets one notification per worker turn, including after `worker_send`. Let it go idle. It needs no `worker_status` polling loop.
- `cli/workers.ts` finishes each turn once, on every routed harness including Antigravity. A launch that cannot start throws from `worker_start` and sends nothing. The daemon sends the result only to that driver's `GET /workers` stream, keyed by `FERN_RUN` and `X-Fern-Run`. Keep results out of the viewer count, log, replay and exports.
- The engine caps `$.http.stream` at ten minutes. `fern/hooks/workers.ts` uses `$.process.spawn` to run the launching CLI (`FERN_CLI`) for the life of the mod. `$.prompt.submit({ text, wait: false })` wakes the driver or joins its current turn as a plugin message.
- Test the Ghostty script as text. Running it splits the focused terminal in the front window.
- A daemon outlives its viewers and sessions. Check both ports before a live test since `FERN_HOME` does not isolate them. Stop the test daemon with `bun cli/fern.ts daemon stop` when done.
- Test with a throwaway `FERN_HOME`, or the real config dir gets a `roles.json`. tmux keeps its server's environment, so pass `FERN_HOME` inside the command a tmux pane runs.
- What the harnesses actually send, checked on claude 2.1.352 and codex 0.178.0:
  - Claude Code puts the bare event name in the `event.name` attribute (`api_request`) and `context_window_size` on every `api_request`. Main thread requests carry `query_source` `repl_main_thread` (interactive) or `sdk` (`-p`), subagent ones carry `agent_id`. Side requests (titles and the like) carry neither and are skipped.
  - Codex puts its event name in `event.name` too (`codex.sse_event`), sends many token counts as strings, and sends no context window: the garden reads `codex debug models` once at start.
  - Codex honors `OTEL_RESOURCE_ATTRIBUTES`, so `fern.run` reaches the garden from both.
  - Codex asks approval for MCP tools even under `approval_policy = never` and then refuses, so Fern sets `mcp_servers.garden.default_tools_approval_mode = "approve"` (values: `auto`, `prompt`, `writes`, `approve`).
  - `codex exec resume` takes neither `-s` nor `-C`: the sandbox goes in as `-c sandbox_mode=...` and the workspace is the process's own cwd.
- Never read credential files, the Keychain or `.claude.json`. Check sign-in only through `claude auth status --json` (`loggedIn`), `codex login status` and `agy login --status` (exit codes).
- `worker_start` takes `task` and `prompt`, plus optional `size` (small, medium or large). Set `model` only for an explicit user override. Roles supply prompts. Ignore legacy candidate lists.
- Keep the decision in `cli/router.ts`. Use only availability from `Usage.available`, token cost and task fit from `cli/models.json`. Keep its version date and source URLs current. Enforce the same floor on overrides, keep Argon off and never retry a different route.
- Codex workers run with `-s workspace-write`. A git worktree keeps its git dir under the main checkout's `.git/worktrees`, outside that sandbox, so a Codex worker cannot commit there. Have it leave the changes in the tree and commit from the driver, and use `full_access` only when the user asked for it.
- `cli/workers.ts` passes effort explicitly and resumes the chosen session on follow-ups. Antigravity uses `agy --output-format stream-json` and `--conversation`. The worker tests use fixture executables.
- Plan usage at the right of the footer (`fern/hooks/quota.ts`), checked on claude 2.1.352, codex 0.178.0 and agy 1.6.0:
  - Claude: the session's own `rateLimits` (`$.session.usage()` at start, then `session.measure`), `five_hour` and `seven_day`. Empty off a subscription, so no row then. For the default account Fern sets `FERN_SHARE_USAGE=1` and the mod posts only those windows to `/usage`. They expire after five minutes.
  - The daemon (`cli/usage.ts`) checks Codex and Antigravity logins at startup and every five minutes. Use only the exit codes. Status output can name the account.
  - When `codex login status` exits 0, the daemon keeps one `codex app-server` open over stdio. It reads `account/rateLimits/read` after initialization and on each login check, since other sessions run their own turns. Merge sparse `account/rateLimits/updated` windows by `windowDurationMins` (300 and 10080).
  - When `agy login --status` exits 0, the daemon runs `agy usage --json`. Its `command.data.groups[].buckets[]` carry an `id` (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`) and `remaining_fraction`, the share left. Routing and the plan table keep `gemini` and `3p` separate.
  - The interactive mod reads `GET /usage` at session start and every minute without blocking. When the garden is down, only Claude can have a row.

## Design

[DESIGN.md](DESIGN.md) is the source of truth for colors, glyphs, words, motion and layout. Read it before changing anything drawn. Colors come only from `fern/hooks/tokens.ts`.

## Hot reload

A running Claude Code session hot-reloads its mod folder on every save. Never edit a folder a live session has loaded. Work in a separate worktree or clone:

```sh
git worktree add ../fern-work -b my-change
```

## Releases

The repo is its own plugin marketplace: `.claude-plugin/marketplace.json` at the root lists one plugin, `fern`, from `./fern`. People install it with `/plugin install fern --marketplace JayceBordelon/fern` and get the default branch.

- The whole release: bump `version` in `fern/.claude-plugin/plugin.json`, add its section to `CHANGELOG.md` and merge the release pull request. Patch for fixes, minor for new things, major for changes that break how people use it. Everything else follows from that one number.
- On every push to `main`, `.github/workflows/release.yml` looks for a release named `v<version>`. When there is none it runs `./scripts/setup` and `./scripts/check`, builds the four tarballs and `SHA256SUMS` with `scripts/release.ts`, and publishes them as the latest release `v<version>` on the merged commit, its notes taken from that version's `CHANGELOG.md` section. A missing section fails the job before anything is built. The install script takes the latest release. A second job renders `packaging/homebrew/fern.rb.tmpl` with the version and checksums and pushes it to the `JayceBordelon/homebrew-fern` tap, and skips itself when the `HOMEBREW_TAP_TOKEN` secret is not set.
- Claude Code compares the same `version` to decide whether a marketplace install is out of date, and `fern --version`, `fern --help` and the daemon's `/health` read it too.
- Check the formula in a scratch tap, never the real one. `brew audit` on macOS refuses to run with an outdated Xcode, and the `homebrew/brew` container works. Homebrew reads the version from a GitHub release URL, but from a `file://` URL it reads `64` out of `arm64`, so a scratch copy that points at local tarballs needs its own `version` line.
- Keep `version` out of `marketplace.json`. When both set one, the plugin's wins and validation flags the mismatch.
- Fern's update notice reads the same `plugin.json` from the default branch. The tag is the workflow's job, never a person's.
- Before pushing a release, run `claude plugin validate . --strict` from the repo root, which checks the marketplace and the plugin together.
- A release ships as one pull request to `main`, squash merged. Work from parallel branches or agents is integrated on one release branch first, never sent as a stack.
- A release that changes `server/` deploys it after the merge, from `server/`: `bunx supabase db push --remote` (without `--remote` it pushes to the local stack) and `bunx supabase functions deploy api`. Never run `supabase config push` without the Google client id and secret, or it clears them, and a release needs it only when `config.toml` changed. Deploying is the maintainer's step, not an agent's.

## Commits and pull requests

- One topic per commit. Subject in the form `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Keep diffs small. Match the style of the file you touch.
- Never more than one link in a paragraph of markdown.
- See [CONTRIBUTING.md](CONTRIBUTING.md). There is no promise of review or merge.
