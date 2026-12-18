# Fern design: Fiddlehead

Everything alive is a fiddlehead uncurling. The Agents pane is one garden: the big green gardener tends his fern, which stands as tall as the context window is full and dries to ash as it nears full, and a compaction is a pruning back to a fresh shrub. While subagents run he has a crew, a little gardener for each agent in its own color, who walk in and help him grow the fern, each with a track over the scene that counts its milestones. A finished friend waves goodbye, a wilted one sits a while before it goes. The transcript and the Agents pane share one set of tokens, glyphs, words and motion.

## Tokens

All colors live in `fern/hooks/tokens.ts`. Nothing else spells a color, and `fern/tests/colors.test.tsx` fails on any color that is not a token.

| Token | Hex | 256 | Use |
| --- | --- | --- | --- |
| frond | `#7BD88F` | 114 | The primary: coil, the big gardener and the small one `⢞⡳`, front fronds, context and plan bars, agent dots, tool labels, the Claude name, transcript leaves. |
| sprout | `#B8F2C2` | 157 | Just finished: frond count, turn end line, the `you` label and gutter, the sparkle of a milestone just reached. New growth, every gardener's head sprout (the tiny friends' aside), water, dew and fireflies in the garden. |
| moss | `#2F6B3F` | 65 | Still to grow: the context and plan bars' track and the empty segments of a friend's track. The garden's ground, the mound and back fronds. |
| crozier | `#C8A66B` | 179 | Only the big fern's curled fiddleheads and a context or plan bar nearing full. Never text, a mark or a count. |
| straw | `#A68B62` | 137 | Only the big fern crisping as the context window fills, and its leaflets that fall then. A duller, darker tan than crozier, 6:1 on the background. Never text, a mark or a count. |
| ash | `#8B8F88` | 245 | Only the big fern dried out near a full context window, and its clippings at a pruning. A grey with a breath of green, between dim and secondary, 5.9:1 on the background (its 256 grey 5.6:1). Never text, a mark or a count. |
| buddy | `#F2924C` | 208 | Only the garden's pod and the orange buddy that pops out of it. A warm orange, 8.3:1 on the background, hue 25 (crozier is a duller 38, ember a red 355). Never text, a mark or a count. |
| clearing | `#142A20` | 234 | The ground under the person's own messages. |
| background | `#090E13` | 233 | Fern paints no ground. The theme uses it for inverse text. |
| text | `#C5C9C7` | 251 | The pane's name, the user's words. |
| secondary | `#A4A7A4` | 248 | Arguments, tasks, counts, the gardener's tools, the moon. |
| dim | `#6F7472` | 243 | Models, clocks, state words, hints, the `+n` of friends out of view. Stones, stars, dried tips and the swept heap in the garden. |
| line | `#1F262D` | 235 | The rule under the pane header. |
| ember | `#E06C75` | 167 | Failures only: `✗`, wilted words (a wilted friend's among them), a failed tool row, a context or plan bar nearly out. The one warning: a worker's `! full` access mark in the standalone garden. |

#### The crew

A friend for each running agent, eight colors in all, named for garden flowers. Each friend and its track are drawn in its own color and nothing else is. They are the only blue and yellow Fern draws, and only in the Agents pane. The first friends on screen take the first colors, which are the furthest apart.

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
| `⠶⠖⠒` | context bar | Fill `⠶` (a half `⠖`) on a moss rachis `⠒`, two steps a cell. A plan bar is the same in 4 cells. |
| `⠸ ✓ ✗ •` | track mark | Opens each friend's track, one cell and a gap. The coil in the friend's color while its agent works, held at `⣸` while it waits, `✓` in its color once done, `✗` dim once wilted, `•` in its color for a working or waiting agent under reduced motion. |
| `3/5 ⠶⠶⠶⠒⠒` | friend's track | Milestones reached of all, then a segment a milestone, `⠶` reached in the friend's color, `⠒` to come in moss. With no milestones no count, only four moss `⠒` with one `⠖` in the friend's color drifting along them a cell a second. |
| `⡪ ⢕` | sparkle | A segment just reached, flickering in sprout while its friend cheers. |
| `•` | agent dot | One per unfurling agent, up to 6, then a dim `+n`. Frond. |
| `⡜⢣ ⢎⡱ ⠪⠕` | family marks | Two cells, the first of a model badge: a peak for Anthropic, a ring for OpenAI, a diamond for any other. Drawn in braille in the scene's own style, never a copy of anyone's logo. In the friend's color on its badge, frond in the header. |
| `! full` | full access | A worker running with full access, at the end of its badge. Ember. Never cut. |

### The garden: the big gardener

The pane is a garden (`fern/hooks/garden.ts`): the big gardener tends a big braille fern on a mossy mound, under a crescent moon. He is always there, with or without a crew.

- With nothing running it fills every row and column under the header and grows with the pane. The idle phrase sits on the bottom row amid the soil. Under 16 by 7 cells the phrase stands alone, centered. The header is never cut. While agents run it takes the rows under the crew's tracks.
- Full braille resolution, 2 by 4 dots a cell. A cell shows the topmost layer's dots in its color, and the gardener, its tools and anything moving hide the plant in their cells and one dot around, so they always read in front.
- The gardener is the small gardener `⢞⡳` grown up, frond: a round body that is mostly head, two eyes low and close (they blink, squint happily, droop sleepily, close to nap or sip and look toward what it watches), a sprout on top in sprout that bobs and trails as it walks, stubby legs with a four frame walk and a bob, and arms drawn from the shoulder to whatever the hand holds. From 30 by 20 cells it is 20 dots wide and 26 tall, below that the 10 dot one does the same things.
- The fern: nine fronds from one crown plus five that grow in, back fronds moss, front fronds frond with new growth in sprout, pinnae alternating and shortening to the tip, two low fronds arching out near the ground. Narrow panes stand the fronds up rather than squash them. A young fiddlehead (crozier curl, sprout stem) unrolls in stages into a new frond, and two croziers stay curled by the crown.
- **Height is the context window.** The fern stands as tall as the window is full: at 0% a shrub a tenth of the tallest fern the scene holds (never under 6 dots), at 100% that tallest fern, in proportion between. The band reads the same figure. It eases to each new reading a hundredth of its height every 500 ms, so it never jumps and a regrowth after a pruning takes a while, and it starts each session (and each reload) at the last reading.
- **Wilting.** From 75% (`WILT.from`) the fern starts to shrivel, fully by 95% (`WILT.full`), easing a twentieth at a time. Its leaning fronds slump outward and their tips droop toward the soil while the tallest stays up, its pinnae shorten and curl in and some crisp and fall, and its cells dry one by one, each at its own point, to straw and then to ash, all ash at full. Leaflets fall more often and land in straw. The gardener notices: in his rests he glances up at the crown worried (a frown, eyes up) and gives a sad little shake of the head, more often the drier it gets, and he waters and mists more.
- **Pruning.** A compaction of the main conversation that stands (`/compact` or the engine's own, from `session.compact`, never one computed ahead of time, a subagent's or one a hook skipped), a reading 25 points or more under the one before it (a compaction nobody announced), or a `/clear` (`session.end` with reason `clear`) is a pruning to the window's new fill (from `tokensAfter`, else 0). It plays next, whatever was under way: the gardener carries hedge shears over, raises them and snips them open and shut, and the fern stands shorter after each cut, two to four of them, its clippings tumbling down in ash. The pod goes with the old fronds. Then a fresh shrub is left, green with new growth at its tips, its grown fronds gone and a new fiddlehead curled, as tall as the new fill. He smiles at it, sweeps the clippings into a heap and pats the soil round it. It grows on from there. Under reduced motion, or with the pane out of sight, the shrub is there at once. A second pruning within 30 seconds of one is the same compaction.
- The world: a moss ground line with tufts, specks of soil, a stone and pebbles, seedlings it planted, stars and the moon in dim and secondary.
- Behaviors, picked at random after each rest, never the same twice in a row: stroll, look around, trim (walks over with shears, raises them, snips twice, the cut frond tumbles down turning and lies a while, a dried tip in dim is trimmed first), water (a stream from the tipped can arcs down and splashes, then cut fronds regrow in sprout, the fiddlehead unrolls a stage, a new frond opens or the fern perks up), mist (three puffs, dew beads on the pinnae, the fronds shiver), unroll (rolls the young fiddlehead's curl open a notch with both hands), sit and nap (a small sprout `z` rises), stretch, a firefly (wanders in glowing, its eyes follow, it hovers over the head sprout, drifts off), pat the soil (kneels, puffs of soil, a seedling comes up), a light shower (it looks up and holds out a hand, the fern sways and perks, dew stays), a falling leaf (it lies where it lands), tea (kneels, sets a little teapot down, steam curls up from it in dim, sets a cup beside it and pours a thin sprout stream), a sip (sits by the full cup, lifts it to its lips with its eyes shut happily, steam rising, two or three times, then sets it down empty), reading (sits under the fern with a tiny book in its lap, eyes down, turning pages), sweeping (a little broom pushes fallen leaflets along with puffs of dust into a dry heap), humming (eyes shut, swaying and tapping a foot, sprout notes drifting up) and stargazing (only under the moon: sits and gazes up, a shooting star streaks by and it points after it).
- The pod, once a session: after six minutes of the garden on screen a small round pod (buddy) may set on a front frond of a fern at least half grown and not wilting, over the gardener's head where it hangs most in the clear. It swells a stage now and then over several behaviors and wobbles in some rests, and the gardener sometimes walks under it and looks up, smiling (peek). Ripe, it plays next: the gardener steps aside, the pod swings harder, drops, squashes, bounces and cracks open with sprout sparkles, and out pops a buddy, the gardener's own sprite dot for dot in buddy. It blinks and looks around, the gardener jumps and they wave, walk together and hug (a sprout heart rises over them), then the buddy waves bye-bye and walks off the far edge, glancing back once, the gardener waving after it. It never comes back that session.
- Props stay on the ground between behaviors: the teapot and the cup (secondary), fallen leaflets (frond) and the swept heap (dim). Tea waits, the cup full, until a sip, which is picked often while it waits. The empty set and the heap are cleared away a few behaviors later.
- Pacing: up to 8 frames a second while something happens, then rests of 6 to 12 seconds with one blink, so the pane is still well over half the time.
- It plays while the pane is shown and motion is allowed, agents or not. Time on screen counts only while it plays. When the crew's tracks come or go the scene changes size at once: what lies on the ground is set back on it, and a pod that was falling hangs on its frond again. Under reduced motion it holds one still frame: the gardener alone beside its fern, so no pod ever sets.
- The still scene is worked out once per pane size and fern state, the gardener's poses once each, so a frame copies the still scene and stamps only what moves.

### The crew: a friend for each agent

While subagents run the big gardener has a crew (`fern/hooks/crew.ts` plans it, `garden.ts` draws it): a friend for each running agent, up to eight on screen, each in its own crew color, helping him grow his fern in his own scene, on his ground.

```
 3/5 ⠶⠶⡪⠒⠒ Docs
 ⠖⠒⠒⠒ Review the diff
 2/2 ⠶⠶ fluffed
                    ⠠⡀
                  ⠐⢆ ⠹⡄      ⢀⠆
                   ⢈⣇⠰⢣⢠    ⢤⠋  ⡀
               ⠐⢢⣝⡦⣠⠈⢺⣘⡇⢀ ⠠⣠⠓⢂⣸⢫⡔⠊⠁
          ⣠⣄  ⣠⣄  ⡱⢼⣬⡽⡶⢱⠊⢀⢀⡧⢬⢊⠖⠉⠂
          ⠈⠙⢳⡞⠋⠁   ⢌⣯⢷⣾⣾⣆⡎⡞⢱⣯⠋⠉
         ⣠⣴⣾⣿⣿⣷⣦⣄   ⣬⣻⣿⣏⡿⣽⣿⣷⠛⠓⠁
        ⣼⣿⣿⣿⣿⣿⣿⣿⣿⣧   ⠈⠮⠿⢟⠺⠾⠷⠞
        ⣿⣿⣿⣿⣇⣸⣇⣸⣿⣿⢀⣘⡄ ⡇⣘⣆⣚⢸ ⡇⣘⣢⣺⣸  ⣘⣢⣚
       ⠰⠛⢿⣿⣿⣿⣿⣿⣿⡿⠛⠆⠠⠜⠁⣾⣿⣻⣻⣷ ⣾⣟⣟⣿⣿⠓⣾⡿⡿⣿⣷
 ⡠ ⢀⠔⠒⢄⢀⠄⡀⠈⣿⡉⠉⣿⡁⡠ ⡀ ⢠⢒⠈⣟⠓⢻⡁⣔⢈⡟⠚⣻⠁ ⢈⡟⠛⣻⠁⠁⡴⡄⠐⡄
```

- **Friends.** The big gardener's own sprite a size down, matched to his: the 10 dot gardener beside the big one, the tiny `⢞⡳` beside the small one, the tiny ones too when the mini ones do not all fit. Body in its crew color, its head sprout in sprout (all in its color at the tiny size). They stand behind the big gardener, so he always reads in front.
- **Stations.** Each friend works at a station on the ground: either side of the crown a friend and a gap apart, nearest first, clear of the big gardener's own spot, in front of the crown only last so even a shrub stays in view, each facing the fern on an even dot. A friend's color names its station, so it keeps its place while others come and go in a scene of the same size.
- **Tracks.** A line over the scene for each friend, in its color: its mark (see the glyphs), its task title, then `3/5`, milestones reached of all, a segment for each filled in its color as they are reached, the milestone it is on in secondary, and its model in dim. With no milestones there is no count, since nothing says how far it is: four moss segments with one `⠖` in its color drifting along them a cell a second. A finished friend's track is full and says its done word, a wilted one's word is in ember. Short of room the model and segments go first, then the milestone label is cut with `…` and dropped, then the title is cut with `…`, then the mark, so the count stands alone in the smallest pane. The mark's coil steps with the crew's frames, four a second, on the crew's own timer. Friends share a line only when lines of their own would take more than a quarter of the body, each to its share of at least 16 cells, a blank cell after each.
- **Walking in.** A new friend walks in whole from the nearer edge, two dots a frame, on the frame its agent starts, to its station.
- **Chores.** At its station a friend is always at work, a new chore every 7 seconds: tipping a can over the roots (drops fall to the soil), puffing a sprayer at the fronds (mist), kneeling to pat soil in at the base (puffs of soil), holding a stem to a stake, coaxing a fiddlehead open. While the fern grows they tend it in every way, near full they water it and prop it up as it grays, while it is pruned they sweep up the clippings, and while it is a young shrub after a pruning they replant it, soil and water first. A friend whose agent waits keeps working at half the pace, never idle.
- **The fern answers.** The fronds nearest a friend at work show new growth in sprout at their tips, dew beads where they mist, and the fern perks up while they water or prop it. Each milestone reached unrolls the young fiddlehead a notch (four make a new frond), once the gardener finishes what he is doing. Their help shows as fullness, freshness and new growth, never as height: height is the context window's.
- **A milestone.** Its new segment sparkles in sprout and its friend hops with a thumbs up for 2.5 seconds.
- **Done.** Its track fills. It stretches, waves, stands a beat, then walks off the nearer edge two dots a frame.
- **Wilted.** Its word is in ember. It sits a while with its head down, stands, and walks off quietly: no wave, no stretch, no smile.
- **Leaving.** A friend's station and track stay until it has walked off, and while any finished friend is still on its way out every one stays, so the scene is laid out afresh only once nobody is mid-goodbye.
- **Fit.** Up to eight friends are shown, as many as have stations and lines, and the rest are counted in a dim `+n` on the scene's bottom row. Too small for one, the garden stands alone with the `+n`, and too small for that the `+n` stands alone.
- **Reduced motion.** One still frame: every friend at its station holding a chore, a finished one with its arms up, a wilted one sitting, no shimmer or sparkle, every track whole. The pane redraws only when the board changes and once when a finished friend is due to leave.

### The standalone garden

`fern garden` draws the same pane for any harness (`cli/view.ts` and `cli/tui.ts`, through `fern/hooks/pane.ts`). The driver is the big gardener and the fern follows its context window. Its subagents and workers are the crew.

```
 ⢞⡳ fern  ⡜⢣ claude-opus-5-5 · high                 2 unfurling
 ────────────────────────────────────────────────────────────────
 ⢸ ⢎⡱ Review parser bounds · gpt-6.3-astra · xhigh ! full
   1/3 ⠶⠒⠒ Read the diff
 ⢸ ⡜⢣ Search auth middleware · claude-sonnet-5-5 · medium
   ⠒⠒⠖⠒
```

- **Header.** After `⢞⡳ fern`, two cells, then the driver's badge: its family mark in frond, its model and effort in dim. Cut before the counts on the right are.
- **Badges.** A badged friend's track takes two rows: the badge first (its mark, its family mark and task title in its color, dropping role when a title exists, then model and effort in dim, `·` between), then its track under it, indented two cells to line up under the badge (`1/3 ⠶⠒⠒ Read the diff`). Short of room on the badge the effort goes first, then the model drops so the title stays whole, then the title is cut with `…`. The full access mark always stays. A model the harness never named reads `model not reported`.
- **Rows.** With two rows a track, friends share a line only when their badges and tracks would take more than a quarter of the body.
- **Bottom line.** One dim row under the scene: which run is shown and how full, or plainly what the harness does not report (`codex has not reported a context window for …`), or what the garden waits for.
- **Models.** Badges carry the exact model id (`gpt-6.3-astra`, `claude-opus-5-5`), never a family name, since two families may share a garden.
- The Agents pane in Claude Code draws no badges, so its tracks stay one row.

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
- A friend's track is cut to its share of the line, its name with `…`, never past it.
- Toasts end with the agent's word: `🌿 CLI picker · opus unfurled in 01:04 · frond and proud`.

## Type and case

- Labels are short and lowercase.
- The main model uses its known name: `claude-opus-5-5[1m]` is `Opus 5.5`. An agent's model is its lowercase family (`opus`). A badge in the standalone garden keeps the exact model id.
- User text, paths, commands and agent tasks keep their own case.
- Clocks are fixed width `mm:ss`.
- A row never wraps. Overflow ends in `…`, keeping one space before the right column.

## Motion

- Everything appears and disappears in one frame. No fades, eases, glows, sweeps or color ramps, save the big fern growing and drying toward the context window's fill a step at a time.
- The coil moves one glyph per step, 10 steps a second, shared by every coil on screen. The coils on the crew's tracks step with the crew's frames instead, four a second, so they add no timer.
- One timer drives the coils and clocks, writes only when a glyph changes, and stops when no turn or agent runs.
- The big gardener has his own timer: it wakes only when his scene changes, at most 8 times a second, or every 500 ms while the fern eases, and stops while the pane is hidden.
- The crew has its own timer: a frame every 250 ms while friends are in the garden and the pane is shown, a friend stepping one dot a frame (two walking off). It stops once the last friend has left.
- Clocks tick once a second. The pane is never redrawn while nothing on it changes.
- Under reduced motion the coil holds at `⣸`, the big gardener and every friend stand still, and neither timer runs.

## Layout

- Pane: one cell gutter either side of the header and its rule. Asks for 44 columns, fits 24 and up.
- Header: `⢞⡳ fern` left, life-stage counts right, then a rule. The header always counts every agent, finished ones for three minutes.
- Under it the garden fills every row: while agents run the crew's tracks on top, then the big gardener's scene, the `+n` of friends out of view on its bottom row (see the crew above). Every row is drawn whole from the first frame.
- Friends stay in start order: the oldest take the first tracks, and those past eight wait in the `+n` until a station comes free.
- Transcript: speaker mark at column 0, body at column 2, tool calls as leaves at column 2. Tool labels take a 10 cell column.
- The person's message: every row, `you` included, runs to the edge on the clearing, gutter `▎` at column 0, words pre-wrapped keeping their line breaks. Claude's replies stay on the plain ground. The ctrl+o view keeps the engine's rows.
- Nothing above the prompt. Any row there makes the engine draw a `[-]` to collapse it.
- The prompt: the engine draws its box, rules above and below and the `❯` caret. Fern can only color the rules, mossDeep, so they sit quiet.
- Band under the prompt, in the hint line's place, after the engine's permission mode label and its dot: folder, model (`Opus 5.5`), the context bar and its dim figure (`⠶⠶⠶⠶⠒⠒⠒⠒⠒⠒⠒⠒ 32%`) and agent dots on the left. Idle phrase, or coil, word and turn clock on the right. The bar updates after each turn and is hidden until the first one reports it.
- Context bar: 12 cells, frond below 70%, crozier from 70%, ember above 90%. Any fill shows a dot, only a full window fills the last.
- When a newer Fern is published, the idle phrase gives its place to one dim line, `fern 1.1.0 available · claude plugin update fern@fern`, until the session's first prompt. A band too narrow for the whole line keeps the idle phrase. Nothing else tells of updates: no toast, no log line.
- A narrow band drops the agent dots first, then shrinks the bar to 6 cells, then drops its figure, then the bar, then cuts the folder and model with `…`.
- The prompt spinner draws nothing itself. Only an engine message in the word's place (compacting, say) is drawn, dim and alone.
- The mode labels at the right of the footer are hidden. The permission mode label stays: the engine draws it whenever the hint line is hooked, and no hook reaches it.
- Plan usage takes their place, under the band at the right: a row for each subscription signed in (`claude`, `codex`, `antigravity`, in that order), its name in secondary, then a column for each window, `5h` and `wk`, each its dim label, a 4 cell plan bar in the context bar's tones and its dim figure (`claude  5h ⠶⠒⠒⠒  23%  wk ⠶⠶⠒⠒  41%`). A window a plan does not report leaves its column blank, a plan with none has no row.

## Do and don't

- Do let the garden carry information: the big fern's height is the context window and its gray how near full, a pruning is a compaction, a friend's track is its agent's progress.
- Do keep crozier on the big fern's curled tips and a filling context or plan bar, straw and ash on the big fern wilting, ember on failures and a context or plan bar nearly out, frond for alive and the big gardener, sprout for just finished, and each crew color on its own friend alone.
- Do keep the clearing and sprout gutter for the person's turns only.
- Do keep plain words in the pane header.
- Don't add a second accent or any color outside the tokens. The crew's colors stay in the Agents pane.
- Don't draw with a theme key name.
- Don't use a status line (Claude Code draws it as a warning). The band under the prompt carries what it would.
- Don't use a banned glyph.
- Don't stack box drawing on neighbouring rows unless they should join (`┬` over `┴` makes a box). Use braille for shapes that stay apart.
