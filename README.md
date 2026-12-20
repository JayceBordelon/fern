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

- `fern`: picks a harness and model (or launches your saved default), wired to the garden. Choose Claude Code, Codex or Antigravity as the driver.
- `fern pref` changes your default harness and model and shows your failure sharing setting.
- `fern status`: shows your sign-in, default, daemon, live runs, workers, quota, cloud sync and harness logins.
- `fern stop`: stops every worker, closes viewers and brings the daemon down.
- Worker tools let any driver hand work to Claude, GPT or Gemini. Fern chooses the model and effort for each task unless you name a model.

## Install

```sh
curl -fsSL https://fern-agent.com/install | sh
```

That is all it needs on macOS or Linux. It puts `fern` in `~/.local/bin`, and running it again upgrades. With Homebrew, `brew install JayceBordelon/fern/fern` does the same.

For development setup and checks, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Quick start

```sh
fern
```

The first `fern` opens [sign-in and failure sharing](docs/account.md) in your browser. Then choose a harness and model, and decide whether to save them as your default.

In tmux, or in Ghostty on macOS, Fern opens the garden on the right and confirms it connected before starting the session. The chat keeps the keyboard.

Elsewhere, run `fern garden` in another pane. Fern skips the split if a garden is already open or you pass `--no-garden`. The shared daemon stays up between sessions. After an upgrade, Fern replaces the older daemon once it can confirm there are no live workers.

## Flags and commands

Pass `--new`, `--continue` or `--resume` to skip the session prompt, `--no-garden` to skip opening the garden, and `--` followed by flags for the harness, such as `fern -- --dangerously-skip-permissions`.

```sh
fern          # start your default, or pick a harness and model
fern pref     # see and change your default
fern status   # what is running and who you are signed in as
fern failures # recent failures by worker and driver model
fern stop     # bring everything down
fern login    # sign in
fern logout   # sign out
fern garden   # open the garden in another pane
fern --version # which Fern you have
```

## Read more

- [docs/multi-model.md](docs/multi-model.md): drivers, workers, automatic routing, failures and milestones.
- [docs/config.md](docs/config.md): saved preferences, config paths and where local data lives.
- [docs/garden.md](docs/garden.md): how the garden works, what it keeps and what it never reads.
- [docs/account.md](docs/account.md): signing in, the session and sharing failures.
- [DESIGN.md](DESIGN.md): every color, glyph and wiggle.
- [CONTRIBUTING.md](CONTRIBUTING.md): come plant something.

## License

[MIT](LICENSE)
