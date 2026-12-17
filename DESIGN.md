# Fern design: Fiddlehead

Everything alive is a fiddlehead uncurling. An agent's milestones grow a frond, tended at its tip by a small green gardener. A finished agent is a frond, a failed one wilts. The transcript and the Agents pane share one set of tokens, glyphs, words and motion.

## Tokens

All colors live in `fern/hooks/tokens.ts`. Nothing else spells a color, and `fern/tests/colors.test.tsx` fails on any color that is not a token.

| Token | Hex | 256 | Use |
| --- | --- | --- | --- |
| frond | `#7BD88F` | 114 | The primary: coil, frond bar, the gardener, context bar, agent dots, tool labels, the Claude name, transcript leaves. |
| sprout | `#B8F2C2` | 157 | Just finished: frond count, turn end line, the `you` label and gutter. New leaflets and water drops in the garden. |
| moss | `#2F6B3F` | 65 | Still to grow: bare rachis `⠒`, the context bar's track, the ground in the empty pane. |
| crozier | `#C8A66B` | 179 | Only the curled tips of the empty pane's fern and a context bar nearing full. Never text, a mark or a count. |
| clearing | `#142A20` | 234 | The ground under the person's own messages. |
| background | `#090E13` | 233 | Fern paints no ground. The theme uses it for inverse text. |
| text | `#C5C9C7` | 251 | A running agent's type, the user's words. |
| secondary | `#A4A7A4` | 248 | Arguments, tasks, counts, finished agents, the gardener's shears and can. |
| dim | `#6F7472` | 243 | Models, clocks, tree stems, state words, hints. |
| line | `#1F262D` | 235 | The rule under the pane header. |
| ember | `#E06C75` | 167 | Failures only: `✗`, wilted words, a failed tool row, a context bar nearly out. |

- Every token is an exact color. Fern never draws with a theme key, so a daltonized theme cannot turn it blue.
- True color draws the hex. Otherwise the fixed 256 color: same hue within 20 degrees for a colored token, nearest grey for a neutral.
- No blue and no yellow. Blue means hue 180 to 260 with saturation and lightness both 25% or more.
- True color is detected at session start (and on first draw) from `COLORTERM` (`truecolor`, `24bit`), `TERM_PROGRAM` (Ghostty, iTerm, WezTerm, VS Code, kitty, Alacritty, Warp) and `TERM` (`direct`, `ghostty`, `kitty`). `FERN_TRUECOLOR=1` or `0` forces it.

## Theme

`fern/themes/fern.json` paints Claude Code's own interface in the same tokens. It is generated from `fern/hooks/theme.ts`: run `bun fern/scripts/theme.ts` after changing either.

- Name: `custom:fern:fern`. Fern hands it to every settings reader unless the person picked a custom theme of their own.
- Base `dark`. Fern overrides all 72 color keys, so no base color shows through.
- No key is blue. Every key whose default is blue or purple maps to a green or a neutral.
- Diffs and message grounds use tints (a token mixed toward the background):

| Tint | Hex | Used for |
| --- | --- | --- |
| mossDeep | `#1C3C29` | added lines, hovered message ground, the prompt's rules |
| mossDeeper | `#142A20` | dimmed added lines, message grounds (the clearing) |
| mossDeepest | `#0F1C1A` | memory, bash and sidebar grounds |
| emberDeep | `#4A2A30` | removed words |
| emberDeeper | `#342127` | removed lines |
| emberDeepest | `#291C22` | dimmed removed lines |

## Glyph tiers

Checked against Geist Mono, Menlo and Apple Symbols. Ghostty draws box drawing and braille itself, one cell each.

