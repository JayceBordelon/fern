---
title: Preferences and roles
description: Saved harness defaults in preferences.json and worker roles in roles.json.
---

# Preferences and roles

Fern keeps your saved default and worker roles in its config dir. Neither file holds a secret.

| OS | Config dir |
| --- | --- |
| macOS | `~/Library/Application Support/fern` (or `$XDG_CONFIG_HOME/fern` when set) |
| Linux | `$XDG_CONFIG_HOME/fern`, else `~/.config/fern` |
| Windows | `%APPDATA%\fern` |

`FERN_HOME` puts the config and the log in one folder of your choosing.

## preferences.json

When you pick a harness and model on first launch and choose to save it, Fern writes `preferences.json`:

```json
{
  "harness": "claude",
  "model": "claude-opus-5-5"
}
```

`harness` is `claude`, `codex` or `agy` for Claude Code, Codex or Antigravity respectively. Run `fern pref` to inspect your saved default and account choices, pick a different default or clear it. Outside an interactive terminal, `fern pref` prints the view read-only.

## roles.json

A role gives a worker a purpose and a prompt. Fern seeds this file from `cli/roles.default.json` on first use. Edit `roles.json` directly to change, add or remove roles. Existing files still work. Fern ignores old `candidates` entries, including their default models.

```json
{
  "roles": [
    {
      "name": "reviewer",
      "purpose": "Reviews a finished diff for bugs and broken rules.",
      "preamble": "Read the diff and report correctness bugs with file and line references."
    }
  ]
}
```

The driver can set `role` on [worker_start](multi-model.md) to prepend that role's `preamble`. Otherwise Fern uses the role for the task if it exists.

Routing uses the task and size independently of the role, as [worker routing](garden.md#worker-routing) explains.
