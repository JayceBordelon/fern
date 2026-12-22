---
title: Fern
description: Install Fern, start a session and find the user guides.
---

Fern brings Claude Code, Codex and Antigravity into one workspace in the terminal or on Desktop.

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

Run `fern status` to see your account, runs, workers and plan usage.

## Guides

- [How it works](https://fern-agent.com/docs/how-it-works/): an interactive diagram of how Fern's processes talk to each other
- [Worker messages and activity](messages.md)
- [Workers and routing](multi-model.md)
- [Configuration](config.md)
- [Account and data](account.md)
