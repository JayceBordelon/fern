# Agents

Notes for coding agents working on Fern, a Claude Code mod in `fern/`.

## Run

- Tests: `claude plugin test fern` from the repo root. All must pass.
- Validate: `claude plugin validate fern`.
- Try it: `claude --plugin-dir fern`.
- After changing `fern/hooks/tokens.ts` or `fern/hooks/theme.ts`, regenerate the theme with `bun fern/scripts/theme.ts`.
- README art: `uv run --with fonttools python assets/src/build_demo.py assets`, then `python3 assets/src/still.py <svg> assets/png/<name>.png <seconds>` for the PNG stills. The garden and Agents pane demos are drawn by the mod itself through bun, and `assets/src/engine_shim.ts` stands in for the `claude-code` module there. `assets/src/fern_sim.py` copies the tip gardener's walk frames, so change both together.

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
