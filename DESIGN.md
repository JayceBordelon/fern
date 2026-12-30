# Heldout design

Read this before changing anything drawn: the app, the website, the docs, the command line or the artwork.

One dark surface like a terminal, divided by space and thin square lines. No gradients, glow or cards.

## Theme

- [The theme](desktop/app/src/tokens.css) gives every color, type size, space, corner and sign one name and says what each is for. Use its names, never a color of your own.
- `site/tokens.css` is a copy of it for the website, the docs, their diagrams and the animation. A test compares the two.
- Dark is the default, also where the system is light. The app and the docs offer a light choice.
- Blue is for the main action, links, the focus and whatever needs the user. Red, yellow and green each stand for one state of an agent.
- Geist is for reading and for controls. Geist Mono is for what a terminal would print: agents, commands, files and output.
- In a diff, green and red are the ground of the lines that came and went, each beside its + or −.
- In a contrast theme, every name leads to a color of the system.

## Agents

Agents stand in a tree, and so do the tasks in the diagrams. The first line of an agent has its sign, its name and the word for its state. The second one begins with its model and says what it runs right now, in quiet text. In a narrow panel what it runs is cut first, then the name. The model and the word stay whole.

The panel shows only what goes on or needs the user. What is over moves into the chat as a line. In the panel, whoever needs the user stands first, then who failed, who works, who is queued and who is done.

| State | Sign | Word |
|---|---|---|
| Queued | Empty circle | Quiet |
| Working | Circle that fills up with the progress, empty as long as nobody knows it. A gap goes around it | None in the panel, because the sign and the line below say it |
| Waits for others | The same circle, closed and quiet | None in the panel, because the line below says it |
| Waits for its check | None. All of them share one line, such as `3 to check` | Quiet |
| Finished | Check mark in green | Quiet |
| Sent back | Arrow to the left in yellow | Yellow |
| Failed | Cross in red | Red and bold |
| Needs you | Question mark in blue | Bold on a blue ground, the strongest of all |

- Any other word always stands beside the sign, so nobody has to know the color.
- A connector on the right leads from each agent to the one that waits for it.
- A message is a small square that rides on the lines from the sender to the recipient.
- Only work moves without end: the gap in its circle, or in the arrow of work that was sent back. It says nothing about the progress and stops with the work. All gaps move in the same step.
- What an agent does is printed a character at a time. A cursor follows it, blinks three times and goes. Each text stays for at least a second, so a quick series can be read.
- After a minute at the same step, the second line ends with how long it has been, such as `4m`. Without a known start there is no time.
- A line opens, closes or changes its place within a quarter of a second, together with its connectors.
- All of this goes in steps, as a terminal redraws its cells. Nothing eases, bounces, glows or shimmers.
- With reduced motion nothing moves, and nothing is missing. Whatever plays by itself has a button to pause it.

## Icons and logo

- Icons and signs come from the installed Phosphor package while a page is built. Never copy a drawing into the code.
- [The logo](brand/README.md) is 18 px high in the window and 27 px on the website. The website takes its tab icon and link preview from the same folder, and the app its icon. The sign-in pages carry a copy, which a test compares.

## Diagrams

- The docs diagrams are text in `docs-site/src/diagrams/`, one version for wide pages and one for phones. [The generator](docs-site/src/diagrams/build.mjs) draws them in dark and light. It holds each alt text and names the pages that differ.
- The How it works animation plays [one run](docs-site/src/architecture/flows.mjs) in the same tree.

## Command line

- Every color comes from [the palette](cli/assets/palette.json), in the names and the dark values of the app.
- [A test](cli/tests/contrast.rs) holds each tone to its contrast with a dark terminal: 6 to 1, 3.5 to 1 for dim text and 2 to 1 for the track of a bar.
- True color where the terminal supports it, else fixed 256-color entries.
- `NO_COLOR` turns color off, and `FORCE_COLOR` turns it on for redirected output.
- `HELDOUT_TRUECOLOR` (`1` or `0`) overrides detection from `COLORTERM`, `TERM_PROGRAM` and `TERM`.

### Plan usage bars

The [renderer](cli/src/commands.rs) measures display cells, wide characters included, so percentages stay readable in narrow terminals.

- `⠶` fills a cell, `⠖` half a cell, and `⠒` in the track tone is the rest.
- Any use shows a step. The last step stays open until 100%.

| Used | Tone |
|---|---|
| Below 60% | accent |
| 60% to 74% | secondary |
| 75% to 89% | warning |
| 90% and up | failed |

### Glyphs

Checked against Geist Mono, Menlo and Apple Symbols. Ghostty draws box drawing and braille itself, one cell each.

| Tier | Glyphs | Rule |
|---|---|---|
| Safe | ASCII, `─ │ ├ └ ┬ ┴ ╶ ╭ ╮ ╰ ╯ ╱ ╲`, `▎`, all braille, `· • °` | Use freely. Box drawing joins rows, so use it only for joined lines |
| Low risk | `✓ ✗ ↑ ↓`, other one-cell Menlo glyphs | Marks only |
| Banned | `⁂ ※ ⁘ ∴ ⁖ ⁙ ⋮ ⌇ ⟲ ⟳ ∿ ‿ ⁕ ⅄` | Apple Symbols only, spills into the next cell |
| Banned | `꩜ ൭ ᘓ ꓷ ୧ ⸙ ⸝ ⸜ ⸸ ⸰` | In none of the fonts |
| Banned | Any glyph with an emoji form | Width and color vary by terminal |
| Banned | `█ ▀ ▄ ░ ■`, heavy rules | The old heavy block look |
