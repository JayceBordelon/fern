# Agents

Rules and non-obvious details for coding agents working on Fern.

## One home per fact

- Commands and quick start: [README.md](README.md)
- Contributor setup and checks: [CONTRIBUTING.md](CONTRIBUTING.md)
- Config paths, `preferences.json` and shipped roles: [docs/config.md](docs/config.md)
- Sign-in, notice version 4, failure sharing and sync: [docs/account.md](docs/account.md)
- Multi-model workers, router and failure capture: [docs/multi-model.md](docs/multi-model.md)
- Daemon runtime, ingest, local SQLite and plan usage: [docs/garden.md](docs/garden.md)
- Visual tokens, glyphs, motion and layout: [DESIGN.md](DESIGN.md)
- Hosted tables, RLS, API, local tests and deploy: [server/README.md](server/README.md)

## Build and test rules

- Run `./scripts/setup` once, then `./scripts/check` (type-check, `bun test cli`, and rebuilding `site/index.html`, which must be committed when changed).
- `package.json` is the one place the release version lives (`cli/tests/repo.test.ts` checks).
- The store worker is a second entrypoint to `bun build --compile` beside `cli/fern.ts`, and both must stay in `cli/`: `new URL('./store-worker.ts', import.meta.url)` resolves inside the binary only when they share a folder. Each release tarball holds only `bin/fern`.
- Every Fern DB or Supabase write stays async. Hosted failure writes return 202.
- Never run any command in `server/` that touches a real Supabase project unless asked. Never run `supabase db push`, `functions deploy` or `config push`. Leave the root `deno.lock` uncommitted after local Deno tests.
- Never read credential files, `.claude.json` or the Keychain. Check logins only through `claude auth status --json` (`loggedIn`), `codex login status` and `agy login --status`.
- Tests stub Supabase with a local `Bun.serve` and use fixture executables for workers. Always use a throwaway `FERN_HOME` for live tests, and check ports 4318 and 4319 because `FERN_HOME` does not isolate them. Stop any test daemon with `.tools/bun/bin/bun cli/fern.ts daemon stop`.
- Test the Ghostty AppleScript as text. Running it splits the focused terminal in the front window.
- README art builds from `assets/src/build_demo.py`, `build_banner.py` and `still.py` through `assets/src/pane_frames.ts`. Local Geist Mono outlines vary by machine, so commit only art you meant to change.

## Harness and router invariants

- Keep the routing decision in `cli/router.ts` and the catalog in `cli/models.json` with current version date and source URLs. Keep `gemini-4-argon` unavailable and never retry a different route automatically inside `worker_start`.
- Verified harness details (claude 2.1.352, codex 0.178.0, agy 1.6.0):
  - Claude Code sends `event.name` (`api_request`) and `context_window_size`. Main thread requests carry `query_source` `repl_main_thread` or `sdk`, subagents carry `agent_id`, and side requests carry neither and are skipped. `--settings` hooks run `fern hook --run <run>` in exec form, rewriting subagent `mcp__garden__milestones` calls via `updatedInput`.
  - Codex reads `codex debug models` once at daemon start for context windows. Set `mcp_servers.garden.default_tools_approval_mode="approve"` so sandboxed workers can call MCP tools. `codex exec resume` takes neither `-s`, `-C` nor `--add-dir`, so pass `-c sandbox_mode="workspace-write"` and `-c sandbox_workspace_write.writable_roots=[...]` (with `git rev-parse --git-common-dir` when `cwd` is a worktree).
  - Antigravity drivers and workers read the garden MCP server from a temporary `--add-dir` root containing `.agents/mcp_config.json`, removed on exit. Keep drivers on `--no-server`, workers on `agy --output-format stream-json` and `--conversation`, and clamp agy Claude efforts to `low`, `medium` and `high`.
  - Supabase Auth allows any loopback IP in `redirect_to`, so `state` rides in the callback query and comes back beside `code`. Send only the user's bearer token to the hosted API, never the project key alone.
- Read [DESIGN.md](DESIGN.md) before changing anything drawn. Every color comes from `cli/draw/tokens.ts`.

## Releases

- Bump `version` in `package.json`, add its `CHANGELOG.md` section and squash-merge one release PR to `main`. `.github/workflows/release.yml` tags `v<version>`, publishes the four tarballs and updates `JayceBordelon/homebrew-fern`. Never push a tag by hand.
- Check formula edits in a scratch tap (inside the `homebrew/brew` container on macOS with an older Xcode), never the real tap.
- Deploy `server/` only after merge (maintainer step, never an agent's). Never run `supabase config push` without both Google OAuth variables or it clears them.

## Commits and pull requests

- One topic per commit. Subject in the form `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Keep diffs small and self-documenting, with no compatibility shims or fallbacks.
- Never more than one link in a paragraph of markdown.
- See [CONTRIBUTING.md](CONTRIBUTING.md). There is no promise of review or merge.