| Tier | Glyphs | Rule |
| --- | --- | --- |
| Safe | ASCII, `─ │ ├ └ ┬ ┴ ╶ ╭ ╮ ╰ ╯ ╱ ╲`, `▎`, all braille, `· • °` | Use freely. Box drawing joins rows above and below, so use it only where a joined line is meant. |
| Low risk | `✓ ✗ ↑ ↓`, other one-cell Menlo glyphs | Marks only. |
| One emoji | `🌿` | Always two cells, drawn with no token color. Every place it appears reserves two cells. |
| Banned | `⁂ ※ ⁘ ∴ ⁖ ⁙ ⋮ ⌇ ⟲ ⟳ ∿ ‿ ⁕ ⅄` | Apple Symbols only, spills into the next cell. |
| Banned | `꩜ ൭ ᘓ ꓷ ୧ ⸙ ⸝ ⸜ ⸸ ⸰` | In none of the fonts. |
| Banned | `☘` and any glyph with an emoji form | Width and color vary by terminal. |
| Banned | `█ ▀ ▄ ░ ■`, heavy rules | The old heavy block look. |

## Glyphs

| Glyph | Name | Where and color |
| --- | --- | --- |
| `⠈ ⠘ ⠸ ⢸ ⣸ ⣼ ⣾ ⣿ ⣷ ⣧ ⣇ ⡇ ⠇ ⠃` | coil | The spinner, winds up then unwinds. Frond. |
| `⣸` | still coil | The spinner under reduced motion. Frond. |
| `⡮⢵` | gardener | Two cells. Pane header, bar tip, curled (waiting) agent, Claude mark, agent calls, a turn waiting on agents. Frond. |
| `🌿` | frond | Finished agent, open bar tip, turn end, finished toast. |
| `✗` | wilted | Failed agent or tool call. Ember. |
| `│ └` | tree | Under a running agent, one stem per detail row, a corner for the last. Dim. |
| `↑ ↓` | cue | Running agents scrolled out of view, in the mark column. Frond, its words secondary. |
| `├⠔ ├⠢` | leaves | Tool calls, alternating sides. Frond, ember on failure. Middle two dot rows only. |
| `├⡮⢵` | growing call | An agent call. `├` and the gardener frond, the label one cell shorter so the argument stays in line, coil at row end while it runs. |
| `╰─🌿` | turn end | Then a closing word. `╰─` sprout. `╰─⡮⢵` while waiting on agents. |
| `▎ you` | you | Sprout gutter on every line, `you` bold sprout, the block on clearing. |
| `⡮⢵ claude` | claude | The gardener and `claude` bold frond, model name dim (`Opus 5.5`), no clearing. |
| `─` | rule | Under the pane header only. Line. |
| `⠶⠖⠒` | context bar | Fill `⠶` (a half `⠖`) on a moss rachis `⠒`, two steps a cell. |
| `•` | agent dot | One per unfurling agent, up to 6, then a dim `+n`. Frond. |

### Empty pane: the gardener

With nothing running the pane draws a garden: a small green gardener tending a braille fern (`fern/hooks/garden.ts`). An idle phrase sits one row under it.

- The gardener: a round body with a sprout on its head, two tall eyes, stubby arms and four legs, 12 by 12 braille dots, all frond. Plant dots next to it are cleared so it always reads in front. Its tools are secondary, water drops sprout.
- The fern: five fronds from one base, pinnae alternating and shortening toward each tip, frond with sprout leaflets near the tips, crozier curls at the tips and on a young fiddlehead beside the base, moss ground along the bottom.
- The scene grows with the pane up to 40 by 18 cells, no taller than 0.55 of its width, and is never under 16 by 6. Too small for that: the caption alone. The header is never cut.
- Drawing and caption are one block, centered both ways under the header. The fern always reaches the scene's top row and the ground fills its bottom row, so the block never moves while the gardener does.
- Behaviors, picked at random after each rest, never the same twice in a row: stroll to a spot (one dot a frame, facing the way it goes, legs taking turns), look around, sit and nap, trim a low pinna (shears snip twice, the cut leaf falls and lies a while), water the base (drops fall from the can, then cut pinnae regrow in sprout, the fiddlehead uncurls a stage, or the whole fern perks up).
- Pacing: one frame every 250 ms at most, rests of 3 to 8 seconds with a blink, so the pane is still most of the time.
- It plays only while the pane is shown, no agent is listed and motion is allowed. It stops the moment an agent starts. Under reduced motion it holds one still frame: the gardener standing beside its fern.

