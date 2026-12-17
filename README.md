# Fern

A fern-themed mod for Claude Code: subagents grow braille fronds as they reach their milestones.

<p align="center">
  <img alt="Claude Code with Fern: your message in a moss clearing, tool calls as braille leaves, and the Agents pane growing braille fronds" src="assets/preview.svg" width="100%">
</p>

## What it shows

- **Agents pane.** One row per subagent: a braille coil, its type and model, a plant word and a clock. Toggle it with `/agents-pane`. When agents outnumber its rows it splits into two lanes, then folds rows, then shows `↓ 3 more unfurling`: scroll the pane with the mouse wheel to see them.
- **Fronds.** Each milestone grows the agent's frond: a tiny green gardener `⢞⡳` at its tip pushes the curled fiddlehead ahead, which unrolls a notch as it steps forward. Done opens into 🌿. A failure wilts with an ember `✗`.
- **Garden.** With no agents the whole pane becomes a braille garden: the gardener tends a big fern under the moon, trimming, watering, misting, unrolling its fiddlehead, making tea and sipping it, reading, sweeping up leaves, humming, napping, stargazing and watching fireflies. It rests most of the time and stops the moment an agent starts.
- **Transcript.** Your messages sit in a moss clearing. Tool calls hang off a stem as braille leaves.
- **Band.** Under the prompt: folder, model, a braille context bar that turns tan then ember as it fills, a dot per running agent, and a coil with a new plant word every five seconds.
- **Theme.** Claude Code's own interface in the same greens.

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
- `assets/src`: rebuilds the art, for example `uv run --with fonttools python assets/src/build_demo.py assets`. Needs Geist Mono (set `FERN_FONTS` to its folder if it is not in `~/Library/Fonts`), bun for the garden frames and Chrome for PNG stills.

## License

[MIT](LICENSE)
