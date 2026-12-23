# Fern design

Read this before changing anything drawn: the app, the command line, the docs or the artwork.

## Color

- Every color comes from [the palette](cli/assets/palette.json). Keep the order of its numeric paint IDs.
- The app is dark by design. Light mode mixes the same colors into new roles (`desktop/ui/themes.css`).
- Eight crew colors tell workers apart. Always name the worker in text too.

The crew colors pass these [contrast tests](cli/tests/contrast.rs):

| At least | True color | 256 colors |
|---|---|---|
| Contrast with the background | 6 to 1 | 5.5 to 1 |
| CIEDE2000 between workers | 13, and 20 among the first four | 13 |
| CIEDE2000 from frond, sprout, buddy, ember and crozier | 14 | no rule |

## Sidebar

- Draw every state on the rim of the disc. A disc keeps its size and place from queued to done, and nothing outside it touches a branch.
- Align the header, counts and rows to one left and one right edge. Center discs and 2 pixel lines on whole pixels.
- A message is a frond. It grows from a hollow seed, and its leaflets lean to the recipient.
- A parent and child use the branch. Peers take a direct path between discs, clear of text. A reply uses the opposite rim.

| Motion | Time |
|---|---|
| A message travels | 640 ms |
| Then rests | 1 s |
| Then fades | 360 ms |
| Rows, rings and badges ease, on the same curve | up to 300 ms |

- The sprout opens, and a reply can leave, only once the stem reaches the recipient.
- Updates never restart motion. History and reconnects never move.
- Reduced motion shows the same fronds, sprouts and rings without travel.

## Command line

- True color where the terminal supports it, else fixed 256-color entries.
- `NO_COLOR` turns color off, and `FORCE_COLOR` turns it on for redirected output.
- `FERN_TRUECOLOR` (`1` or `0`) overrides detection from `COLORTERM`, `TERM_PROGRAM` and `TERM`.

### Plan usage bars

The [renderer](cli/src/commands.rs) measures display cells, wide characters included, so percentages stay readable in narrow terminals.

- `⠶` fills a cell, `⠖` half a cell, and `⠒` in moss is the track.
- Any use shows a step. The last step stays open until 100%.

| Used | Tone |
|---|---|
| Below 60% | frond |
| 60% to 74% | secondary |
| 75% to 89% | crozier |
| 90% and up | ember |

### Glyphs

Checked against Geist Mono, Menlo and Apple Symbols. Ghostty draws box drawing and braille itself, one cell each.

| Tier | Glyphs | Rule |
|---|---|---|
| Safe | ASCII, `─ │ ├ └ ┬ ┴ ╶ ╭ ╮ ╰ ╯ ╱ ╲`, `▎`, all braille, `· • °` | Use freely. Box drawing joins rows, so use it only for joined lines |
| Low risk | `✓ ✗ ↑ ↓`, other one-cell Menlo glyphs | Marks only |
| Banned | `⁂ ※ ⁘ ∴ ⁖ ⁙ ⋮ ⌇ ⟲ ⟳ ∿ ‿ ⁕ ⅄` | Apple Symbols only, spills into the next cell |
| Banned | `꩜ ൭ ᘓ ꓷ ୧ ⸙ ⸝ ⸜ ⸸ ⸰` | In none of the fonts |
| Banned | `☘` and any glyph with an emoji form | Width and color vary by terminal |
| Banned | `█ ▀ ▄ ░ ■`, heavy rules | The old heavy block look |

## Interaction states

Every control in the desktop window answers the same way.

- Each state sets its text and background together, so one rule can never hide what another one drew.
- Hover is the light `--wash` tint with `--sprout` text. Pressed is `--grove` with `--mint` text. A filled button stands out more under the pointer and sinks toward the page when pressed.
- Focus is a 2px `--sprout` outline inside the control, where no scroller can cut it. Filled buttons, links and checkboxes draw it outside.
- The line around a field or button is `--edge`. It keeps 3 to 1 against every surface.
- A control that is off never reacts and keeps 3 to 1. States change color only, so nothing moves.

`desktop/tests/states.test.mjs` finds every control by its role, forces each state in both themes and measures it. Add a new screen to `state-scenes.mjs`.

## Artwork

- [The brand exporter](assets/src/build_brand.py) draws the logo from the palette.
- The fern is the letter f of the name: a curl for the hook, a pair of leaves for the crossbar. Never set another f beside it.
- The app's small icons come from the same plant: a curled fiddlehead for a closed group, an unfurled frond for an open one, the mark for Fern itself.
- [The diagram generator](docs-site/src/diagrams/build.mjs) draws the docs diagrams in light and dark, with the shapes of the How it works animation. A waiting task is a seed, a working one a growing fern, a finished one a full frond. It holds each alt text and names the pages that differ.