### Frond bar

An agent with milestones grows a frond across two rows under its task.

```
 │   ⠀⡠⠀⠀⡠⠀⠀⡀⠀⠀⡀⠀⠀⡀⠀⠀⠀⠀⠀  ⠠
 │  ⠒⠚⠒⢖⠚⠒⢖⠚⠒⢖⠚⠒⢖⠚⠒⢖⠚⠒⠖⠚⡮⢵⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒ 3/5
```

- The rachis runs on the lower row's second dot row, level with the tip and count.
- Pinnae angle toward the tip, alternating above and below every three dots, three dots long at the base, one at the tip.
- Length is the share of milestones reached. The gardener `⡮⢵` (frond) at the growing end, bare rachis `⠒` (moss) ahead.
- While the agent unfurls the gardener waters once a coil turn: it leans in (`⡮⡵`), a sprout drop falls one dot a step through the cell above the rachis ahead (`⠈ ⠐ ⠠ ⢀`), lands on it (`⠚`), and the rest of the turn is still. Curled, or under reduced motion, it stands still with no drop.
- Stem start moss, frond frond, count secondary.
- On the last milestone the bare rachis goes and the gardener gives way to an open `🌿`, two cells like it.
- With none reached the upper row is empty and the lower row is the gardener on bare rachis.
- A milestone moves the tip in one frame. Nothing grows over time.
- No frond bar for an agent without milestones.

## Words

The pane header uses plain words: `unfurling` (running), `curled` (waiting), `frond` (done), `wilted` (failed), `dormant` (nothing running). Everywhere else Fern uses its voice.

### Voice

- Fern, forest, garden and botany. A bit absurd, always kind. A failure is a garden mishap, never blame.
- Lowercase and short. Hyphens are fine, other punctuation is not.
- Original. Never anyone else's spinner words.

### Sets

All in `fern/hooks/words.ts`. Caps are in terminal cells. `fern/tests/words.test.tsx` enforces the minimum size, the cap, lowercase, no duplicates, no banned glyphs, no dashes or semicolons.

| Set | Min size | Cap | Where |
| --- | --- | --- | --- |
| working | 200 | 20 | the band while a turn runs |
| agent | 80 | 15 | a running agent's row |
| done | 60 | 15 | a finished agent's row and toast |
| failed | 40 | 15 | a failed agent's row and toast (ember) |
| idle | 40 | 22 | the band and the empty pane caption |
| turn end | 40 | 22 | after `╰─🌿` |

### Rotation

- Each set is a per-session seeded shuffle bag. Every word comes out once before any repeats, and a new round never starts with the last word.
- The turn's word changes every 5 seconds, on a clock second the band already redraws. Under reduced motion it keeps its first word.
- An agent draws a word when it starts and keeps it. When it ends it draws once from done or failed and keeps that. The word is stored with the agent, so a reload keeps it.
- A turn's closing line is drawn once per row.
- The idle phrases (band and empty pane) are drawn when a turn ends and kept until the next one ends.

### Placement

- A new word never moves anything. The band pads its working word and idle phrase to their caps.
- A pane row shows its word only if it fits beside the name. Otherwise it drops the word, or falls back to the plain word.
- Toasts end with the agent's word: `🌿 implementer · opus unfurled in 01:04 · frond and proud`.

## Type and case

- Labels are short and lowercase.
- The main model uses its known name: `claude-opus-5-5[1m]` is `Opus 5.5`. An agent's model is its lowercase family (`opus`).
- User text, paths, commands and agent tasks keep their own case.
- Clocks are fixed width `mm:ss`.
- A row never wraps. Overflow ends in `…`, keeping one space before the right column.

## Motion

- Everything appears and disappears in one frame. No fades, eases, glows, sweeps or color ramps.
- The coil moves one glyph per step, 10 steps a second, shared by every coil on screen. The bar's gardener rides the same step.
- One timer drives the coils and clocks, writes only when a glyph changes, and stops when no turn or agent runs.
- The empty pane's gardener has its own slow timer: it wakes only when its scene changes, at most 4 times a second, and stops while the pane is hidden or an agent is listed.
- The pane redraws at 10 a second while an agent runs, never while still. Clocks tick once a second.
- Under reduced motion the coil holds at `⣸` and both gardeners stand still.

