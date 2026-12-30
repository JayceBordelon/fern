# CLI assets

`heldout` embeds these at build time.

| File | Holds |
|---|---|
| `palette.json` | Every color, under the rules in [DESIGN.md](../../DESIGN.md) |
| `help.txt` | The `heldout --help` text |
| `awake.sh` | The root service that keeps a Mac with a closed lid awake |
| `guard/` | What an agent's shell finds as `pkill` and `killall`, and the files that keep it first on `PATH` |
| `signed-in.html`, `error.html` | The browser pages for sign-in |
