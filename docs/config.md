---
title: Configuration
description: Manage your default harness and model, local paths and worker roles.
---

Run `fern pref` to set, change or clear your default harness and model. Without a terminal, run `fern pref <harness> <model>`, `fern pref --clear` or `fern pref --share-failures on|off`. Fern saves the default and your [sharing setting](account.md#share-failures) in `preferences.json`.

## Paths

The config directory holds `preferences.json` and the private `session.json`. The state directory holds `fern.db` and `daemon.log`.

| OS | Config default | State default |
| --- | --- | --- |
| macOS | `~/Library/Application Support/fern` | `~/Library/Application Support/fern` |
| Linux | `~/.config/fern` | `~/.local/state/fern` |

Set `XDG_CONFIG_HOME` to use its `fern` subdirectory for config. On Linux, `XDG_STATE_HOME` works the same way for state. Set `FERN_HOME` to put both in one directory on a local disk.

## Desktop executable

Set `FERN_DESKTOP_BIN` to the path of the Desktop executable to choose which build `fern desktop` launches. On macOS point it at the executable inside the app bundle. With no override, Fern looks for an executable named `fern-desktop` beside the CLI and then on `PATH`.

## Workspace

Fern creates `~/Fern/workspace` on first use. Choose a different root with `fern config set workspace <path>`. The `FERN_WORKSPACE` environment variable takes precedence. Use `fern config get workspace` to see the active root.

Keep checkouts under `repos/<owner>/<repo>`. Fern never prunes this directory. Cargo builds in each checkout's own `target/`. The Orchestrator and workers share `runs/<run>/tmp` for temporary files. It survives daemon restarts and is removed when the Orchestrator disconnects and its workers have finished. Fern prunes managed runs after seven days and reports worktrees it kept because of outstanding changes or unmerged commits.

## Free space for workers

Fern checks the worker’s workspace volume before every start or resume. To change the default of 5 GB for Desktop or the CLI, put a whole number of decimal gigabytes in `config.json` in the config directory.

```json
{"min_free_gb": 8}
```

The daemon rereads this local setting before each launch. A daemon started with `FERN_MIN_FREE_GB` uses that value first. Zero disables the minimum.

## Worker roles

Ask the Orchestrator to call `roles_list` to see the built-in roles. Fern adds the role's instructions to the worker's brief. To override the role chosen for the task type, pass `role` to [`worker_start`](multi-model.md#fern-tools).
