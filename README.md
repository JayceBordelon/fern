<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="fern, a terminal garden for coding agents" src="assets/banner.svg" width="100%">
  </picture>
</p>

A braille gardener tends a fern that grows with your agent's context window. Every worker it sends off brings a little friend in its own color, wearing a badge with its model on it. He prunes when the context is compacted. He does not do taxes.

<p align="center">
  <img alt="Claude Code with Fern: your message in a moss clearing, tool calls as braille leaves, and the Agents pane where a crew of little gardeners, each with a track over the scene, help the big gardener grow his fern" src="assets/preview.svg" width="100%">
</p>

## What it is

- `fern garden`: the garden in any terminal, for Claude Code, Codex, or both at once.
- `fern start`: launches a harness on the account you pick, wired to the garden.
- Worker tools let either driver hand work to Claude, GPT or Gemini. Fern chooses the model and effort for each task unless you name a model.
- The Claude Code mod: the same garden in a pane beside the chat, plus a greener Claude Code.

## Install

```sh
bun install -g github:JayceBordelon/fern
```

Needs [bun](https://bun.sh). Or build one file with `bun run build` and put `dist/fern` on your PATH.

## Quick start

```sh
fern start
```

The first `fern` signs you in with Google and lets you set two optional switches in your browser: personalization (your preferences) and routing optimization (how each task went and what it cost, so Fern can route the next one better, never prompts, replies, code, files or paths). Both are free and off by default. `fern login` signs you in without launching anything, `fern logout` signs you out. [docs/account.md](docs/account.md) has the details.

In tmux, or in Ghostty on macOS, you get the chat on the left and the garden on the right. The chat keeps the keyboard. The gardener has mittens.

Elsewhere, run `fern garden` in another pane. Fern skips the split if a garden is already open or you pass `--no-garden`. The shared daemon stays up until you run `fern daemon stop`.

## Claude Code

```sh
fern start claude
```

For subagents, clears and milestones in the garden, add the mod too. At the Claude Code prompt:

```text
/plugin install fern --marketplace JayceBordelon/fern
```

Update it later with `claude plugin update fern@fern`.

## Codex

```sh
fern start codex
```

Both run on the login you already have. Flags after `--` go to the harness, such as `fern start claude -- --dangerously-skip-permissions`.

## Read more

- [docs/multi-model.md](docs/multi-model.md): drivers, workers, automatic routing, milestones.
- [docs/config.md](docs/config.md): worker roles and where they live.
- [docs/garden.md](docs/garden.md): how the garden works, what it keeps and what it never reads.
- [docs/account.md](docs/account.md): signing in, where the session lives and your two data choices.
- [DESIGN.md](DESIGN.md): every color, glyph and wiggle.
- [CONTRIBUTING.md](CONTRIBUTING.md): come plant something.

## License

[MIT](LICENSE)
