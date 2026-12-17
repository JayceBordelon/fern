<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="fern, a terminal mod for Claude Code" src="assets/banner.svg" width="100%">
  </picture>
</p>

A fern-themed mod for Claude Code: a braille gardener tends a fern that grows with the context window and dries out as it fills, prunes it back when the conversation is compacted, and a crew of little gardeners, one for each subagent, helps him grow it as their agents reach milestones.

<p align="center">
  <img alt="Claude Code with Fern: your message in a moss clearing, tool calls as braille leaves, and the Agents pane where a crew of little gardeners, each with a track over the scene, help the big gardener grow his fern" src="assets/preview.svg" width="100%">
</p>

## What it shows

- **Garden.** The Agents pane is a braille garden: the big gardener tends his fern under the moon, trimming, watering, misting, unrolling its fiddlehead, making tea and sipping it, reading, sweeping up leaves, humming, napping, stargazing and watching fireflies. Leave it open a while and a little pod grows on a frond, falls and pops open into an orange buddy, who hugs the gardener and waves bye-bye. It rests most of the time. Toggle the pane with `/agents-pane`.
- **Context.** The fern is as tall as the context window is full, a shrub at the soil when it is empty, growing a little at a time as the conversation does. From 75% it starts to wilt, its fronds drooping and crisping to straw, and by 95% it is shrivelled and all ash gray, while the gardener glances up worried and shakes his head. A compaction or a `/clear` is a pruning: he walks over with hedge shears, cuts the old fern down with clippings falling, tidies up, and leaves a fresh green shrub as tall as the new fill, which grows on from there.
- **Crew.** Each running subagent brings a friend: a little gardener in its own color, one of eight, who walks in and helps the big gardener grow his fern on the same ground, watering its roots, misting it, patting in soil, propping a stem and coaxing a fiddlehead open, and sweeping up when he prunes. The fern answers with new growth where they work, and each milestone unrolls a fiddlehead. Over the scene each friend has a track that opens on a one-cell mark: a spinning braille coil in its color while its agent works, held still while it waits, a `✓` once it is done and a dim `✗` once it wilts. Then `3/5`, a segment per milestone filling in its color, and the milestone it is on, or a slow shimmer when its agent set none. A milestone reached sparkles and its friend hops. Done, its track fills and it stretches, waves and walks off. Wilted, it sits quietly before it goes. Past eight, a `+n` counts the rest, and a small pane shows smaller friends and shorter tracks.
- **Transcript.** Your messages sit in a moss clearing. Tool calls hang off a stem as braille leaves.
- **Band.** Under the prompt: folder, model, a braille context bar that turns tan then ember as it fills, a dot per running agent, and a coil with a new plant word every five seconds.
- **Theme.** Claude Code's own interface in the same greens.

## See it move

<p align="center">
  <img alt="The empty Agents pane as a braille garden: the gardener makes tea and looks up at an orange pod on the fern, which falls and pops open into an orange buddy, they hug, and the buddy waves bye-bye and walks off" src="assets/demo-empty.svg" width="49%">
  <img alt="The Agents pane: the big gardener tends his fern while a crew of little gardeners in eight colors help him grow it on the same ground, each with a track over the scene that opens on a spinning coil, fills a milestone at a time and ends in a check when done or a cross when wilted, with a +2 for the agents past eight" src="assets/demo-pane.svg" width="49%">
</p>

- **Garden.** Nothing running: the gardener makes tea and looks up at a pod on the fern. It falls and pops open into an orange buddy, they hug, and the buddy waves bye-bye and walks off.
- **Crew.** A friend comes for each agent and helps grow the big fern, its track filling a milestone at a time behind a spinning coil. A crowd fills the scene to eight with a `+n` for the rest, one friend wilts and its coil turns to a cross, the others finish with a check, stretch, wave and walk off, and the garden opens back out.

<p align="center">
  <img alt="The band under the prompt: the braille context bar fills from green to tan to ember, a dot for each running agent, and a new plant word every five seconds" src="assets/demo-spinner.svg" width="100%">
</p>

- **Band.** The context bar fills from green to tan to ember, with a dot for each running agent.

## Install

At the Claude Code prompt:

```text
/plugin install fern --marketplace JayceBordelon/fern
```

If it asks, add the marketplace and pick a scope (user scope gives you Fern in every project). From a shell, the same is `claude plugin install fern --marketplace JayceBordelon/fern`. Or in two steps, `/plugin marketplace add JayceBordelon/fern`, then `/plugin install fern@fern`.

## Update

A new release reaches you when you ask for it, from a shell:

```sh
claude plugin update fern@fern
```

Then run `/reload-plugins` in an open session, or start a new one. In a session you can also open `/plugin`, pick fern on the Installed tab and choose Update now. To get releases without asking, open `/plugin`, go to Marketplaces, pick fern and turn on auto-update.

Fern looks for a new release at most once a day, with one plain request for the published `plugin.json` on GitHub, and says so in a dim line in the band until your first prompt. Set `FERN_UPDATE_CHECK=0` to turn the check off. It also stays off under `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.

To work on Fern itself, run it from a clone with `claude --plugin-dir fern` (see [CONTRIBUTING.md](CONTRIBUTING.md)).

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
