# Fern design: Fiddlehead

Everything alive is a fiddlehead uncurling. An agent's milestones grow a frond, tended at its tip by a small green gardener. A finished agent is a frond, a failed one wilts. The transcript and the Agents pane share one set of tokens, glyphs, words and motion.

## Tokens

All colors live in `fern/hooks/tokens.ts`. Nothing else spells a color, and `fern/tests/colors.test.tsx` fails on any color that is not a token.

| Token | Hex | 256 | Use |
| --- | --- | --- | --- |
| frond | `#7BD88F` | 114 | The primary: coil, frond bar, both gardeners, front fronds, context bar, agent dots, tool labels, the Claude name, transcript leaves. |
| sprout | `#B8F2C2` | 157 | Just finished: frond count, turn end line, the `you` label and gutter, a frond bar's newest segment. New growth, the gardener's head sprout, water, dew and fireflies in the garden. |
| moss | `#2F6B3F` | 65 | Still to grow: bare rachis `⠒`, the context bar's track. The garden's ground, mound and back fronds. |
| crozier | `#C8A66B` | 179 | Only curled fiddleheads (the garden's and the one ahead of a frond bar's tip) and a context bar nearing full. Never text, a mark or a count. |
| buddy | `#F2924C` | 208 | Only the garden's pod and the orange buddy that pops out of it. A warm orange, 8.3:1 on the background, hue 25 (crozier is a duller 38, ember a red 355). Never text, a mark or a count. |
| clearing | `#142A20` | 234 | The ground under the person's own messages. |
| background | `#090E13` | 233 | Fern paints no ground. The theme uses it for inverse text. |
| text | `#C5C9C7` | 251 | A running agent's type, the user's words. |
| secondary | `#A4A7A4` | 248 | Arguments, tasks, counts, finished agents, the gardener's tools, the moon. |
| dim | `#6F7472` | 243 | Models, clocks, tree stems, state words, hints. Stones, stars and dried fronds in the garden. |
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
| `⢞⡳` | gardener | Two cells: the garden's big gardener shrunk to four dots by four, a two dot sprout on top, a round head, two eyes low and close, two feet. Pane header, bar tip, curled (waiting) agent, Claude mark, agent calls, a turn waiting on agents. Frond. |
| `⠽` | curl | The crozier just ahead of a bar's tip, unrolling `⠽ ⠵ ⠔ ⠒` on a milestone. Crozier. |
| `🌿` | frond | Finished agent, open bar tip, turn end, finished toast. |
| `✗` | wilted | Failed agent or tool call. Ember. |
| `│ └` | tree | Under a running agent, one stem per detail row, a corner for the last. Dim. |
| `↑ ↓` | cue | Running agents scrolled out of view, in the mark column. Frond, its words secondary. |
| `├⠔ ├⠢` | leaves | Tool calls, alternating sides. Frond, ember on failure. Middle two dot rows only. |
| `├⢞⡳` | growing call | An agent call. `├` and the gardener frond, the label one cell shorter so the argument stays in line, coil at row end while it runs. |
| `╰─🌿` | turn end | Then a closing word. `╰─` sprout. `╰─⢞⡳` while waiting on agents. |
| `▎ you` | you | Sprout gutter on every line, `you` bold sprout, the block on clearing. |
| `⢞⡳ claude` | claude | The gardener and `claude` bold frond, model name dim (`Opus 5.5`), no clearing. |
| `─` | rule | Under the pane header only. Line. |
| `⠶⠖⠒` | context bar | Fill `⠶` (a half `⠖`) on a moss rachis `⠒`, two steps a cell. |
| `•` | agent dot | One per unfurling agent, up to 6, then a dim `+n`. Frond. |

### Empty pane: the gardener

With nothing running the pane is a garden (`fern/hooks/garden.ts`): the gardener tends a big braille fern on a mossy mound, under a crescent moon.

