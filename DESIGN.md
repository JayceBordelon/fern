# Fern design: Fiddlehead

## Compact garden

A single gardener tends the fern under the context percentage. Center a 22 × 8 scene in a 24-column pane. At 20 columns the scene is 18 × 8. Give the worker names priority in short panes and use `⢞⡳` when only the tip fits.

Each worker keeps a color, a state mark and one row. Drop the milestone fraction before clipping a name. Preserve the `! full` warning and indicate failures and full access among hidden workers. The compact viewer paints changed rows and sleeps until a pose, event, resize or expiry. Reduced motion holds the gardener still.

## Full garden

Everything alive is a fiddlehead uncurling. In `fern garden --full`, the big green gardener tends his fern, which stands as tall as the driver's context window is full and dries to ash as it nears full, and a compaction is a pruning back to a fresh shrub. While subagents and workers run he has a crew, a little gardener for each in its own color, who walk in and help him grow the fern, each with a track over the scene that counts its milestones. A finished friend waves goodbye, a wilted one sits a while before it goes.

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
| line | `#1F262D` | 235 | The rule under the pane header. |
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
- A friend keeps its color for its whole run. A new agent takes the first color no friend still in the garden holds.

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
| `⢞⡳` | gardener | Two cells: the garden's big gardener shrunk to four dots by four, a two dot sprout on top, a round head, two eyes low and close, two feet. The pane header, in frond. In a small pane each friend of the crew is drawn just like it, in its own color. |
| `─` | rule | Under the pane header only. Line. |
| `⠶⠖⠒` | bar | Fill `⠶` (a half `⠖`) on a moss rachis `⠒`, two steps a cell. A plan bar stretches to the width left in its column, and the table drops bars when one would be under 3 cells. |
| `⠸ ✓ ✗ •` | track mark | Opens each friend's badge, one cell and a gap. The coil in the friend's color while its agent works, `✓` in its color once done, `✗` dim once wilted, `•` in its color for a working agent under reduced motion. |
| `3/5 ⠶⠶⠶⠒⠒` | friend's track | Milestones reached of all, then a segment a milestone, `⠶` reached in the friend's color, `⠒` to come in moss. With no milestones no count, only four moss `⠒` with one `⠖` in the friend's color drifting along them a cell a second. |
| `⡪ ⢕` | sparkle | A segment just reached, flickering in sprout while its friend cheers. |
| `⡜⢣ ⢎⡱ ⠪⠕` | family marks | Two cells, the first of a model badge: a peak for Anthropic, a ring for OpenAI, a diamond for any other. Drawn in braille in the scene's own style, never a copy of anyone's logo. In the friend's color on its badge, frond in the header. |
| `! full` | full access | A worker running with full access, at the end of its badge. Ember. Never cut. |

## The garden: the big gardener

Both views use the same artwork and clock in `cli/src/garden/scene.rs`. The viewer chooses the largest scene that fits, from 16 × 7 to 58 × 26. The compact view caps it at 26 × 8. Center the scene and leave unused cells clear. The [artwork notes](cli/assets/README.md) explain the row format.

- Draw braille at two dots across and four down per cell. Keep the round gardener, sprout, eyes, tools and feet legible against the fern. The largest poses have a 20-dot body and the smallest have a 10-dot body.
- The gardener tends a fern on a mossy mound beneath a crescent moon. The header or footer shows the reported context percentage. Growth uses 21 poses from a shrub at zero to the tallest fern at full. Step toward new readings every 500 ms. At 75% the fern starts to wilt. At 95% the fronds have dried to ash.
- A compaction, a Claude Code clear event or a Codex fill drop of more than 40% interrupts the action. Show the shears at the old height and return to the latest reading. Under reduced motion the new growth appears immediately.
- Start with a quiet watering pose. After a rest choose another action without repeating the previous one. The gardener waters, prunes, mists, reads, looks around, hums, sits, watches rain, unrolls a crozier, follows a firefly, pours and sips tea, stargazes, strolls, trims, pats the soil, stretches and sweeps up fallen leaves.
- After six minutes a buddy can appear once in the current run, when the fern is at least half grown, below 75% and the scene has room for a pod.
- Keep motion at or below eight frames per second. Rest on a held frame between actions. Under reduced motion show the gardener and fern at rest.

