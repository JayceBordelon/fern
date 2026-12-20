---
title: Fern
description: Install Fern, start a session and find the user guides.
---

Fern connects your coding agent to a live terminal garden.

## Install

Install on macOS or Linux. The script puts `fern` in `~/.local/bin`. Run it again to upgrade.

```sh
curl -fsSL https://fern-agent.com/install | sh
```

With Homebrew, run `brew install JayceBordelon/fern/fern`.

## First run

Run this in an interactive terminal.

```sh
fern
```

Follow the [sign-in prompt](account.md) if it appears.

Choose Claude Code, Codex or Antigravity and a model if you have no saved default. Fern uses your harness login. Choose whether to save your selection, then start or resume a session.

In tmux, Fern opens a narrow garden on the right and leaves focus in the chat when there is room. In Ghostty or another terminal, open a narrow pane and run `fern garden`. Fern skips opening a pane if a garden is already open or you pass `--no-garden`.

## Guides

- [Garden](garden.md)
- [Workers and routing](multi-model.md)
- [Configuration](config.md)
- [Account and data](account.md)
