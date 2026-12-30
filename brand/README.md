# Logo

An H with one square held out, like the criteria that the agents never see.

`build.py` makes every file in `square` from a few numbers and the colors of the app. With [uv](https://docs.astral.sh/uv/) installed, run it from the root of the repository:

```sh
uv run brand/build.py
```

## Files

| File | What it is |
|---|---|
| `mark-on-dark.svg`, `mark-on-light.svg` | The mark |
| `name-on-dark.svg`, `name-on-light.svg` | The mark with the name, sharp when it is 18, 27 or 36 px high |
| `one-color-on-dark.svg`, `one-color-on-light.svg` | The mark in the color of the text |
| `tab-icon.svg` | The icon of a browser tab and of the app on Linux, sharp at 16 and 32 px |
| `app-icon.png`, `app-icon-light.png` | The icon of the app in Apple's shape, 1024 by 1024 px |
| `link-preview.png` | The picture of a shared link, 1200 by 630 px |

`fonts` holds Geist, which the name is drawn from, with its license.

## Similar marks

The first drafts came close to the marks of other products, so they changed:

- [The Extensions icon of VS Code](https://github.com/microsoft/vscode-codicons) is four squares with one apart, and pnpm has a grid of nine. So the mark is an H and not a plain grid.
- [Conductor](https://conductor.build), an app for coding agents, has a letter made of separate white squares. So the squares of the H are one piece, and only the blue one stands apart.
- [Houzz](https://www.houzz.com) has a solid small h in the shape of a house. So the blue square stands in line and completes a capital H.
