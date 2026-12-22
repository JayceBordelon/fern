# Agents

Rules and non-obvious details for coding agents working on Fern.

## One home per fact

- Install and first run: [docs/index.md](docs/index.md)
- Flags and commands: [README.md](README.md#flags-and-commands)
- Contributor setup and checks: [CONTRIBUTING.md](CONTRIBUTING.md)
- Config paths and `preferences.json`: [docs/config.md](docs/config.md)
- Shipped defaults, including worker roles: [defaults/README.md](defaults/README.md)
- Sign-in, failure sharing and sync: [docs/account.md](docs/account.md)
- Multi-model workers, router and failure capture: [docs/multi-model.md](docs/multi-model.md)
- Worker messages, local events and plan usage: [docs/messages.md](docs/messages.md)
- Agent prompts, tool catalog and model guide: [prompts/README.md](prompts/README.md)
- Visual tokens, glyphs, motion and layout: [DESIGN.md](DESIGN.md)
- Hosted tables, RLS, API, local tests and deploy: [server/README.md](server/README.md)

## Build and test rules

- Follow the setup and checks in [CONTRIBUTING.md](CONTRIBUTING.md).
- CI runs `scripts/ci <part>` in the image from `ci/Dockerfile`. Run every Linux part locally with `docker run --rm --init -v "$PWD:/src:ro" -v fern-ci-cache:/cache "$(./scripts/ci image)" /src/scripts/ci copy all`. macOS cannot run in Docker.
- Cargo builds the CLI in `cli/`. Keep the SQLite writer on its dedicated thread. Each release tarball holds only `bin/fern`.
- Every Fern DB or Supabase write stays async.
- Never run any command in `server/` that touches a real Supabase project unless asked. Leave the root `deno.lock` uncommitted after local Deno tests.
- Never read credential files, `.claude.json` or the Keychain. Check logins only through `claude auth status --json` (`loggedIn`), `codex login status` and `agy login --status`.
- Tests stub Supabase with an ephemeral loopback server and use fixture executables for workers. Always use a throwaway `FERN_HOME` for live tests, and check ports 4318 and 4319 because `FERN_HOME` does not isolate them. Use `fern daemon stop` only for a daemon you started in that isolated environment.
- Set `FERN_HTTP_PORT` and `FERN_OTLP_PORT` to distinct free ports for isolated CLI and daemon tests.

## Harness and router invariants

- Keep the routing decision in `cli/src/router.rs` and the catalog in `cli/models.json` with current version date and source URLs. Keep `gemini-4-argon` unavailable and never retry a different route automatically inside `worker_start`.
- Verified Claude Code 2.1.354 and Codex 0.179.0 together on 2026-12-21 with separate worktrees, explicit efforts and a peer question across a Codex resume. Antigravity 1.6.1 was verified separately for lead messages.
- Choose the newest installed harness through `cli/src/harness/versions.rs`. Claude 5.6 models require Claude Code 2.1.354 or later. Workers default to full access. Use `full_access: false` for sandboxed runs.
  - Claude Code sends `event.name` (`api_request`) and `context_window_size`. Main thread requests carry `query_source` `repl_main_thread` or `sdk`, subagents carry `agent_id`, and side requests carry neither and are skipped. `--settings` hooks run `fern hook --run <run>` in exec form, rewriting subagent `mcp__fern__milestones` calls via `updatedInput`. Keep `--replay-user-messages` on Claude workers. Only text echoes confirm delivery, and the result after the last echo closes input.
  - Codex reads `codex debug models` once at daemon start for context windows. Set `mcp_servers.fern.default_tools_approval_mode="approve"` so sandboxed workers can call MCP tools. Use `-c sandbox_mode="workspace-write"` on sandboxed resumes. Send worker prompts through stdin on both starts and resumes. See the [worker commit tool](docs/multi-model.md#workspace-access).
  - Antigravity drivers and workers read the Fern MCP server from a temporary `--add-dir` root containing `.agents/mcp_config.json`, removed on exit. Keep each process on `--no-server`, workers on `agy --output-format stream-json` and `--conversation`, and clamp agy Claude efforts to `low`, `medium` and `high`.
  - Supabase Auth allows any loopback IP in `redirect_to`, so `state` rides in the callback query and comes back beside `code`. Send only the user's bearer token to the hosted API, never the project key alone.
- Read [DESIGN.md](DESIGN.md) before changing anything drawn. Every color comes from `cli/assets/palette.json`.

## Releases

- Bump the release version in its only home, `cli/Cargo.toml`, add a `CHANGELOG.md` section and squash-merge one release PR to `main`. `.github/workflows/ci.yml` tags `v<version>`, publishes the four CLI tarballs and the Linux desktop archive and updates `JayceBordelon/homebrew-fern`. Never push a tag by hand.
- A push to `main` that releases a new version runs every test before publishing. Other pushes to `main` lint, compile and build only, so merge a pull request whose `ci-ok` check passed on an up to date base.
- Check formula edits in a scratch tap (inside the `homebrew/brew` container on macOS with an older Xcode), never the real tap.
- Only maintainers deploy `server/` after merge. Agents must never run `supabase db push`, `functions deploy` or `config push`. See the [deploy instructions](server/README.md#deploy).

## Commits and pull requests

- One topic per commit. Subject in the form `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Keep diffs small and self-documenting, with no compatibility shims or fallbacks.
- Never more than one link in a paragraph of markdown.
- See [CONTRIBUTING.md](CONTRIBUTING.md#what-to-expect).
