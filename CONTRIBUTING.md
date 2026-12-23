# Contributing

Everyone is welcome, people and coding agents alike. There is no promise of review or merge: the maintainer merges what fits the design.

## Ways to help

- Open an issue for a bug, idea or question.
- Open a pull request with one focused change.
- Review or test other pull requests:

```sh
gh pr checkout <n>
# or, without the GitHub CLI
git fetch origin pull/<n>/head:pr-<n> && git checkout pr-<n>
```

## Set up

1. Install Rust 1.90 or newer with rustup, and a C compiler for bundled SQLite.
2. Run `./scripts/setup`, then `cargo run -- --help`.
3. To run the app, follow [local builds](desktop/README.md#local-builds).

Claude Code, Codex and Antigravity need their own installs.

## Where things are

| Folder | Holds |
|---|---|
| `cli/` | The `fern` binary: command line, relay and daemon |
| `desktop/` | The Tauri app |
| `prompts/`, `defaults/` | Text and roles sent to agents |
| `server/` | Hosted API and database |
| `docs/`, `docs-site/` | User docs and their site |
| `site/` | Landing page |

## Before a pull request

1. Run `./scripts/check`. It checks formatting, runs Clippy and the tests, and tests a release archive it leaves in `dist/`. Nothing gets installed.
2. For anything drawn, follow [DESIGN.md](DESIGN.md).
3. For server changes, run the [server tests](server/README.md#test-locally).
4. Keep Cargo's `target/` per checkout. A shared `CARGO_TARGET_DIR` can reuse a test binary built from another revision.

## CI

- GitHub runs `./scripts/ci <part>` in parallel and skips what a change can't affect. `ci-ok` sums up the result.
- Linux-only checks run there, so Docker is optional. `./scripts/ci docker all` runs them on a copy of your checkout. Name a part, such as `desktop-check`, to run less.
- macOS can't run in Docker: on a Mac, run `./scripts/ci lint` and `./scripts/ci test`.
- `gh workflow run ci.yml --ref <branch>` rehearses a release without publishing.

## Manual live runs

Follow the [safety rules](AGENTS.md#safety) and use a private `HOME` too.

## Websites and diagrams

- Edit `site/index.html` and `site/404.html` directly.
- Preview the docs with `bun install --cwd docs-site --frozen-lockfile`, then `bun run --cwd docs-site dev`. `docs-site/.bun-version` pins Bun.
- Redraw the docs diagrams with `node docs-site/src/diagrams/build.mjs`.

Maintainers release with [these rules](AGENTS.md#releases).
