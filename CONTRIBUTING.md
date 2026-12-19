# Contributing

Everyone is welcome, people and coding agents alike.

## What you can do

- Fork the repo and change anything.
- Open issues for bugs, ideas or questions.
- Open pull requests. Small and focused is easiest to read. Maintainer releases are different: each one lands as a single squashed pull request to `main` with the version bumped in `fern/.claude-plugin/plugin.json` and `package.json`.
- Check out and test anyone's pull request:

```sh
gh pr checkout <n>
# or, without the GitHub CLI
git fetch origin pull/<n>/head:pr-<n> && git checkout pr-<n>
```

Reviews, comments and test reports on other people's pull requests are welcome too.

## What to expect

There is no promise of review, approval or merge. The maintainer merges what fits the design and may close the rest without much comment. Forks are always fine.

## Before you open a pull request

1. Run the tests: `claude plugin test fern` for the mod, and `bun test cli` plus `bunx tsc -p cli` for the CLI and the garden. A change to `server/` also runs its tests, which need Docker (see [server/README.md](server/README.md)). Run `claude plugin validate . --strict` from the repo root before a release.
2. Follow [DESIGN.md](DESIGN.md). It lists the tokens, glyphs and rules the tests check.
3. Try it live from your clone: `claude --plugin-dir fern`. It takes the place of an installed Fern for that session.

## Adding silly words

Add the word to its set in `fern/hooks/words.ts`. Keep it lowercase, kind, botanical and within the set's cap (see DESIGN.md). Then run the tests.
