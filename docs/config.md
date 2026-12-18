# Profiles and roles

Two files you can edit, both in Fern's config dir. Neither holds a secret.

| OS | Config dir |
| --- | --- |
| macOS | `~/Library/Application Support/fern` (or `$XDG_CONFIG_HOME/fern` when set) |
| Linux | `$XDG_CONFIG_HOME/fern`, else `~/.config/fern` |
| Windows | `%APPDATA%\fern` |

`FERN_HOME` puts the config and the log in one folder of your choosing.

## profiles.json

A profile is an account for one harness.

```json
{
  "profiles": [
    { "name": "work", "harness": "claude", "config_dir": null, "label": "work", "permissions": "default" },
    { "name": "side", "harness": "claude", "config_dir": "/path/to/a/folder", "label": "side", "permissions": "acceptEdits" },
    { "name": "gpt", "harness": "codex", "config_dir": null, "label": "gpt", "permissions": "default" },
    { "name": "agy", "harness": "agy", "config_dir": null, "label": "agy", "permissions": "default" }
  ]
}
```

- `config_dir`: `null` is the CLI's own default. A folder isolates the login (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`).
- `label`: shown on badges.
- `permissions` (Claude only): `default` passes nothing, any Claude Code permission mode (`acceptEdits`, `auto`, `manual`, `dontAsk`, `plan`, `bypassPermissions`) is passed as `--permission-mode`, and `dangerously-skip-permissions` passes that flag. Fern never picks one for you. New profiles start at `default`.
- Codex profiles use the config in their own `CODEX_HOME`.
- agy profiles always use agy's own login and settings. agy has no setting for its config dir, so `config_dir` must be `null` and `--isolated` and `--dir` are refused. `agy login --status` reports only signed in or not, so `fern profiles` shows no email, org or plan for them.

Commands:

```sh
fern profiles                                   # who each one is logged in as
fern profiles add side --harness claude --isolated
fern agy                                        # starts the profile named agy, adding it first
fern login side                                 # runs the CLI's own login
fern profiles remove side
```

`fern start` clears `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE` and every `CLAUDE_CODE_USE_*` so the profile's own login is the one used. A Claude console sign-in under `~/.config/anthropic` is shared by every profile.

## roles.json

A role gives a worker a purpose and a prompt. Fern seeds this file from `cli/roles.default.json` on first use. You can edit, add or remove roles. Existing files still work. Fern ignores old `candidates` entries, including their default models and profiles.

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

The driver can set `role` on [worker_start](multi-model.md) to prepend that role's `preamble`. Otherwise Fern uses the role for the task if it exists. Set `profile` on the call to run under a particular account. [Routing](garden.md#worker-routing) uses the task and size independently of the role.

```sh
fern roles
fern roles edit                  # open roles.json in $VISUAL or $EDITOR
fern roles add designer --purpose "Sketches the UI." --preamble "Sketch a layout and explain the choices."
```
