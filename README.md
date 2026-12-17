# Fern

A fern-themed mod for Claude Code: subagents grow braille fronds as they reach their milestones.

<p align="center">
  <img alt="Claude Code with Fern: your message in a moss clearing, tool calls as braille leaves, and the Agents pane growing braille fronds" src="assets/preview.svg" width="100%">
</p>

## What it shows

- **Agents pane.** One row per subagent: a braille coil, its type and model, a plant word and a clock. Toggle it with `/agents-pane`. When agents outnumber its rows it splits into two lanes, then folds rows, then shows `↓ 3 more unfurling`: scroll the pane with the mouse wheel to see them.
- **Fronds.** Each milestone grows the agent's frond: a tiny green gardener `⢞⡳` at its tip pushes the curled fiddlehead ahead, which unrolls a notch as it steps forward. Done opens into 🌿. A failure wilts with an ember `✗`.
- **Garden.** With no agents the whole pane becomes a braille garden: the gardener tends a big fern under the moon, trimming, watering, misting, unrolling its fiddlehead, making tea and sipping it, reading, sweeping up leaves, humming, napping, stargazing and watching fireflies. Leave it open a while and a little pod grows on a frond, falls and pops open into an orange buddy, who hugs the gardener and waves bye-bye. It rests most of the time and stops the moment an agent starts.
- **Transcript.** Your messages sit in a moss clearing. Tool calls hang off a stem as braille leaves.
- **Band.** Under the prompt: folder, model, a braille context bar that turns tan then ember as it fills, a dot per running agent, and a coil with a new plant word every five seconds.
- **Theme.** Claude Code's own interface in the same greens.

## See it move

<p align="center">
  <img alt="The empty Agents pane as a braille garden: the gardener makes tea and looks up at an orange pod on the fern, which falls and pops open into an orange buddy, they hug, and the buddy waves bye-bye and walks off" src="assets/demo-empty.svg" width="49%">
  <img alt="The Agents pane: fronds grow a milestone at a time and open into ferns, then a crowd of agents splits the pane into two lanes, folds and scrolls with a cue" src="assets/demo-pane.svg" width="49%">
</p>

- **Garden.** Nothing running: the gardener makes tea and looks up at a pod on the fern. It falls and pops open into an orange buddy, they hug, and the buddy waves bye-bye and walks off.
- **Agents.** Each frond grows a milestone at a time while the tiny gardener at its tip unrolls the curl, then opens into 🌿. A crowd splits the pane into two lanes, then folds to one row each with a `↓ more` cue.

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
