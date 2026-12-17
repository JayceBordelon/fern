# Fern design: Fiddlehead

Everything alive is a fiddlehead uncurling. The Agents pane is one garden: the big green gardener tends his fern, and while subagents run he has a crew, a little gardener for each agent in its own color, each growing a small fern of its own as its agent reaches its milestones. A finished friend's fern is full and it waves goodbye, a wilted one sits a while by its drooping fern. The transcript and the Agents pane share one set of tokens, glyphs, words and motion.

## Tokens

All colors live in `fern/hooks/tokens.ts`. Nothing else spells a color, and `fern/tests/colors.test.tsx` fails on any color that is not a token.

| Token | Hex | 256 | Use |
| --- | --- | --- | --- |
| frond | `#7BD88F` | 114 | The primary: coil, the big gardener and the small one `⢞⡳`, front fronds, context bar, agent dots, tool labels, the Claude name, transcript leaves. |
| sprout | `#B8F2C2` | 157 | Just finished: frond count, turn end line, the `you` label and gutter. New growth, every gardener's head sprout (the tiny friends' aside), water, dew and fireflies in the garden. |
| moss | `#2F6B3F` | 65 | Still to grow: the context bar's track. The garden's ground, the beds' ground, the mound and back fronds. |
| crozier | `#C8A66B` | 179 | Only the big fern's curled fiddleheads and a context bar nearing full. Never text, a mark or a count. |
| buddy | `#F2924C` | 208 | Only the garden's pod and the orange buddy that pops out of it. A warm orange, 8.3:1 on the background, hue 25 (crozier is a duller 38, ember a red 355). Never text, a mark or a count. |
| clearing | `#142A20` | 234 | The ground under the person's own messages. |
| background | `#090E13` | 233 | Fern paints no ground. The theme uses it for inverse text. |
| text | `#C5C9C7` | 251 | The pane's name, the user's words. |
| secondary | `#A4A7A4` | 248 | Arguments, tasks, counts, the gardener's tools, the moon. |
| dim | `#6F7472` | 243 | Models, clocks, state words, hints, the `+n` of friends out of view. Stones, stars, dried fronds and a wilted friend's drooping fern in the garden. |
| line | `#1F262D` | 235 | The rule under the pane header. |
| ember | `#E06C75` | 167 | Failures only: `✗`, wilted words (a wilted friend's among them), a failed tool row, a context bar nearly out. |

#### The crew

A friend for each running agent, eight colors in all, named for garden flowers. Each friend, its fern and its words are drawn in its own color and nothing else is. They are the only blue and yellow Fern draws, and only in the Agents pane. The first friends on screen take the first colors, which are the furthest apart.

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
- They read apart: at least 13 apart from each other (CIEDE2000) in true color and in 256 color, 20 apart among the first four, and at least 14 from frond, sprout, buddy, ember and crozier. `fern/tests/crew.test.tsx` checks all of it.
- A friend keeps its color for its whole run, stored on its card, so a reload never repaints it. A new agent takes the first color no friend still in the garden holds.

- Every token is an exact color. Fern never draws with a theme key, so a daltonized theme cannot turn it blue.
- True color draws the hex. Otherwise the fixed 256 color: same hue within 20 degrees for a colored token, nearest grey for a neutral.
- No blue and no yellow, save the crew's colors in the Agents pane. Blue means hue 180 to 260 with saturation and lightness both 25% or more.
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
| `⢞⡳` | gardener | Two cells: the garden's big gardener shrunk to four dots by four, a two dot sprout on top, a round head, two eyes low and close, two feet. Pane header, Claude mark, agent calls, a turn waiting on agents. Frond. In a small pane each friend of the crew is drawn just like it, in its own color. |
| `🌿` | frond | Turn end, finished toast. |
| `✗` | wilted | Failed tool call, failed toast. Ember. |
| `├⠔ ├⠢` | leaves | Tool calls, alternating sides. Frond, ember on failure. Middle two dot rows only. |
| `├⢞⡳` | growing call | An agent call. `├` and the gardener frond, the label one cell shorter so the argument stays in line, coil at row end while it runs. |
| `╰─🌿` | turn end | Then a closing word. `╰─` sprout. `╰─⢞⡳` while waiting on agents. |
| `▎ you` | you | Sprout gutter on every line, `you` bold sprout, the block on clearing. |
| `⢞⡳ claude` | claude | The gardener and `claude` bold frond, model name dim (`Opus 5.5`), no clearing. |
| `─` | rule | Under the pane header only. Line. |
| `⠶⠖⠒` | context bar | Fill `⠶` (a half `⠖`) on a moss rachis `⠒`, two steps a cell. |
| `•` | agent dot | One per unfurling agent, up to 6, then a dim `+n`. Frond. |

### The garden: the big gardener

The pane is a garden (`fern/hooks/garden.ts`): the big gardener tends a big braille fern on a mossy mound, under a crescent moon. He is always there, with or without a crew.

- With nothing running it fills every row and column under the header and grows with the pane. The idle phrase sits on the bottom row amid the soil. Under 16 by 7 cells the phrase stands alone, centered. The header is never cut. While agents run it takes the rows above the crew's beds.
- Full braille resolution, 2 by 4 dots a cell. A cell shows the topmost layer's dots in its color, and the gardener, its tools and anything moving hide the plant in their cells and one dot around, so they always read in front.
- The gardener is the small gardener `⢞⡳` grown up, frond: a round body that is mostly head, two eyes low and close (they blink, squint happily, droop sleepily, close to nap or sip and look toward what it watches), a sprout on top in sprout that bobs and trails as it walks, stubby legs with a four frame walk and a bob, and arms drawn from the shoulder to whatever the hand holds. From 30 by 20 cells it is 20 dots wide and 26 tall, below that the 10 dot one does the same things.
- The fern: nine fronds from one crown plus five that grow in, back fronds moss, front fronds frond with new growth in sprout, pinnae alternating and shortening to the tip, two low fronds arching out near the ground. Narrow panes stand the fronds up rather than squash them. A young fiddlehead (crozier curl, sprout stem) unrolls in stages into a new frond, and two croziers stay curled by the crown.
- The world: a moss ground line with tufts, specks of soil, a stone and pebbles, seedlings it planted, stars and the moon in dim and secondary.
- Behaviors, picked at random after each rest, never the same twice in a row: stroll, look around, trim (walks over with shears, raises them, snips twice, the cut frond tumbles down turning and lies a while, a dried tip in dim is trimmed first), water (a stream from the tipped can arcs down and splashes, then cut fronds regrow in sprout, the fiddlehead unrolls a stage, a new frond opens or the fern perks up), mist (three puffs, dew beads on the pinnae, the fronds shiver), unroll (rolls the young fiddlehead's curl open a notch with both hands), sit and nap (a small sprout `z` rises), stretch, a firefly (wanders in glowing, its eyes follow, it hovers over the head sprout, drifts off), pat the soil (kneels, puffs of soil, a seedling comes up), a light shower (it looks up and holds out a hand, the fern sways and perks, dew stays), a falling leaf (it lies where it lands), tea (kneels, sets a little teapot down, steam curls up from it in dim, sets a cup beside it and pours a thin sprout stream), a sip (sits by the full cup, lifts it to its lips with its eyes shut happily, steam rising, two or three times, then sets it down empty), reading (sits under the fern with a tiny book in its lap, eyes down, turning pages), sweeping (a little broom pushes fallen leaflets along with puffs of dust into a dry heap), humming (eyes shut, swaying and tapping a foot, sprout notes drifting up) and stargazing (only under the moon: sits and gazes up, a shooting star streaks by and it points after it).
- The pod, once a session: after six minutes of the garden on screen a small round pod (buddy) may set on a front frond, over the gardener's head where it hangs most in the clear. It swells a stage now and then over several behaviors and wobbles in some rests, and the gardener sometimes walks under it and looks up, smiling (peek). Ripe, it plays next: the gardener steps aside, the pod swings harder, drops, squashes, bounces and cracks open with sprout sparkles, and out pops a buddy, the gardener's own sprite dot for dot in buddy. It blinks and looks around, the gardener jumps and they wave, walk together and hug (a sprout heart rises over them), then the buddy waves bye-bye and walks off the far edge, glancing back once, the gardener waving after it. It never comes back that session.
- Props stay on the ground between behaviors: the teapot and the cup (secondary), fallen leaflets (frond) and the swept heap (dim). Tea waits, the cup full, until a sip, which is picked often while it waits. The empty set and the heap are cleared away a few behaviors later.
- Pacing: up to 8 frames a second while something happens, then rests of 6 to 12 seconds with one blink, so the pane is still well over half the time.
- It plays while the pane is shown and motion is allowed, agents or not. Time on screen counts only while it plays. When the beds come or go the scene changes size at once: what lies on the ground is set back on it, and a pod that was falling hangs on its frond again. Under reduced motion it holds one still frame: the gardener alone beside its fern, so no pod ever sets.
- The still scene is worked out once per pane size and fern state, the gardener's poses once each, so a frame copies the still scene and stamps only what moves.

### The crew: a friend for each agent

While subagents run the big gardener has a crew (`fern/hooks/crew.ts` plans it, `garden.ts` draws it): a friend for each running agent, up to eight on screen, each in its own crew color, each growing a small fern of its own in a bed under the big garden.

```
     Fix the tick         Review the diff
             ⣘⣢⣚                   ⣘⣢⣚
       ⠠⣴   ⣾⡟⡟⣿⣷             ⡠⡀  ⣾⡟⡟⣿⣷
⢀ ⢀⢀ ⢀⣾⣹⣿⣹⢆⠈⢈⡟⠛⣻⠁⠁     ⡀   ⢀⢸⣽⣿⣽ ⠈⢈⡟⠛⣻⠁⠁  ⡀⡀
 ⠉⠉⠉⠉⢉⡁⠉⠈⠉⠉⠍⠉⠉⠁⡩⠉⡉⠉⠋⠉⠉⠉⠙⠉⠉⠉⢉⠉⠭⠫⠩⠉⠉⠙⡋⠋⠉⠍⠉⠍⠉⡉⡉
               frond and proud
                  ⠠⡦   ⡇⣘⣢⣚⢸
                ⠨⢲⠬⡯⢴⠪ ⣾⣟⣟⣿⣷
⣀ ⢀            ⠐⢞⢷⣹⣿⣱⢟⠖⢈⡟⠚⣻⠁   ⡀ ⡀ ⡀ ⢀ ⢀
⠉⠉⠉⠙⠉⠉⡙⢋⠉⠉⠉⠉⡉⠉⢉⠉⠥⠉⠉⠉⠙⠉⠉⠉⣑⠉⠉⠉⠉⠍⠉⠈⠉⠉⠁⢉⠁⠉⠉⡩⢉⠉⠍⠉
```

- **Friends.** The big gardener's own sprite a size down, matched to his: the 10 dot gardener beside the big one, the tiny `⢞⡳` beside the small one. Body, fern and words in its crew color, its head sprout in sprout (all in its color at the tiny size, where the sprout shares a cell with its head).
- **Beds.** Each bed is a row of plots under the big garden: a line for words, the plot (three rows for mini friends, two for tiny), and a moss ground line with tufts and soil. A plot holds a friend's fern with the friend standing beside it, facing it, the two centered in the plot, the friend on an even dot so it sits square in its cells.
- **Fit.** The plan follows from the pane's size and how many friends there are. The mini build comes first, the tiny one when the garden left above is under 20 rows. The fewest beds whose lines get 18 cells or more win, else the widest lines, and the garden keeps 40% of the body where it can. A mini plot takes 14 cells, a tiny one 8. Up to eight friends are drawn and the rest counted in a dim `+n` on the bottom row. Too small for one bed, the garden stands alone with the `+n`, and too small for that the `+n` stands alone.
- **Ferns.** A clump of young fiddleheads at first, the fronds lengthening and fanning out, five with paired pinnae for mini, three bare for tiny, croziers curled at the middle tips until it is full. Growth is the share of milestones reached, else time easing toward 85% (`0.85 · (1 − e^(−t / 4 min))`), never full. Done is full.
- **Words.** Over the plot, in the friend's color: the milestone it is on, else its task, cut with `…` to the plot. A finished friend says its done word, a wilted one its failed word in ember. The line's row holds nothing but words, and nothing is ever drawn over them.
- **Working.** Mostly at home by its fern: tending it with both hands, kneeling, looking it over, blinking now and then, glad with its arms up a moment when a milestone is reached. In each 24 second slot it may make one trip: over to tend its right neighbour's fern from the free side, or round to the far side of its own. No two friends make for the same spot, so they never stand on each other. They walk one dot a frame with no bob, so a head never rises into the words.
- **Passing near the big gardener.** A friend in the first bed looks up and waves while the big gardener walks over it.
- **Curled.** A waiting agent's friend sits by its fern, sleepy, blinking.
- **Done.** Its fern shows full. It stretches, waves, stands a beat, then walks off the nearer edge two dots a frame.
- **Wilted.** Its fern droops in dim and its word is in ember. It sits by the fern a while with its head down, stands, and walks off quietly: no wave, no stretch, no smile.
- **Leaving.** A plot stays until its friend has walked off, and while any finished friend is still on its way out every plot stays, so the beds are laid out afresh only once nobody is mid-goodbye. Then the garden grows back to fill the pane.
- **Reduced motion.** One still frame: every friend at home beside its fern, a finished one with its arms up, a wilted one sitting, every line whole. The pane redraws only when the board changes and once when a finished friend's plot is due to clear.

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
| done | 60 | 15 | a finished friend's words and its toast |
| failed | 40 | 15 | a wilted friend's words (ember) and its toast |
| idle | 40 | 22 | the band and the empty pane caption |
| turn end | 40 | 22 | after `╰─🌿` |

### Rotation

- Each set is a per-session seeded shuffle bag. Every word comes out once before any repeats, and a new round never starts with the last word.
- The turn's word changes every 5 seconds, on a clock second the band already redraws. Under reduced motion it keeps its first word.
- An agent draws a word when it ends, once, from done or failed, and keeps it. The word is stored with the agent, so a reload keeps it. While it runs its friend says what it is on instead.
- A turn's closing line is drawn once per row.
- The idle phrases (band and empty pane) are drawn when a turn ends and kept until the next one ends.

### Placement

- A new word never moves anything. The band pads its working word and idle phrase to their caps.
- A friend's words are cut with `…` to its plot, never past it.
- Toasts end with the agent's word: `🌿 implementer · opus unfurled in 01:04 · frond and proud`.

## Type and case

- Labels are short and lowercase.
- The main model uses its known name: `claude-opus-5-5[1m]` is `Opus 5.5`. An agent's model is its lowercase family (`opus`).
- User text, paths, commands and agent tasks keep their own case.
- Clocks are fixed width `mm:ss`.
- A row never wraps. Overflow ends in `…`, keeping one space before the right column.

## Motion

- Everything appears and disappears in one frame. No fades, eases, glows, sweeps or color ramps.
- The coil moves one glyph per step, 10 steps a second, shared by every coil on screen.
- One timer drives the coils and clocks, writes only when a glyph changes, and stops when no turn or agent runs.
- The big gardener has his own timer: it wakes only when his scene changes, at most 8 times a second, and stops while the pane is hidden.
- The crew has its own timer: a frame every 250 ms while friends are in the garden and the pane is shown, a friend stepping one dot a frame (two walking off). It stops once the last friend has left.
- Clocks tick once a second. The pane is never redrawn while nothing on it changes.
- Under reduced motion the coil holds at `⣸`, the big gardener and every friend stand still, and neither timer runs.

## Layout

- Pane: one cell gutter either side of the header and its rule. Asks for 44 columns, fits 24 and up.
- Header: `⢞⡳ fern` left, life-stage counts right, then a rule. The header always counts every agent, finished ones for three minutes.
- Under it the garden fills every row: the big gardener's scene on top, then while agents run the crew's beds, then one row for the `+n` of friends out of view (see the crew above). Every row is drawn whole from the first frame.
- Friends stay in start order: the oldest take the first plots, and those past eight wait in the `+n` until a plot comes free.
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

- Do let the ferns carry information: a friend's fern is its agent's progress, a full one is done, a drooping dim one wilted.
- Do keep crozier on the big fern's curled tips and a filling context bar, ember on failures and a context bar nearly out, frond for alive and the big gardener, sprout for just finished, and each crew color on its own friend alone.
- Do keep the clearing and sprout gutter for the person's turns only.
- Do keep plain words in the pane header.
- Don't add a second accent or any color outside the tokens. The crew's colors stay in the Agents pane.
- Don't draw with a theme key name.
- Don't use a status line (Claude Code draws it as a warning). The band under the prompt carries what it would.
- Don't use a banned glyph.
- Don't stack box drawing on neighbouring rows unless they should join (`┬` over `┴` makes a box). Use braille for shapes that stay apart.
