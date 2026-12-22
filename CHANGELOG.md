# Changelog

Every release of Fern, newest first. The format follows Keep a Changelog, and versions follow semantic versioning.

## [1.0.1] - 2026-12-21

Fern Desktop includes the matching engine. You can use the app on its own.

- Follow workers above the chat, read their messages and reply directly to an open question. Workers can also ask each other questions and keep the lead informed.
- Open **Code** to review changes by worker, compare files with their starting commit and jump from a diff to the source.
- Writing workers get separate Git worktrees and branches by default. Outside a repository, each gets a separate directory. Workers have full access by default. Use `full_access: false` in `worker_start` to request a sandbox.
- Fern chooses the newest installed provider client and checks model compatibility. Desktop shows the model’s default effort and how each worker’s effort was chosen. Retrying a failed or incomplete task can raise the effort one level. Explicit choices stay fixed.
- Fern tracks message delivery across turns and recovers pending messages after a daemon restart. Desktop waits for workers to finish before upgrading the daemon.
- **Before upgrading**, finish active work, quit Fern and back up the stopped daemon’s database and WAL files. The engine upgrades the ledger from v10 to v16. To roll back, restore the matching backup with the previous app.

## [1.0.0] - 2026-12-21

First official Fern Desktop release. Version numbering restarts at 1.0.0 after the CLI previews. Update the app, its bundled CLI and any separately installed CLI together.

- Fern Desktop brings streaming chat, tool details, approvals and the live Garden to macOS and Linux. Run `fern desktop` from a workspace.
- The Garden shows active workers, their models and estimated task costs. The `task_list` tool exposes progress for the current run.
- See reported actions in tool rows, queue follow-ups and review connector availability in Settings.
- Inspect local activity metadata and manage workspace preferences. Review why Fern recalled a note, choose whether to share it and rate its usefulness.
- Drag or paste images into Codex and Claude chats. Review matching simultaneous requests together when the client supplies a comparable scope.
- Existing Homebrew users on a higher preview version may need to reinstall Fern after updating the tap.
- **Upgrade caution.** Back up the stopped daemon’s database first. Starting the new daemon upgrades the ledger to v10. Earlier builds cannot read v10.

## [1.8.1] - 2026-12-20

### Added

- Choose from 15 worker specialties. Each adds task guidance and a matching character without changing model routing or access.
- Workers can report a wait and show a short speech bubble for four seconds. Bubbles stay out of Garden recordings.
- Select a worker with the keyboard or mouse, press Enter for details and press P for plan usage.

### Changed

- Fern runs as one Rust executable. The launcher, local daemon, worker tools and Garden share the same binary. Existing preferences and Garden data carry over.
- The Garden fills its pane with full-width crew rows. The initial tmux split is 40%. Ghostty uses its default split.
- The driver prompt assigns one writer per change and keeps independent reviews separate.

### Removed

- The full Garden is now the default for both `fern` and `fern garden`. Remove `--full` from existing commands. Use `--no-garden` to skip opening the pane.

## [1.7.5] - 2026-12-19

### Added

- Drivers can call `routing_guide` for optional model recommendations. Fern still selects workers automatically by default.

## [1.7.4] - 2026-12-19

### Fixed

- If Codex closes its input while Fern reads its instructions, Fern now shows the `--no-orchestrator` recovery hint even when the pipe breaks during cleanup.

## [1.7.3] - 2026-12-19

### Added

- Fern asks Claude Code, Codex and Antigravity drivers to delegate substantive work, report failures and verify results. Pass `--no-orchestrator` to skip the prompt for one launch.
- Garden workers can no longer start or manage other workers.

## [1.7.2] - 2026-12-19

### Fixed

- Claude workspace workers can run sandboxed Bash, edit files and call garden tools. Claude workspace workers and Codex workers load only the garden MCP server, and Codex workers skip ChatGPT apps and plugins.
- `fern pref --share-failures` requires sign-in on the current data notice and saves locally after the hosted update succeeds.

## [1.7.1] - 2026-12-19

### Added

- `fern pref <harness> <model>`, `fern pref --clear` and `fern pref --share-failures on|off` work without a terminal. They check the harness and model the same way the picker does.

### Fixed

- Preferences saved by Fern 1.6 upgrade to version 2 with failure sharing off, instead of showing "invalid preferences".
- The status hint and the no-default error name the command to set a default without a terminal.

## [1.7.0] - 2026-12-19

### Added

- Cheapest-first worker routing that skips models with a recent worker failure on the same task type within 14 days, enforces per-size quota headroom (doubled for hard implementation and long-horizon work), and leaves the final 1% available for small quick lookups.
- Workers can commit through the garden MCP tool `commit(message)` without expanding Codex sandbox permissions.
- `fern failures` separates worker failures from bad briefs by driver model. Set `FERN_FAILURE_WINDOW_DAYS` to change the routing window.
- Failure capture across follow-up messages to idle workers, retries, failed or stopped workers, and the new `report_failure` MCP tool, including automatic orchestrator-blame detection when a retry goes to the same model with a rewritten brief.
- Repo failure snapshots storing the normalized origin remote, base commit and either the last commit or a `git stash create` commit pinned at `refs/fern/<id>`, plus gzipped output and file diffs capped at 64 KB for non-git work.
- Synced v2 `preferences.json` (`version`, `harness`, `model`, `share_failures`) backed by two hosted Postgres tables (`preferences` and `failures`) under notice version 4.

