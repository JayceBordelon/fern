<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="fern, a terminal garden for coding agents" src="assets/banner.svg" width="100%">
  </picture>
</p>

A braille gardener tends a fern that grows with your agent's context window. Every worker it sends off brings a little friend in its own color, wearing a badge with its model on it. He prunes when the context is compacted. He does not do taxes.

<p align="center">
  <img alt="The fern garden pane: the big gardener tends his fern while a crew of little gardeners, one for each worker in its own color, help him grow it, each with a track over the scene that fills a milestone at a time" src="assets/demo-pane.svg" width="428">
</p>

## What it is

- `fern`: picks a harness and model (or launches your saved default), wired to the garden. Claude Code and Codex can drive. Antigravity is a worker only for now.
- `fern pref`: shows and changes your default harness and model, plus your account choices.
- `fern status`: shows your sign-in, default, daemon, live runs, workers, quota, cloud sync and harness logins.
- `fern stop`: stops every worker, closes viewers and brings the daemon down.
- Worker tools let either driver hand work to Claude, GPT or Gemini. Fern chooses the model and effort for each task unless you name a model.

## Install

```sh
curl -fsSL https://fern-agent.com/install | sh
```

That is all it needs on macOS or Linux. It puts `fern` in `~/.local/bin`, and running it again upgrades. With Homebrew, `brew install JayceBordelon/fern/fern` does the same.

Working on Fern itself? Run `./scripts/setup`, then `./scripts/check`. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

## Quick start

```sh
fern
```

The first `fern` signs you in with Google and lets you set two optional switches in your browser: personalization (your preferences) and routing optimization (how each task went and what it cost, to improve routing over time, never prompts, replies, code, files or paths). Both are free and off by default. Then it lets you pick a harness, a model and whether to save them as your default. `fern login` signs you in without launching anything, `fern logout` signs you out. [docs/account.md](docs/account.md) has the details.

In tmux, or in Ghostty on macOS, Fern opens the garden on the right and confirms it connected before starting the session. The chat keeps the keyboard.

Elsewhere, run `fern garden` in another pane. Fern skips the split if a garden is already open or you pass `--no-garden`. The shared daemon stays up between sessions. After an upgrade, Fern replaces the older daemon once it can confirm there are no live workers.

## Flags and commands

Pass `--new`, `--continue` or `--resume` to skip the session prompt, `--no-garden` to skip opening the garden, and `--` followed by flags for the harness, such as `fern -- --dangerously-skip-permissions`.

```sh
fern          # start your default, or pick a harness and model
fern pref     # see and change your default
fern status   # what is running and who you are signed in as
fern stop     # bring everything down
fern login    # sign in
fern logout   # sign out
fern garden   # open the garden in another pane
fern --version # which Fern you have
```

## Read more

- [docs/multi-model.md](docs/multi-model.md): drivers, workers, automatic routing, milestones.
- [docs/config.md](docs/config.md): saved preferences, worker roles and where they live.
- [docs/garden.md](docs/garden.md): how the garden works, what it keeps and what it never reads.
- [docs/account.md](docs/account.md): signing in, where the session lives and your two data choices.
- [DESIGN.md](DESIGN.md): every color, glyph and wiggle.
- [CONTRIBUTING.md](CONTRIBUTING.md): come plant something.

## License

[MIT](LICENSE)
