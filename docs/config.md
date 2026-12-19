# Configuration and paths

Fern stores one user configuration file (`preferences.json`) and one private sign-in session (`session.json`, mode 0600) in its config directory, and its local log (`fern.db` and `daemon.log`) in its state directory.

| OS | Config dir | State dir |
| --- | --- | --- |
| macOS | `$XDG_CONFIG_HOME/fern` when set, else `~/Library/Application Support/fern` | `~/Library/Application Support/fern` |
| Linux | `$XDG_CONFIG_HOME/fern`, else `~/.config/fern` | `$XDG_STATE_HOME/fern`, else `~/.local/state/fern` |
| Windows | `%APPDATA%\fern` | `%LOCALAPPDATA%\fern` |

`FERN_HOME` puts both config and state files in one folder and must be on a local disk.

## preferences.json

`preferences.json` holds your default driver and whether you share worker failures. It holds no secrets and syncs to your account through `PUT /v1/preferences` and `GET /v1/preferences`.

```json
{
  "version": 2,
  "harness": "claude",
  "model": "claude-opus-5-5",
  "share_failures": false
}
```

- `version` is `2`.
- `harness` is `claude`, `codex`, `agy` or `null` when no default is set.
- `model` is a catalog model id from `cli/models.json` or `null` when `harness` is `null`.
- `share_failures` is `true` or `false`, set on the sign-in consent page.

Run `fern pref` to inspect your default and sharing setting, change the default or clear it. Outside an interactive terminal, `fern pref` prints the view read-only.

## Worker roles

Worker roles (`researcher`, `explorer`, `implementer`, `implementer-hard`, `reviewer`, `long-horizon`, `quick-lookup`) ship inside Fern from `cli/roles.default.json`. There is no user `roles.json` file to edit or sync. Call `roles_list` to list them, or pass `role` on [worker_start](multi-model.md) to pick a preamble explicitly.
