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

- `fern garden`: the garden in any terminal, for Claude Code, Codex, Antigravity, or all at once.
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
fern profiles add work --harness claude
fern start work
```

The first `fern start` signs you in to Fern with Google in your browser, then asks two separate questions: whether to sync your memories and whether to share usage traces (counts, models, tools and outcomes, never prompts, code or files). Both are free and optional. `fern logout` signs you out. [docs/account.md](docs/account.md) has the details.

In tmux, or in Ghostty on macOS, you get the chat on the left and the garden on the right. The chat keeps the keyboard. The gardener has mittens.

Elsewhere, run `fern garden` in another pane. Fern skips the split if a garden is already open or you pass `--no-garden`. The shared daemon stays up until you run `fern daemon stop`.

## Claude Code

```sh
fern profiles add work --harness claude
fern start work
```

For subagents, clears and milestones in the garden, add the mod too. At the Claude Code prompt:

```text
/plugin install fern --marketplace JayceBordelon/fern
```

Update it later with `claude plugin update fern@fern`.

## Codex

```sh
fern profiles add gpt --harness codex
fern start gpt
```

## Antigravity

```sh
fern agy
```

The first run adds a profile named `agy`. `fern profiles add <name> --harness agy` and `fern start <name>` work too. agy reads MCP servers only from its own user-level config, so Fern registers `garden` there with `agy mcp add` each time it starts agy.

## Read more

- [docs/multi-model.md](docs/multi-model.md): drivers, workers, automatic routing, milestones.
- [docs/config.md](docs/config.md): profiles, roles and where they live.
- [docs/garden.md](docs/garden.md): how the garden works, what it keeps and what it never reads.
- [docs/account.md](docs/account.md): signing in, where the session lives and your two data choices.
- [DESIGN.md](DESIGN.md): every color, glyph and wiggle.
- [CONTRIBUTING.md](CONTRIBUTING.md): come plant something.

## License

[MIT](LICENSE)
