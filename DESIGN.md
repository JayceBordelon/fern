# Fern design: Fiddlehead

## Garden

The Garden uses the full width of its terminal pane. Alone, the green gardener tends a fern that grows as the driver's context fills. During a run, each agent has a named row and a specialist portrait. A user should be able to identify the worker, its job, the state of its work and any full access without opening an inspector.

## Tokens

All colors live in `cli/assets/palette.json`. Nothing else spells a color.

| Token | Hex | 256 | Use |
| --- | --- | --- | --- |
| frond | `#7BD88F` | 114 | The primary: coil, the big gardener and the small one `⢞⡳`, front fronds, plan bars, the driver's family mark. |
| sprout | `#B8F2C2` | 157 | The sparkle of a milestone just reached. New growth, every gardener's head sprout (the tiny friends' aside), water, dew and fireflies in the garden. |
| moss | `#2F6B3F` | 65 | Still to grow: the plan bars' track and the empty segments of a friend's track. The garden's ground, the mound and back fronds. |
| crozier | `#C8A66B` | 179 | The big fern's curled fiddleheads and plan usage from 75% to 89%. |
| straw | `#A68B62` | 137 | Only the big fern crisping as the context window fills, and its leaflets that fall then. A duller, darker tan than crozier, 6:1 on the background. Never text, a mark or a count. |
| ash | `#8B8F88` | 245 | Only the big fern dried out near a full context window, and its clippings at a pruning. A grey with a breath of green, between dim and secondary, 5.9:1 on the background (its 256 grey 5.6:1). Never text, a mark or a count. |
| buddy | `#F2924C` | 208 | Only the garden's pod and the orange buddy that pops out of it. A warm orange, 8.3:1 on the background, hue 25 (crozier is a duller 38, ember a red 355). Never text, a mark or a count. |
| background | `#090E13` | 233 | The ground of Fern's web pages and README art. The garden paints no ground. |
| text | `#C5C9C7` | 251 | The pane's name and its section headings. |
| secondary | `#A4A7A4` | 248 | Tasks, counts, plan names, the gardener's tools, the moon. |
| dim | `#6F7472` | 243 | Models, state words, hints, the bottom line, the `+n` of friends out of view. Stones, stars, dried tips and the swept heap in the garden. |
| line | `#1F262D` | 235 | The rule under the pane header and the selected row's tint. |
| ember | `#E06C75` | 167 | Failures, `wilted`, plan usage from 90%, incompatible plan data and a worker's `! full` access mark. |

#### The crew

A friend for each running agent, eight colors in all, named for garden flowers. Each friend and its track are drawn in its own color and nothing else is. They are the only blue and yellow Fern draws, and only on the crew. The first friends on screen take the first colors, which are the furthest apart.

| Token | Hex | 256 | Hue |
| --- | --- | --- | --- |
| chicory | `#56BFF5` | 74 | sky blue |
| foxglove | `#F59AD0` | 218 | pink |
| buttercup | `#E8D45A` | 185 | yellow |
| violet | `#A582F5` | 141 | violet |
| dewdrop | `#3FD6C0` | 80 | aqua |
| fuchsia | `#EA5FD2` | 170 | magenta |
| snowdrop | `#ECE6D6` | 254 | warm white (a grey in 256 color) |
| cornflower | `#6F9CF7` | 69 | blue |

- Each is at least 6:1 on the background, and its 256 color at least 5.5:1.
- They read apart: at least 13 apart from each other (CIEDE2000) in true color and in 256 color, 20 apart among the first four, and at least 14 from frond, sprout, buddy, ember and crozier. `cli/tests/contrast.rs` checks all of it.
- Launch order sets the color. The palette repeats every eight workers. Agent identifiers distinguish workers of the same specialty.

- Every token is an exact color, never one the terminal's own palette can change.
- True color draws the hex. Otherwise the fixed 256 color: same hue within 20 degrees for a colored token, nearest grey for a neutral.
- No blue and no yellow, save the crew's colors. Blue means hue 180 to 260 with saturation and lightness both 25% or more.
- True color is detected at start from `COLORTERM` (`truecolor`, `24bit`), `TERM_PROGRAM` (Ghostty, iTerm, WezTerm, VS Code, kitty, Alacritty, Warp) and `TERM` (`truecolor`, `24bit`, `direct`, `ghostty`, `kitty`). `FERN_TRUECOLOR=1` or `0` forces it.

## Glyph tiers

Checked against Geist Mono, Menlo and Apple Symbols. Ghostty draws box drawing and braille itself, one cell each.