## The crew: a friend for each agent

While subagents and workers run the big gardener has a crew (`cli/src/garden/crew.rs`): a friend for each running agent, up to eight on screen, each in its own crew color, helping him grow his fern in his own scene, on his ground.

```
 3/5 ⠶⠶⡪⠒⠒ Docs
 ⠖⠒⠒⠒ Review the diff
 2/2 ⠶⠶ frond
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

- **Friends.** Each tiny gardener uses its own crew color. A four-dot body, a sprout, eyes and feet make each one recognizable at a glance.
- **Stations.** Each friend works at a station on the ground: either side of the crown a friend and a gap apart, nearest first, clear of the big gardener's own spot, in front of the crown only last so even a shrub stays in view, each facing the fern on an even dot. A friend's color names its station, so it keeps its place while others come and go in a scene of the same size.
- **Tracks.** Each friend takes two rows over the scene: its badge first (its mark, its family mark and task title in its color, dropping role when a title exists, then model and effort in dim, `·` between), then its track under it, indented two cells to line up under the badge (`3/5 ⠶⠶⠶⠒⠒ Read the diff`). With no milestones there is no count, since nothing says how far it is: four moss segments with one `⠖` in its color drifting along them a cell a second. A finished friend's track is full and says `frond`, a wilted one says `wilted` in ember. Short of room on the badge the effort goes first, then the model drops so the title stays whole, then the title is cut with `…`. On the track the segments go first, then the milestone label is cut with `…` and dropped, then the indent, so the count stands alone in the smallest pane. The mark's coil steps with the crew's frames, four a second, on the crew's own timer. Friends share a line only when their two-row tracks would take more than a quarter of the body, each to its share of at least 16 cells, a blank cell after each.
- **Walking in.** A new friend walks in whole from the nearer edge, two dots a frame, on the frame its agent starts, to its station.
- **Chores.** At its station a friend is always at work, a new chore every 7 seconds: tipping a can over the roots (drops fall to the soil), puffing a sprayer at the fronds (mist), kneeling to pat soil in at the base (puffs of soil), holding a stem to a stake, coaxing a fiddlehead open. While the fern grows they tend it in every way, near full they water it and prop it up as it grays, while it is pruned they sweep up the clippings, and while it is a young shrub after a pruning they replant it, soil and water first.
- **Chore effects.** Keep drops, clippings and tools close to the friend performing the chore.
- **A milestone.** Its new segment sparkles in sprout and its friend hops with a thumbs up for 2.5 seconds.
- **Done.** Its track fills. It stretches, waves, stands a beat, then walks off the nearer edge two dots a frame.
- **Wilted.** `wilted` is in ember. It sits a while with its head down, stands, and walks off quietly: no wave, no stretch, no smile.
- **Leaving.** A friend's station and track stay until it has walked off, and while any finished friend is still on its way out every one stays, so the scene is laid out afresh only once nobody is mid-goodbye.
- **Fit.** Up to eight friends are shown, as many as have stations and lines, and the rest are counted in a dim `+n` on the scene's bottom row. Too small for one, the garden stands alone with the `+n`, and too small for that the `+n` stands alone.
- **Reduced motion.** One still frame: every friend at its station holding a chore, a finished one with its arms up, a wilted one sitting, no shimmer or sparkle, every track whole. The garden redraws only when the board changes and once when a finished friend is due to leave.

## The pane

`fern garden --full` draws the same pane for any harness through `cli/src/garden/full.rs`. The driver is the big gardener and the fern follows its context window. Its subagents and workers are the crew.

```
 ⢞⡳ fern  ⡜⢣ claude-opus-5-5 · high                 2 unfurling
 ────────────────────────────────────────────────────────────────
 ⢸ ⢎⡱ Review parser bounds · gpt-6.3-astra · xhigh ! full
   1/3 ⠶⠒⠒ Read the diff
 ⢸ ⡜⢣ Search auth middleware · claude-sonnet-5-5 · medium
   ⠒⠒⠖⠒
