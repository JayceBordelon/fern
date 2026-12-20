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

```sh
./scripts/setup
```

It fetches the build tools this checkout pins into `.tools/` and installs the dependencies, so there is nothing to install first. Try the CLI from the checkout with `.tools/bun/bin/bun cli/fern.ts`.

Preview the docs site locally with `.tools/bun/bin/bun install --cwd docs-site --frozen-lockfile && .tools/bun/bin/bun run --cwd docs-site dev`.

## Before you open a pull request

1. Run `./scripts/check` to type-check and test the CLI and rebuild the landing and 404 pages. Include changes to those generated pages in your pull request. For server changes, also run the [local server tests](server/README.md#test-locally).
2. Follow [DESIGN.md](DESIGN.md). It lists the tokens, glyphs and rules the tests check.

## Native candidate

Run `./scripts/setup` and then `./scripts/check-native` with Rust 1.90 or newer, rustfmt, Clippy, a C compiler and Python 3. The [native build notes](native/README.md) cover the offline preview, architecture and release checks.