| Tier | Glyphs | Rule |
| --- | --- | --- |
| Safe | ASCII, `─ │ ├ └ ┬ ┴ ╶ ╭ ╮ ╰ ╯ ╱ ╲`, `▎`, all braille, `· • °` | Use freely. Box drawing joins rows above and below, so use it only where a joined line is meant. |
| Low risk | `✓ ✗ ↑ ↓`, other one-cell Menlo glyphs | Marks only. |
| Banned | `⁂ ※ ⁘ ∴ ⁖ ⁙ ⋮ ⌇ ⟲ ⟳ ∿ ‿ ⁕ ⅄` | Apple Symbols only, spills into the next cell. |
| Banned | `꩜ ൭ ᘓ ꓷ ୧ ⸙ ⸝ ⸜ ⸸ ⸰` | In none of the fonts. |
| Banned | `☘` and any glyph with an emoji form | Width and color vary by terminal. |
| Banned | `█ ▀ ▄ ░ ■`, heavy rules | The old heavy block look. |

## Glyphs

| Glyph | Name | Where and color |
| --- | --- | --- |
| `⠈ ⠘ ⠸ ⢸ ⣸ ⣼ ⣾ ⣿ ⣷ ⣧ ⣇ ⡇ ⠇ ⠃` | coil | Winds up then unwinds: a working friend's badge mark, and the CLI's wait spinner in frond. |
| `⢞⡳` | gardener | Two cells: the garden's big gardener shrunk to four dots by four, a two dot sprout on top, a round head, two eyes low and close, two feet. The pane header, in frond. The smallest panes keep text and state. |
| `─` | rule | Header rule and speech bubbles. |
| `⠶⠖⠒` | bar | Fill `⠶` (a half `⠖`) on a moss rachis `⠒`, two steps a cell. A plan bar stretches to the width left in its column, and the table drops bars when one would be under 3 cells. |
| `▎` | selection | Left marker on every line of the selected row. The background tint uses line. |
| `3/5 ⠶⠶⠶⠒⠒` | progress | Use the worker color for completed portions and moss for the remainder. Only show reported counts. |
| `! full` | full access | Ember in the worker row and in the aggregate. Keep this label ahead of optional metadata. |

## The garden: the big gardener

The garden uses the artwork and clock in `cli/src/garden/scene.rs`. The viewer chooses the largest scene that fits, from 16 × 7 to 58 × 26. Center the idle scene vertically and carry the ground to the pane edges. The [artwork notes](cli/assets/README.md) explain the row format.

- Draw braille at two dots across and four down per cell. Keep the round gardener, sprout, eyes, tools and feet legible against the fern. The largest poses have a 20-dot body and the smallest have a 10-dot body.
- The gardener tends a fern on a mossy mound beneath a crescent moon. The header or footer shows the reported context percentage. Growth uses 21 poses from a shrub at zero to the tallest fern at full. Step toward new readings every 500 ms. At 75% the fern starts to wilt. At 95% the fronds have dried to ash.
- A compaction, a Claude Code clear event or a Codex fill drop of more than 40% interrupts the action. Show the shears at the old height and return to the latest reading. Under reduced motion the new growth appears immediately.
- Start with a quiet watering pose. After a rest choose another action without repeating the previous one. The gardener waters, prunes, mists, reads, looks around, hums, sits, watches rain, unrolls a crozier, follows a firefly, pours and sips tea, stargazes, strolls, trims, pats the soil, stretches and sweeps up fallen leaves.
- After six minutes a buddy can appear once in the current run, when the fern is at least half grown, below 75% and the scene has room for a pod.
- Keep motion at or below eight frames per second. Rest on a held frame between actions. Under reduced motion show the gardener and fern at rest.

## Crew list

Layout lives in `cli/src/garden/roster.rs`. The terminal reports the pane size. No fixed outer canvas or terminal font size is assumed.

- One header shows the name and reported context. The summary counts the crew by state, including offscreen failures. Range and full access warnings stay visible in a crowded pane.
- Keep launch order across resumes. Divide the usable rows between workers. Use a scrolling window when space runs short. Keyboard, wheel and click select a worker by identity. Never move selection for speech.
- Give portraits about a quarter of the width. Use the remaining columns for name and state, task, current milestone, reported count and track. The selected worker shows the exact model when there is room. The inspector holds longer text and identifiers.
- Prefer the task and state over extra art in a narrow pane. Clip by display cells and sanitize all untrusted text. Keep the run ID out of the main view. Plan usage has its own page.
- `cli/src/garden/portraits.rs` draws the same sprout with different jobs. Use a recognizable silhouette, one tool and a specific action. Brighten the face and keep the eyes distinct. Static poses must communicate state without motion or color.
- Working animates the task. Waiting lowers the tool and pauses. Done celebrates once. Failed holds a warning. Completed workers stay available in the run. Never infer waiting from inactivity.
- Active sprites advance every 160 ms. End poses settle by the sixth tick. `FERN_REDUCED_MOTION=1` holds a static pose while labels still update. Wake for speech expiry even while still.
- One short message belongs to a single worker for four seconds. Draw it over the portrait or inline when space is scarce. Replace only that worker's line. Never reflow the list around a message.

## Artwork

The README's miniature scene uses the original `art` exporter. Its station layout, old life-stage names and ground animation are specific to the illustration. Live and replay views use the crew list.
