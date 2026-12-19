# Changelog

Every release of Fern, newest first. The format follows Keep a Changelog, and versions follow semantic versioning.

## [1.5.0] - 2026-12-18

### Added

- One-line install: `curl -fsSL https://fern-agent.com/install | sh`. Running it again upgrades, and `FERN_VERSION` pins a version.
- Self-contained `fern` binaries for macOS and Linux on arm64 and x64, published with SHA256 checksums on every release.
- A Homebrew tap: `brew install JayceBordelon/fern/fern`.
- `fern --version`.
- Async cloud sync from the daemon, with the local log in its own SQLite worker.
- Per-task routing evaluations and a routing profile, sent only with routing optimization on.
- One plan quota table across the garden and `fern status`.
- fern-agent.com, a landing page drawn from the live garden.

### Changed

- Installing Fern no longer needs Bun, Node or a package manager.
- Every harness gets the garden as the `fern garden` pane beside it.
- Releases build and publish themselves from the version bump. The version lives in one place.

### Removed

- The Claude Code plugin. Every harness gets the garden as the `fern garden` pane, and `fern` passes a Claude Code driver its hooks at launch.
- With it went the in-chat theme, words and footer, the Claude row in the plan table and worker results that woke a Claude Code driver, which now checks with `worker_status` as Codex does.
- Cross-user research access to traces.
- Installing with `bun install -g`.
