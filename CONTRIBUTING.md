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
```

## Before you open a pull request

Keep Cargo’s default `target/` directory in each checkout. If `CARGO_TARGET_DIR` points several worktrees at the same directory, Cargo can reuse a test binary compiled from a different revision. The package registry and download cache can stay shared.

1. Run `./scripts/check`. It checks formatting, runs Clippy and the Rust tests, builds a release archive, unpacks it and tests that binary in a terminal. The archive and checksums appear in `dist/`. Nothing is installed.
2. Follow [DESIGN.md](DESIGN.md) for tokens, glyphs and motion.
3. For server changes, also run the [local server tests](server/README.md#test-locally).

CI runs `./scripts/ci <part>` as parallel jobs, adds the Desktop checks and skips jobs that a change cannot affect. `ci-ok` sums up the result. To run the Linux parts in the same image, with Docker running:

```sh
./scripts/ci docker all
```

Name one part instead of `all` to run less, such as `desktop-check`. It works on a copy of your checkout. The image is pulled, or built locally when it cannot be. Docker uses your machine's CPU architecture, so an Apple Silicon Mac runs the arm64 image. macOS cannot run in Docker: its CI job runs `./scripts/ci lint` and `./scripts/ci test`, which you can run directly on a Mac.

To rehearse a release without publishing it, run `gh workflow run ci.yml --ref <branch>`.

The loopback tests use private homes, ephemeral ports and fake providers. For a manual live run, check ports 4318 and 4319 first. Use private `HOME` and `FERN_HOME` directories. Set `FERN_OTLP_PORT` and `FERN_HTTP_PORT` to two different free loopback ports for the CLI and daemon.

## Runtime

Cargo builds one `fern` executable for the launcher, MCP relay and daemon. SQLite runs on its own thread. Claude Code and Codex replace the launcher process. The Antigravity launcher stays to remove its temporary workspace when the session exits. Coding harnesses still need their own installations.

## Website

Edit `site/index.html` and `site/404.html` directly. The separate docs site uses Bun. Preview it with `bun install --cwd docs-site --frozen-lockfile` and `bun run --cwd docs-site dev`.
