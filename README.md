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
- Worker tools: any driver can hand work to Claude or GPT models, and you pick which.
- The Claude Code mod: the same garden in a pane beside the chat, plus a greener Claude Code.

## Install

```sh
bun install -g github:JayceBordelon/fern
```

Needs [bun](https://bun.sh). Or build one file with `bun run build` and put `dist/fern` on your PATH.

## Quick start

```sh
fern profiles add work --harness claude
fern start work --tmux
```

With tmux, the harness opens on the left and the garden on the right. Without it, run `fern start work` and open `fern garden` whenever you want to watch.

Both commands start the same background daemon if needed. It stays up until you run `fern daemon stop`.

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

## Ghostty

```sh
fern start work --ghostty
```

On macOS it splits the garden in to the right. Anywhere else, split with your keybind and run `fern garden` there.

## Over SSH

```sh
fern start work --tmux
```

## Read more

- [docs/multi-model.md](docs/multi-model.md): drivers, workers, picking models, milestones.
- [docs/config.md](docs/config.md): profiles, roles and where they live.
- [docs/garden.md](docs/garden.md): how the garden works, what it keeps and what it never reads.
- [DESIGN.md](DESIGN.md): every color, glyph and wiggle.
- [CONTRIBUTING.md](CONTRIBUTING.md): come plant something.

## License

[MIT](LICENSE)
