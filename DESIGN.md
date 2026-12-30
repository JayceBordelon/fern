# Heldout design

Read this before changing anything drawn: the app, the website, the docs, the command line or the artwork.

Heldout is the new name of Fern. The website, the docs and [the window of the app](desktop/README.md#the-page) have the look of Heldout. The command line and the artwork of the app keep the look of Fern.

## The look of Heldout

One dark surface like a terminal, divided by space and thin square lines. No plants, gradients, glow or cards.

### Theme

- [The theme](desktop/app/src/tokens.css) gives every color, type size, space, corner and sign one name and says what each is for. Use its names, never a color of your own.
- `site/tokens.css` is a copy of it for the website, the docs, their diagrams and the animation. A test compares the two.
- Dark is the default, also where the system is light. The app and the docs offer a light choice.
- Blue is for the main action, links, the focus and whatever needs the user. Red, yellow and green each stand for one state of an agent.
- Geist is for reading and for controls. Geist Mono is for what a terminal would print: agents, commands, files and output.
- In a diff, green and red are the ground of the lines that came and went, each beside its + or −.
- In a contrast theme, every name leads to a color of the system.

### Agents

Agents stand in a tree, and so do the tasks in the diagrams. Each has a line with its sign, its name and the word for its state. The line below says what it runs right now.

| State | Sign | Word |
|---|---|---|
| Queued | Empty circle | Quiet |
| Working | Circle that fills up with the progress | Quiet |
| Finished | Check mark in green | Quiet |
| Sent back | Arrow to the left in yellow | Yellow |
| Failed | Cross in red | Red and bold |
| Needs you | Question mark in blue | Bold on a blue ground, the strongest of all |

- The word always stands beside the sign, so nobody has to know the color.
- A connector on the right leads from each agent to the one that waits for it.
- A message is a small square that rides on the lines from the sender to the recipient.
- With reduced motion nothing moves. Whatever plays by itself has a button to pause it.

### Icons and logo

- Icons and signs come from the installed Phosphor package while a page is built. Never copy a drawing into the code.
- [The logo](brand/README.md) is 18 px high in the window and 27 px on the website. The website takes its tab icon and link preview from the same folder.

### Diagrams

- The docs diagrams are text in `docs-site/src/diagrams/`, one version for wide pages and one for phones. [The generator](docs-site/src/diagrams/build.mjs) draws them in dark and light. It holds each alt text and names the pages that differ.
- The How it works animation plays [one run](docs-site/src/architecture/flows.mjs) in the same tree.

## The look of Fern

### Color

- Every color comes from [the palette](cli/assets/palette.json). Keep the order of its numeric paint IDs.
- Eight crew colors tell agents apart. Always name the agent in text too.

The crew colors pass these [contrast tests](cli/tests/contrast.rs):

| At least | True color | 256 colors |
|---|---|---|
| Contrast with the background | 6 to 1 | 5.5 to 1 |
| CIEDE2000 between agents | 13, and 20 among the first four | 13 |
| CIEDE2000 from frond, sprout, buddy, ember and crozier | 14 | no rule |

### Command line

- True color where the terminal supports it, else fixed 256-color entries.
- `NO_COLOR` turns color off, and `FORCE_COLOR` turns it on for redirected output.
- `FERN_TRUECOLOR` (`1` or `0`) overrides detection from `COLORTERM`, `TERM_PROGRAM` and `TERM`.

#### Plan usage bars

The [renderer](cli/src/commands.rs) measures display cells, wide characters included, so percentages stay readable in narrow terminals.

- `⠶` fills a cell, `⠖` half a cell, and `⠒` in moss is the track.
- Any use shows a step. The last step stays open until 100%.

| Used | Tone |
|---|---|
| Below 60% | frond |
| 60% to 74% | secondary |
| 75% to 89% | crozier |
| 90% and up | ember |

#### Glyphs

Checked against Geist Mono, Menlo and Apple Symbols. Ghostty draws box drawing and braille itself, one cell each.

| Tier | Glyphs | Rule |
|---|---|---|
| Safe | ASCII, `─ │ ├ └ ┬ ┴ ╶ ╭ ╮ ╰ ╯ ╱ ╲`, `▎`, all braille, `· • °` | Use freely. Box drawing joins rows, so use it only for joined lines |
| Low risk | `✓ ✗ ↑ ↓`, other one-cell Menlo glyphs | Marks only |
| Banned | `⁂ ※ ⁘ ∴ ⁖ ⁙ ⋮ ⌇ ⟲ ⟳ ∿ ‿ ⁕ ⅄` | Apple Symbols only, spills into the next cell |
| Banned | `꩜ ൭ ᘓ ꓷ ୧ ⸙ ⸝ ⸜ ⸸ ⸰` | In none of the fonts |
| Banned | `☘` and any glyph with an emoji form | Width and color vary by terminal |
| Banned | `█ ▀ ▄ ░ ■`, heavy rules | The old heavy block look |

### Artwork

- [The brand exporter](assets/src/build_brand.py) draws the logo from the palette.
- The fern is the letter f of the name: a curl for the hook, a pair of leaves for the crossbar. Never set another f beside it.
