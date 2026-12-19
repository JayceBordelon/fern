---
title: Fern
description: A terminal garden for Claude Code, Codex and Antigravity, with automatic worker routing.
---

# Fern

Fern wraps Claude Code, Codex and Antigravity in one command and opens a live braille garden beside your session. The big gardener tends a fern that grows with the driver's context window and prunes it on compaction, while each subagent and worker joins as a friend in its own color with a milestone track and model badge.

## Install

```sh
curl -fsSL https://fern-agent.com/install | sh
```

This installs `fern` into `~/.local/bin` on macOS or Linux and upgrades an existing install. Homebrew users can run `brew install JayceBordelon/fern/fern`.

## First run

```sh
fern
```

On first launch, Fern signs you in with Google in your browser and presents two optional data switches (both off by default), then asks which harness and model to start with. In tmux or Ghostty on macOS it opens the garden pane on the right automatically, and elsewhere you can run `fern garden` in another pane.

See the [README](../README.md) for the full list of commands and flags.

## Guides

- [How the garden works](garden.md): the shared daemon, worker routing, plan usage, local SQLite log and privacy boundaries.
- [Many models, one garden](multi-model.md): drivers, workers, garden MCP tools, access levels and milestones.
- [Learning from checked work](feedback.md): checked worker verdicts, scoped review reminders and design tradeoffs.
- [Preferences and roles](config.md): saved defaults in `preferences.json` and worker prompts in `roles.json`.
- [Your Fern account](account.md): Google sign-in, local session storage, optional data choices, cloud sync and harness logins.
- [Design tokens and layout](../DESIGN.md): colors, glyphs, motion and pane rules.