```

- **Header.** After `⢞⡳ fern`, two cells, then the driver's badge: its family mark in frond, its model and effort in dim. Cut before the counts on the right are.
- **Badges.** Every friend uses the two-row badged track described above. The full access mark always stays. A model the harness never named reads `model not reported`.
- **Bottom line.** One dim row under the scene: which run is shown and how full, or plainly what the harness does not report (`codex has not reported a context window for …`), or what the garden waits for.
- **Models.** Badges carry the exact model id (`gpt-6.3-astra`, `claude-opus-5-5`), never a family name, since two families may share a garden.
- **Plans.** Under the scene, the same plan table as `fern status`. One row per provider, `Claude`, `GPT` and `AGY`, whatever plan tier it reports. AGY is one row showing the whole pool closest to its limit (the highest used window), with that pool's own figures and resets. Headings say `5h used` and `Week used`, or `5h` and `Week` when narrow. The two bars share all the width left after the names, figures and resets, so the table spans the pane. Each window carries its own reset time inline (`· 3h35m`, `· Thu`) in place of a shared `Resets` column. Plan names are secondary. The figures and bars are frond under 60%, secondary from 60%, crozier from 75% and ember from 90%. Headings, reset times and `--` are dim, and `--` stands for a window the provider did not report. When a bar would be under 3 cells the table drops bars, then drops resets.

## Words

The pane uses plain words: `unfurling` (running), `frond` (done), `wilted` (failed), `dormant` (nothing running). A friend says the milestone it is on while it runs, then `frond` or `wilted`.

- Labels are short and lowercase. User text, paths, commands and agent tasks keep their own case.
- Badges carry the exact model id.
- A row never wraps. Overflow ends in `…`, keeping one space before the right column. A friend's track is cut to its share of the line, its name with `…`, never past it.

## Motion

- Everything appears and disappears in one frame. No fades, eases, glows, sweeps or color ramps, save the big fern growing and drying toward the context window's fill a step at a time.
- The big gardener wakes only when his scene changes, at most 8 times a second, or every 500 ms while the fern eases.
- The crew steps every 250 ms while friends or their badges are moving.
- `FERN_REDUCED_MOTION=1` holds the badge marks at `•` and the big gardener and every friend still.

## Layout

- Pane: one cell gutter either side of the header and its rule. Fits 24 columns and up.
- Header: `⢞⡳ fern` and the driver's badge left, life-stage counts right, then a rule. The header always counts every agent, finished ones for three minutes.
- Under it the garden fills every row: while agents run the crew's tracks on top, then the big gardener's scene, the `+n` of friends out of view on its bottom row (see the crew above), then the plan table and the bottom line. Every row is drawn whole from the first frame.
- Friends stay in start order: the oldest take the first tracks, and those past eight wait in the `+n` until a station comes free.

## Do and don't

- Do let the garden carry information: the big fern's height is the context window and its gray how near full, a pruning is a compaction, a friend's track is its agent's progress.
- Do keep crozier on the big fern's curled tips and a filling plan bar, straw and ash on the big fern wilting, ember on failures and a plan bar nearly out, frond for alive and the big gardener, sprout for just reached, and each crew color on its own friend alone.
- Do keep plain words in the pane.
- Don't add a second accent or any color outside the tokens. The crew's colors stay on the crew.
- Don't use a banned glyph.
- Don't stack box drawing on neighbouring rows unless they should join (`┬` over `┴` makes a box). Use braille for shapes that stay apart.
