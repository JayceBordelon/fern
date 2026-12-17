# Fern

A fern-themed mod for Claude Code: a braille gardener tends a fern that grows with the context window and dries out as it fills, prunes it back when the conversation is compacted, and a crew of little gardeners, one for each subagent, helps him grow it as their agents reach milestones.

<p align="center">
  <img alt="Claude Code with Fern: your message in a moss clearing, tool calls as braille leaves, and the Agents pane where a crew of little gardeners grow ferns beside the big one" src="assets/preview.svg" width="100%">
</p>

## What it shows

- **Garden.** The Agents pane is a braille garden: the big gardener tends his fern under the moon, trimming, watering, misting, unrolling its fiddlehead, making tea and sipping it, reading, sweeping up leaves, humming, napping, stargazing and watching fireflies. Leave it open a while and a little pod grows on a frond, falls and pops open into an orange buddy, who hugs the gardener and waves bye-bye. It rests most of the time. Toggle the pane with `/agents-pane`.
- **Context.** The fern is as tall as the context window is full, a shrub at the soil when it is empty, growing a little at a time as the conversation does. From 75% it starts to wilt, its fronds drooping and crisping to straw, and by 95% it is shrivelled and all ash gray, while the gardener glances up worried and shakes his head. A compaction or a `/clear` is a pruning: he walks over with hedge shears, cuts the old fern down with clippings falling, tidies up, and leaves a fresh green shrub as tall as the new fill, which grows on from there.
- **Crew.** Each running subagent brings a friend: a little gardener in its own color, one of eight, who walks in and helps the big gardener grow his fern on the same ground, watering its roots, misting it, patting in soil, propping a stem and coaxing a fiddlehead open, and sweeping up when he prunes. The fern answers with new growth where they work, and each milestone unrolls a fiddlehead. Over each friend's head a thought bubble says what its agent is doing right now, short and plain (`Read garden.ts`, `grep milestones`, `Run tests`), never a secret or a whole command, and calms to the milestone it is on between calls. Beside it a sprig gains a leaf for each milestone reached, buds for the rest, or sways as a single bud when its agent set none. A new leaf pops with a sparkle and its friend hops. Done, its sprig is full and it stretches, waves and walks off. Wilted, its sprig droops gray and it sits quietly before it goes. A crowd takes turns in height for bubbles, the busiest first, and a `+n` counts the friends that do not fit.
- **Transcript.** Your messages sit in a moss clearing. Tool calls hang off a stem as braille leaves.
- **Band.** Under the prompt: folder, model, a braille context bar that turns tan then ember as it fills, a dot per running agent, and a coil with a new plant word every five seconds.
- **Theme.** Claude Code's own interface in the same greens.

## See it move

<p align="center">
  <img alt="The empty Agents pane as a braille garden: the gardener makes tea and looks up at an orange pod on the fern, which falls and pops open into an orange buddy, they hug, and the buddy waves bye-bye and walks off" src="assets/demo-empty.svg" width="49%">
  <img alt="The Agents pane: the big gardener tends his fern while a crew of little gardeners in eight colors grow ferns of their own in the beds below, say what they are on, visit each other and walk off when done, with a +2 for the agents past eight" src="assets/demo-pane.svg" width="49%">
</p>

- **Garden.** Nothing running: the gardener makes tea and looks up at a pod on the fern. It falls and pops open into an orange buddy, they hug, and the buddy waves bye-bye and walks off.
- **Crew.** A friend comes for each agent and grows its fern a milestone at a time. A crowd fills the beds to eight with a `+n` for the rest, one friend wilts and sits by its drooping fern, the others finish, stretch, wave and walk off, and the garden opens back out.

<p align="center">
  <img alt="The band under the prompt: the braille context bar fills from green to tan to ember, a dot for each running agent, and a new plant word every five seconds" src="assets/demo-spinner.svg" width="100%">
</p>

- **Band.** The context bar fills from green to tan to ember, with a dot for each running agent.

## Install and run

```sh
git clone https://github.com/JayceBordelon/fern
cd fern
claude --plugin-dir fern
```

## Milestones tool

Fern adds one tool, `mcp__fern__milestones`, and asks every subagent to use it. Set the plan once, then mark each milestone as you reach it:

```json
{ "action": "set", "milestones": ["Read the code", "Make the change", "Run the tests"] }
{ "action": "done", "milestone": 1 }
```

`milestone` is a number from 1 or a name. A new `set` starts over. From the main conversation, add `"agent"` (a subagent's id or description) to report for it.

## Tests

```sh
claude plugin test fern
```

## More

- [DESIGN.md](DESIGN.md): tokens, glyphs, words, motion and layout.
- [CONTRIBUTING.md](CONTRIBUTING.md): issues, pull requests, adding words.
- `assets/src`: rebuilds the art, for example `uv run --with fonttools python assets/src/build_demo.py assets`. Needs Geist Mono (set `FERN_FONTS` to its folder if it is not in `~/Library/Fonts`), bun for the garden and pane frames, which the mod itself draws, and Chrome for the PNG stills in `assets/png`.

## License

[MIT](LICENSE)
