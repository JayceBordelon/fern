# Agents

Notes for coding agents working on Fern, a Claude Code mod in `fern/`.

## Run

- Tests: `claude plugin test fern` from the repo root. All must pass.
- Validate: `claude plugin validate fern`.
- Try it: `claude --plugin-dir fern`. A `--plugin-dir` copy takes the place of an installed Fern for that session, and only a `--plugin-dir` folder hot-reloads. An installed copy loads from the plugin cache and changes only on update.
- After changing `fern/hooks/tokens.ts` or `fern/hooks/theme.ts`, regenerate the theme with `bun fern/scripts/theme.ts`.
- README art: `uv run --with fonttools python assets/src/build_demo.py assets`, then `python3 assets/src/still.py <svg> assets/png/<name>.png <seconds>` for the PNG stills. The garden, the Agents pane and its crew are drawn by the mod itself through bun (`assets/src/garden_frames.ts` and `assets/src/pane_frames.ts`), and `assets/src/engine_shim.ts` stands in for the `claude-code` module there. `build_preview.py` and `build_banner.py` draw the preview and the banner the same way. Glyph outlines come from the local Geist Mono, so a build on another machine can change every SVG: commit only the art you meant to change.
- Engine tests and the garden: the big fern's height follows the context window (`session.usage`, then each `session.measure`), so a test that needs a tall fern, or a pod, answers `session.usage` with a percent. A test that raises `session.compact` passes at least one message and its core answers with at least one, or the engine refuses it. A `/clear` reaches the mod as `session.end` with reason `clear`.
- Before rebuilding the demo SVGs, rebuild them once from an unchanged checkout into a scratch folder: if even those differ from the committed ones, the local Geist Mono build differs, so leave the demos as they are.
- Type-check: `bunx -p typescript tsc -p fern`. Its types are laid by the engine in `fern/.claude-plugin/types` (ignored by git) once a session loads the mod. A fresh worktree has none, so copy that folder from a checkout a session has loaded.

## Design

[DESIGN.md](DESIGN.md) is the source of truth for colors, glyphs, words, motion and layout. Read it before changing anything drawn. Colors come only from `fern/hooks/tokens.ts`.

## Hot reload

A running Claude Code session hot-reloads its mod folder on every save. Never edit a folder a live session has loaded. Work in a separate worktree or clone:

```sh
git worktree add ../fern-work -b my-change
```

## Releases

The repo is its own plugin marketplace: `.claude-plugin/marketplace.json` at the root lists one plugin, `fern`, from `./fern`. People install it with `/plugin install fern --marketplace JayceBordelon/fern` and get the default branch.

- Claude Code compares the `version` in `fern/.claude-plugin/plugin.json` to decide whether an install is out of date. A commit that leaves it alone never reaches anyone who installed Fern, so bump it for every release: patch for fixes, minor for new things, major for changes that break how people use it.
- Keep `version` out of `marketplace.json`. When both set one, the plugin's wins and validation flags the mismatch.
- Fern's update notice reads the same `plugin.json` from the default branch, so bumping and merging is the whole release. No tag is needed.
- Before pushing a release, run `claude plugin validate . --strict` from the repo root, which checks the marketplace and the plugin together.

## Commits and pull requests

- One topic per commit. Subject in the form `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Keep diffs small. Match the style of the file you touch.
- See [CONTRIBUTING.md](CONTRIBUTING.md). There is no promise of review or merge.