### Changed

- Built-in worker roles now ship inside Fern without creating a user `roles.json` file.
- Local SQLite storage trims unused columns from `runs`, `agents` and `events`, drops `memory_sync` and `meta`, migrates existing databases cleanly and streams only the fields the reducer reads on replay.
- `fern garden` receives current plan usage as the first line on its daemon stream instead of polling `/usage`.
- OTLP ingest accepts protobuf logs on `/v1/logs` only.

### Fixed

- Antigravity workers load their own garden tools on start and resume. Early tool events stay with their worker.
- Explicit model overrides ignore fit floors and quota headroom, and Claude models hosted by Antigravity use only supported efforts (`low`, `medium`, `high`).
- A quota error blocks the affected pool until reset.
- The AGY plan row shows one pool's own windows and resets, explicit launch run ids win over cached sessions, Claude side requests no longer overwrite driver model or fill, mid-replay milestones arrive once in order, direct subagent titles consume stale pending entries, and terminal cell width is measured consistently.

### Removed

- Hosted `consents`, `evaluations`, `memories`, old `failures`, analytics views, `/v1/evaluations`, `/v1/routing-profile` and `/v1/memories`.
- `task_verdict`, `routing_profile`, memory sync, `cli/outbox.ts`, `cli/feedback.ts`, `docs/feedback.md`, `Store.snapshot`, `/v1/traces`, OTLP JSON decoding, the unbadged crew layout, the `isWaiting` state and duplicate milestone titles.

## [1.6.2] - 2026-12-19

### Changed

- Show one plan row per provider (`Claude`, `GPT` and `AGY`) in `fern garden` and `fern status`. AGY shows whichever pool is closest to its limit, and the bars stretch to span the pane.

## [1.6.1] - 2026-12-18

### Added

- Verify worker outcomes and respect memory corrections.

### Changed

- Redesign the plan usage table across `fern garden` and `fern status` with explicit `5h used` and `Week used` headers, per-window inline reset times, wider bars on spacious panes, `--` for unreported windows and `Antigravity Gemini` naming.
- Launch Antigravity drivers and workers with `--dangerously-skip-permissions`.

## [1.6.0] - 2026-12-18

### Added

- Choose Antigravity in `fern pref` to lead workers, continue a conversation or open Agent View. The garden shows token usage and tool calls for the active run.

## [1.5.1] - 2026-12-18

### Fixed

- Fern and the live garden replace an older daemon when it reports no live workers. They leave busy daemons and newer versions running.
- Store requests wait for SQLite to open and report the original startup error if it fails.
- The installer works when `SHELL` is unset.
- Releases update the Homebrew tap with its deploy key.
- The garden reads history in pages, filters attached runs and resumes promptly after sleep.
- Fern releases stale daemon state, limits worker diagnostics and shares concurrent login checks.
- SQLite reuses statements and indexes task traces and upload batches.
- Memory sync reads files asynchronously, batches local updates and restores missing files on repeat pulls.
- Hosted routing queries use indexed time ranges. Account exports support optional pages of 100 records per collection.

## [1.5.0] - 2026-12-18

### Added

- One-line install: `curl -fsSL https://fern-agent.com/install | sh`. Running it again upgrades, and `FERN_VERSION` pins a version.
- Self-contained `fern` binaries for macOS and Linux on arm64 and x64, published with SHA256 checksums on every release.
- A Homebrew tap: `brew install JayceBordelon/fern/fern`.
- `fern --version`.
- Async cloud sync from the daemon, with the local log in its own SQLite worker.
- Per-task routing evaluations and a routing profile, sent only with routing optimization on.
- One plan quota table across the garden and `fern status`.
- fern-agent.com, a landing page drawn from the live garden, deployed by Vercel from `site/` on main.
- Failure traces: a failed verdict keeps a short step trace, and the hosted store reports which model fails at which task across every user who opted in.
- Claude Code's plan windows reach the garden through the status line Fern sets.
- A check workflow on every pull request.

### Changed

- Installing Fern no longer needs Bun, Node or a package manager.
- Every harness gets the garden as the `fern garden` pane beside it.
- Releases build and publish themselves from the version bump. The version lives in one place.

### Removed

- The Claude Code plugin. Every harness gets the garden as the `fern garden` pane, and `fern` passes a Claude Code driver its hooks at launch.
- With it went the in-chat theme, words and footer, and worker results that woke a Claude Code driver, which now checks with `worker_status` as Codex does.
- Raw cross-user access to traces. Analysis goes through anonymous aggregate views.
- Installing with `bun install -g`.
