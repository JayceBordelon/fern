# Agents

Notes for coding agents working on Fern, a Claude Code mod in `fern/`.

## Run

- Tests: `claude plugin test fern` from the repo root. All must pass.
- Validate: `claude plugin validate fern`.
- Try it: `claude --plugin-dir fern`.
- After changing `fern/hooks/tokens.ts` or `fern/hooks/theme.ts`, regenerate the theme with `bun fern/scripts/theme.ts`.
- README art: `uv run --with fonttools python assets/src/build_demo.py assets`, then `python3 assets/src/still.py <svg> assets/png/<name>.png <seconds>` for the PNG stills. The garden, the Agents pane and its crew are drawn by the mod itself through bun (`assets/src/garden_frames.ts` and `assets/src/pane_frames.ts`), and `assets/src/engine_shim.ts` stands in for the `claude-code` module there. `build_preview.py` and `build_banner.py` draw the preview and the banner the same way. Glyph outlines come from the local Geist Mono, so a build on another machine can change every SVG: commit only the art you meant to change.
- Type-check: `bunx -p typescript tsc -p fern`. Its types are laid by the engine in `fern/.claude-plugin/types` (ignored by git) once a session loads the mod. A fresh worktree has none, so copy that folder from a checkout a session has loaded.

## Design

[DESIGN.md](DESIGN.md) is the source of truth for colors, glyphs, words, motion and layout. Read it before changing anything drawn. Colors come only from `fern/hooks/tokens.ts`.

## Hot reload

A running Claude Code session hot-reloads its mod folder on every save. Never edit a folder a live session has loaded. Work in a separate worktree or clone:

```sh
git worktree add ../fern-work -b my-change
```

## Commits and pull requests

- One topic per commit. Subject in the form `fern: what changed`, short and plain.
- No em dashes or semicolons in prose, comments or commit messages.
- Keep diffs small. Match the style of the file you touch.
- See [CONTRIBUTING.md](CONTRIBUTING.md). There is no promise of review or merge.
