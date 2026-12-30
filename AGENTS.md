# Agents

Rules and non-obvious details for coding agents working on Heldout, which was called Fern. The code still uses the old name.

## One home per fact

State a fact only in its home and link to it elsewhere.

- `docs/index.md`: install, first run
- `docs/app.md`: chat, sidebar, viewer, Settings
- `docs/learning.md`: what Heldout learns
- `docs/how-it-works.md`: architecture
- `docs/messages.md`: messages, events, client protocol
- `docs/multi-model.md`: tasks, roles, model choice, workspaces
- `docs/config.md`: files, limits, command line
- `docs/account.md`: sign-in, stored data
- `docs/privacy.md`, `docs/terms.md`: who gets which data, what users may expect. Keep them true with every change
- `DESIGN.md`: colors, signs, glyphs, motion, artwork
- `heldout-app/README.md`, `heldout-app/STANDARDS.md`: the preview of the window with scripted chats, and the rules of the code of the window
- `brand/README.md`: the logo
- `prompts/README.md`: agent prompts, tool catalog, model guide
- `defaults/README.md`: shipped defaults
- `server/README.md`: Supabase Auth, its migrations, what maintainers set up
- `CONTRIBUTING.md` and `desktop/README.md`: setup, checks

## Safety

- Never read credential files, `.claude.json` or the Keychain. Check logins only with `claude auth status --json` (`loggedIn`), `codex login status` and `agy login --status`.
- Never run a command in `server/` that touches a real Supabase project unless asked. Never run `supabase db push`, `functions delete` or `config push`: only maintainers deploy.
- Never push a tag by hand.
- Never open the notes of the user in `~/.heldout/memory`. A throwaway `FERN_HOME` moves them too, unless `FERN_MEMORY` is set.
- Live tests need a throwaway `FERN_HOME` and free `FERN_HTTP_PORT` and `FERN_OTLP_PORT`: `FERN_HOME` doesn't isolate ports (defaults 4319 and 4318). Run `fern daemon stop` only on a daemon you started there.
- Tests stub Supabase on an ephemeral loopback port and use fixture executables for workers.

## Code

- Keep the SQLite writer on its own thread, and every Fern database or Supabase write async.
- Whoever queues a task chooses its model. `cli/src/router.rs` only checks facts: the model is in the catalog and turned on, its client is signed in, quota is left, the effort is supported. It never ranks or replaces a model.
- Notes are the files in the notes folder and nothing else (`cli/src/memory/files.rs`). Never cache them, follow a link there or use the text of a request as a path. Only the Orchestrator and the user write them.
- Keep the catalog in `cli/models.json`, with its version date and source URLs (`fern models check` finds missing IDs). `gemini-4-argon` stays unavailable.
- A launch that produces nothing is retried once, on the same route. Never add an automatic fallback or a higher effort: a retry keeps both unless the caller names others.
- Read `DESIGN.md` before changing anything drawn. In `desktop/app/`, `heldout-app/`, on the website and in the docs, colors come only from `desktop/app/src/tokens.css`. In `desktop/ui` and the command line they come only from `cli/assets/palette.json`.
- Never edit `docs/diagrams/` by hand. They are generated (see `CONTRIBUTING.md`).

## Harnesses

- Use the newest installed harness (`cli/src/harness/versions.rs`). Claude 5.6 models need Claude Code 2.1.354 or later.
- Workers get full access unless `full_access: false` sandboxes them.
- Verified 2026-12-21: Claude Code 2.1.354 with Codex 0.179.0 (separate worktrees, explicit efforts, a peer question across a Codex resume). Antigravity 1.6.1 for lead messages only.

Claude Code:

- Usage comes from `api_request` events with `context_window_size`. `cli/mappings/claude-code.json` keeps main thread (`query_source` `repl_main_thread` or `sdk`) and subagent (`agent_id`) requests and skips side requests.
- `--settings` hooks run `fern hook --run <run>` in exec form and tag subagent `mcp__fern__milestones` calls through `updatedInput`.
- Keep `--replay-user-messages` on workers. Only text echoes confirm delivery, and the result after the last echo closes input. Task notification rows and their empty results are neither.

Codex:

- Context windows come from `codex debug models`, read once at daemon start.
- Sandboxed workers need `mcp_servers.fern.default_tools_approval_mode="approve"` to call MCP tools, and `-c sandbox_mode="workspace-write"` on resume.
- Send worker prompts on stdin, on starts and resumes.
- A sandbox blocks `.git` writes, so those workers commit with the `commit` tool.

Antigravity:

- Drivers and workers read the Fern MCP server from a temporary `--add-dir` root holding `.agents/mcp_config.json`, removed on exit.
- Keep every process on `--no-server`, and workers on `--output-format stream-json` and `--conversation`.
- Claude models on `agy` take only `low`, `medium` and `high` effort.

Sign-in:

- Chats and tasks need a sign-in, which the daemon checks. No switch skips it, not even for tests: they write a `session.json`.
- Online there is only the email and what Supabase Auth stores with it, its audit log included. Never put the email into a prompt, note, log or event of Heldout, and never ask Google for a name or a picture.
- Only an answer of the server that names the session or the user as gone ends a sign-in. An error or no answer never does.
- Supabase Auth allows any loopback IP in `redirect_to`, so `state` rides in the callback query and returns beside `code`.

## Checks

- `./scripts/check` formats, lints, tests and packages. `./scripts/check test NAME` runs one CLI test and `./scripts/check desktop NAME` one of the app. Use them instead of plain `cargo test`: the time limit and some tests need cargo nextest. CI runs `scripts/ci <part>` in the `ci/Dockerfile` image.
- Linux-only checks run in GitHub CI, so Docker is optional (`./scripts/ci docker all`). macOS can't run in Docker.

## Releases

- Bump the version in `cli/Cargo.toml`, `desktop/src-tauri/Cargo.toml`, `tauri.conf.json` and both lockfiles (a test compares them), add a `CHANGELOG.md` section and squash-merge one release PR to `main`.
- Required before merging it: on a Mac with Apple silicon, download both disk images from the pull request's last run with `gh run download <run> --pattern 'desktop-darwin-*'` and pass each to `./scripts/check-mac-app`. CI cannot start the Apple silicon app. It publishes right after the merge, so this is the last point where the check can stop a release.
- CI then tags `v<version>`, publishes four CLI tarballs (each only `bin/fern`), the Linux desktop archive, both Mac disk images and checksums, and updates `JayceBordelon/homebrew-fern`.
- A releasing push to `main` runs every test first, others skip the tests of `cli/` and `desktop/`, except on Linux arm64. Merge only PRs whose `ci-ok` passed on an up-to-date base.
- Try formula edits in a scratch tap, never the real one (on macOS with an older Xcode, inside the `homebrew/brew` container).

## Commits and pull requests

- One topic per commit. Subject `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Small, self-documenting diffs, with no compatibility shims or fallbacks.
- At most one link per markdown paragraph.
- See `CONTRIBUTING.md`, "What to expect".
