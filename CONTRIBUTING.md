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
2. Install the test runner, [cargo-nextest](https://nexte.st/docs/installation/pre-built-binaries/) 0.9.154 or newer.
3. Run `./scripts/setup`, then `cargo run -- --help`.
4. To run the app, follow [local builds](desktop/README.md#local-builds).

Claude Code, Codex and Antigravity need their own installs.

## Where things are

| Folder | Holds |
|---|---|
| `cli/` | The `heldout` binary: command line, relay and daemon |
| `desktop/` | The Tauri app |
| `heldout-app/` | A [preview for the browser](heldout-app/README.md) of the app's window, with scripted chats |
| `prompts/`, `defaults/` | Text and roles sent to agents |
| `server/` | Supabase Auth: its settings and migrations |
| `docs/`, `docs-site/` | User docs and their site |
| `site/` | Home page |
| `brand/` | [The logo](brand/README.md) |

## Before a pull request

1. Run the whole local check. It covers formatting, Clippy and every test of the command line and the app, and leaves a tested release archive in `dist/`. Nothing gets installed.

   ```sh
   ./scripts/check && ./scripts/ci lint && ./scripts/ci desktop-page && ./scripts/ci desktop-check
   ```

   To run one test by name, use `./scripts/check test NAME`, or `./scripts/check desktop NAME` for the app.
2. For anything drawn, follow [DESIGN.md](DESIGN.md).
3. For server changes, run the [server tests](server/README.md#test-locally).
4. Keep Cargo's `target/` per checkout. A shared `CARGO_TARGET_DIR` can reuse a test binary built from another revision.

## CI

- GitHub runs `./scripts/ci <part>` in parallel and skips what a change can't affect. `ci-ok` sums up the result.
- Linux-only checks run there, so Docker is optional. `./scripts/ci docker all` runs them on a copy of your checkout. Name a part, such as `desktop-check`, to run less.
- macOS can't run in Docker: on a Mac, run `./scripts/ci lint` and `./scripts/ci test`.
- `gh workflow run ci.yml --ref <branch>` rehearses a release without publishing.

## Rust tests

- cargo nextest gives each test its own process and ends it after 30 seconds, with everything it started. The limits are in `.config/nextest.toml`.
- A test that needs a private `HELDOUT_HOME` and stand-in clients uses `isolated_test!` from `cli/src/daemon/integration.rs`. It changes its own environment, so it fails under plain `cargo test`.
- A test that only another test may start is `#[ignore]`, so it never passes by itself.
- [`scripts/tests/`](scripts/tests/README.md) shows which lines each test reaches and whether a change lost any.

## Manual live runs

Follow the [safety rules](AGENTS.md#safety) and use a private `HOME` too.

## Websites and diagrams

Install the packages with `bun install --cwd docs-site --frozen-lockfile`. `docs-site/.bun-version` pins Bun.

| Task | Command |
|---|---|
| Build the home page and the docs into `site/` | `bun run --cwd docs-site build` |
| Look at both as Vercel serves them | `node docs-site/scripts/serve.mjs 4321` |
| Check them in a browser, after a build | `bun run --cwd docs-site test` |
| Preview only the docs, with hot reload | `bun run --cwd docs-site dev` |
| Redraw the diagrams for GitHub | `node docs-site/src/diagrams/build.mjs` |
| Rebuild only the demo on the home page | `bun docs-site/demo/build.mjs` |

- Edit `site/index.html`, `site/404.html` and `site/site.css` directly. The build adds the demo, the signs and the logo, which Git ignores.
- The demo is the window in `desktop/app/` with a scripted job of `heldout-app/`. After a change to its look, build it with `--stills` and commit the two pictures that stand in for it where scripts are off.
- After a change to `desktop/app/src/tokens.css`, copy it to `site/tokens.css` and redraw the diagrams.
- The How it works animation is `docs-site/src/pages/architecture.astro`, and its steps are in `docs-site/src/architecture/flows.mjs`.

Maintainers release with [these rules](AGENTS.md#releases).