- It fills every row and column under the header and grows with the pane. The idle phrase sits on the bottom row amid the soil. Under 16 by 7 cells the phrase stands alone, centered. The header is never cut.
- Full braille resolution, 2 by 4 dots a cell. A cell shows the topmost layer's dots in its color, and the gardener, its tools and anything moving hide the plant in their cells and one dot around, so they always read in front.
- The gardener is the tip gardener `⢞⡳` grown up, frond: a round body that is mostly head, two eyes low and close (they blink, squint happily, droop sleepily, close to nap or sip and look toward what it watches), a sprout on top in sprout that bobs and trails as it walks, stubby legs with a four frame walk and a bob, and arms drawn from the shoulder to whatever the hand holds. From 30 by 20 cells it is 20 dots wide and 26 tall, below that the 10 dot one does the same things.
- The fern: nine fronds from one crown plus five that grow in, back fronds moss, front fronds frond with new growth in sprout, pinnae alternating and shortening to the tip, two low fronds arching out near the ground. Narrow panes stand the fronds up rather than squash them. A young fiddlehead (crozier curl, sprout stem) unrolls in stages into a new frond, and two croziers stay curled by the crown.
- The world: a moss ground line with tufts, specks of soil, a stone and pebbles, seedlings it planted, stars and the moon in dim and secondary.
- Behaviors, picked at random after each rest, never the same twice in a row: stroll, look around, trim (walks over with shears, raises them, snips twice, the cut frond tumbles down turning and lies a while, a dried tip in dim is trimmed first), water (a stream from the tipped can arcs down and splashes, then cut fronds regrow in sprout, the fiddlehead unrolls a stage, a new frond opens or the fern perks up), mist (three puffs, dew beads on the pinnae, the fronds shiver), unroll (rolls the young fiddlehead's curl open a notch with both hands, as the tip gardener does), sit and nap (a small sprout `z` rises), stretch, a firefly (wanders in glowing, its eyes follow, it hovers over the head sprout, drifts off), pat the soil (kneels, puffs of soil, a seedling comes up), a light shower (it looks up and holds out a hand, the fern sways and perks, dew stays), a falling leaf (it lies where it lands), tea (kneels, sets a little teapot down, steam curls up from it in dim, sets a cup beside it and pours a thin sprout stream), a sip (sits by the full cup, lifts it to its lips with its eyes shut happily, steam rising, two or three times, then sets it down empty), reading (sits under the fern with a tiny book in its lap, eyes down, turning pages), sweeping (a little broom pushes fallen leaflets along with puffs of dust into a dry heap), humming (eyes shut, swaying and tapping a foot, sprout notes drifting up) and stargazing (only under the moon: sits and gazes up, a shooting star streaks by and it points after it).
- The pod, once a session: after six minutes of the garden on screen a small round pod (buddy) may set on a front frond, over the gardener's head where it hangs most in the clear. It swells a stage now and then over several behaviors and wobbles in some rests, and the gardener sometimes walks under it and looks up, smiling (peek). Ripe, it plays next: the gardener steps aside, the pod swings harder, drops, squashes, bounces and cracks open with sprout sparkles, and out pops a buddy, the gardener's own sprite dot for dot in buddy. It blinks and looks around, the gardener jumps and they wave, walk together and hug (a sprout heart rises over them), then the buddy waves bye-bye and walks off the far edge, glancing back once, the gardener waving after it. It never comes back that session.
- Props stay on the ground between behaviors: the teapot and the cup (secondary), fallen leaflets (frond) and the swept heap (dim). Tea waits, the cup full, until a sip, which is picked often while it waits. The empty set and the heap are cleared away a few behaviors later.
- Pacing: up to 8 frames a second while something happens, then rests of 6 to 12 seconds with one blink, so the pane is still well over half the time.
- It plays only while the pane is shown, no agent is listed and motion is allowed, and stops the moment an agent starts. Time on screen counts only while it plays. Under reduced motion it holds one still frame: the gardener alone beside its fern, so no pod ever sets.
- The still scene is worked out once per pane size and fern state, the gardener's poses once each, so a frame copies the still scene and stamps only what moves.

### Frond bar

An agent with milestones grows a frond across two rows under its task.

```
 │   ⠀⡠⠀⠀⡠⠀⠀⡀⠀⠀⡀⠀⠀⡀⠀⠀⡀⠀⠀⠀
 │  ⠒⠚⠒⢖⠚⠒⢖⠚⠒⢖⠚⠒⢖⠚⠒⢖⠚⠒⠖⠚⠒⢞⡳⠽⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒ 3/5
```

- The rachis runs on the lower row's second dot row, level with the tip and count.
- Pinnae angle toward the tip, alternating above and below every three dots, three dots long at the base, one at the tip.
- Length is the share of milestones reached. The gardener `⢞⡳` (frond) at the growing end, a curled crozier `⠽` (crozier) just ahead, bare rachis `⠒` (moss) beyond.
- While the agent unfurls the gardener walks in place against the curl, its feet trading places every two coil steps (`⡞⡳ ⡞⡳ ⢞⢳ ⢞⢳`). Only its feet move.
- A milestone unrolls the curl one notch a coil step (`⠽ ⠵ ⠔ ⠒`), then the gardener stands on the new share with a fresh curl ahead, and the new segment is sprout for two seconds before it settles to frond. The count changes at once.
- Curled, under reduced motion, and in the one row frond, it stands still with the curl tight.
- Stem start moss, frond frond, count secondary.
- On the last milestone the curl unrolls, then the gardener gives way to an open `🌿`, two cells like it.
- With none reached the upper row is empty and the lower row is the gardener and its curl on bare rachis.
- The bar's width never changes: the curl takes the first bare cell.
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
- The coil moves one glyph per step, 10 steps a second, shared by every coil on screen. The bar's gardener and its curl ride the same step.
- One timer drives the coils and clocks, writes only when a glyph changes, and stops when no turn or agent runs.
- The empty pane's gardener has its own timer: it wakes only when its scene changes, at most 8 times a second, and stops while the pane is hidden or an agent is listed.
- The pane redraws at 10 a second while an agent runs, never while still. Clocks tick once a second.
- Under reduced motion the coil holds at `⣸` and both gardeners stand still.

## Layout

- Pane: one cell gutter, a two cell mark column and a space, text to one cell before the edge. A one cell mark gets two spaces so names align. Asks for 44 columns, fits 24 and up.
- Header: `⢞⡳ fern` left, life-stage counts right, then a rule.
- Running agents first, as trees: head row (coil, type, model, word, clock), task, the two frond bar rows, current milestone or step.
- Finished agents follow, newest first, one row each, word before clock.

### When the pane is full

The pane never draws past its rows, and nothing leaves it unsaid. It takes the first step that fits:

1. Two lanes of trees side by side, the first agents on the left. Each lane is half the pane, so a head row keeps its type and clock and drops the word, and the model unless it fits whole. Only where a lane gets 22 cells.
2. The finished agents fold into one row: `🌿 5 frond · ✗ 1 wilted`, in the header's words and tones.
3. One stack again, the most finished trees folding to one row each until it fits, so the agents with most still to grow keep their trees: `⣇  reviewer  Task numbe… ⠒⠚⢞⡳⠽⠒ 1/4  07:00`. The one row frond is the bar's lower row, its gardener standing still before a tight curl. It goes before the task when the row is short.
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
