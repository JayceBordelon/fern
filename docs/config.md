---
title: Preferences and roles
description: Saved harness defaults in preferences.json and worker roles in roles.json.
---

# Configuration and paths

The config directory holds `preferences.json` and your private `session.json`. The state directory holds `fern.db` and `daemon.log`.

| OS | Config dir | State dir |
| --- | --- | --- |
| macOS | `$XDG_CONFIG_HOME/fern` when set, else `~/Library/Application Support/fern` | `~/Library/Application Support/fern` |
| Linux | `$XDG_CONFIG_HOME/fern`, else `~/.config/fern` | `$XDG_STATE_HOME/fern`, else `~/.local/state/fern` |
| Windows | `%APPDATA%\fern` | `%LOCALAPPDATA%\fern` |

`FERN_HOME` puts both config and state files in one folder and must be on a local disk.

## preferences.json

Fern saves your default driver and [sharing choice](account.md) together.

```json
{
  "version": 2,
  "harness": "claude",
  "model": "claude-opus-5-5",
  "share_failures": false
}
```

Use `claude`, `codex` or `agy` for `harness` and the exact model ID for `model`. Clear both to `null` to pick a driver on each launch.

## Worker roles

Fern ships seven roles. Each supplies a short instruction before the worker's brief. The task selects the role unless you specify one in [worker_start](multi-model.md).
