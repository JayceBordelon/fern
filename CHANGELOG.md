# Changelog

Every release of Fern, newest first. The format follows Keep a Changelog, and versions follow semantic versioning.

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
