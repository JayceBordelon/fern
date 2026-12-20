# Contributing

Everyone is welcome, people and coding agents alike.

## What you can do

- Fork the repo and change anything.
- Open issues for bugs, ideas or questions.
- Open pull requests with one focused change. See [release rules](AGENTS.md#releases) for maintainer releases.
- Check out and test anyone's pull request:

```sh
gh pr checkout <n>
# or, without the GitHub CLI
git fetch origin pull/<n>/head:pr-<n> && git checkout pr-<n>
```

Reviews, comments and test reports on other people's pull requests are welcome too.

## What to expect

There is no promise of review, approval or merge. The maintainer merges what fits the design.

## Set up

Install Rust 1.90 or newer with rustup and a C compiler for bundled SQLite. From the repository root run

```sh
./scripts/setup
cargo run -- --help
cargo run -- garden --replay cli/tests/fixtures/run.jsonl
```

Replay works offline. Resize to 24 columns to preview the sidebar, or add `--full` for the crew view. Press `q` to quit.

## Before you open a pull request

1. Run `./scripts/check`. It checks formatting, runs Clippy and the Rust tests, builds a release archive, unpacks it and tests that binary in a terminal. The archive and checksums appear in `dist/`. Nothing is installed.
2. Follow [DESIGN.md](DESIGN.md) for tokens, glyphs and motion.
3. For server changes, also run the [local server tests](server/README.md#test-locally).

The loopback tests use private homes, ephemeral ports and fake providers. For a manual live run, check ports 4318 and 4319 first. Changing `FERN_HOME` alone still lets a launcher reach a running daemon. Use a separate environment for upgrade tests.

## Runtime

Cargo builds one `fern` executable for the launcher, viewer, MCP relay and daemon. SQLite runs on its own thread. Claude Code and Codex replace the launcher process. The Antigravity launcher stays to remove its temporary workspace when the session exits. Coding harnesses still need their own installations.

The [garden artwork](cli/assets/README.md) is packaged by Cargo. The README art scripts use the Rust renderer through the optional `pane_frames` example.

## Website

Edit `site/index.html` and `site/404.html` directly. The separate docs site uses Bun. Preview it with `bun install --cwd docs-site --frozen-lockfile` and `bun run --cwd docs-site dev`.