## Layout

- Pane: one cell gutter, a two cell mark column and a space, text to one cell before the edge. A one cell mark gets two spaces so names align. Asks for 44 columns, fits 24 and up.
- Header: `⡮⢵ fern` left, life-stage counts right, then a rule.
- Running agents first, as trees: head row (coil, type, model, word, clock), task, the two frond bar rows, current milestone or step.
- Finished agents follow, newest first, one row each, word before clock.

### When the pane is full

The pane never draws past its rows, and nothing leaves it unsaid. It takes the first step that fits:

1. Two lanes of trees side by side, the first agents on the left. Each lane is half the pane, so a head row keeps its type and clock and drops the word, and the model unless it fits whole. Only where a lane gets 22 cells.
2. The finished agents fold into one row: `🌿 5 frond · ✗ 1 wilted`, in the header's words and tones.
3. One stack again, the most finished trees folding to one row each until it fits, so the agents with most still to grow keep their trees: `⣇  reviewer  Task numbe… ⠒⠚⡮⢵⠒⠒ 1/4  07:00`. The one row frond is the bar's lower row, its gardener standing still. It goes before the task when the row is short.
4. All rows, in a window the pane scrolls itself. A cue names what is out of view on each side, `↑ 2 more unfurling` on the top row, `↓ 3 more unfurling · 1 more curled` closing the list.

- The step follows from the board and the pane's size alone, so it changes only when an agent starts, ends or grows a row, and grows back the same way. A window left scrolled starts at the top once everything fits again.
- Rows never swap places: running agents stay in start order in every step.
- The header always counts every agent.
- Transcript: speaker mark at column 0, body at column 2, tool calls as leaves at column 2. Tool labels take a 10 cell column.
- The person's message: every row, `you` included, runs to the edge on the clearing, gutter `▎` at column 0, words pre-wrapped keeping their line breaks. Claude's replies stay on the plain ground. The ctrl+o view keeps the engine's rows.
- Nothing above the prompt. Any row there makes the engine draw a `[-]` to collapse it.
- The prompt: the engine draws its box, rules above and below and the `❯` caret. Fern can only color the rules, mossDeep, so they sit quiet.
- Band under the prompt, in the hint line's place, after the engine's permission mode label and its dot: folder, model (`Opus 5.5`), the context bar and its dim figure (`⠶⠶⠶⠶⠒⠒⠒⠒⠒⠒⠒⠒ 32%`) and agent dots on the left. Idle phrase, or coil, word and turn clock on the right. The bar updates after each turn and is hidden until the first one reports it.
- Context bar: 12 cells, frond below 70%, crozier from 70%, ember above 90%. Any fill shows a dot, only a full window fills the last.
- A narrow band drops the agent dots first, then shrinks the bar to 6 cells, then drops its figure, then the bar, then cuts the folder and model with `…`.
- The prompt spinner draws nothing itself. Only an engine message in the word's place (compacting, say) is drawn, dim and alone.
- The mode labels at the right of the footer are hidden. The permission mode label stays: the engine draws it whenever the hint line is hooked, and no hook reaches it.

## Do and don't

- Do let the fern carry information: the gardener at the tip is progress, the open frond is done.
- Do keep crozier on the curled tips and a filling context bar, ember on failures and a context bar nearly out, frond for alive and the gardener, sprout for just finished.
- Do keep the clearing and sprout gutter for the person's turns only.
- Do keep plain words in the pane header.
- Don't add a second accent or any color outside the tokens.
- Don't draw with a theme key name.
- Don't use a status line (Claude Code draws it as a warning). The band under the prompt carries what it would.
- Don't use a banned glyph.
- Don't stack box drawing on neighbouring rows unless they should join (`┬` over `┴` makes a box). Use braille for shapes that stay apart.
