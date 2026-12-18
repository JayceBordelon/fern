# Roles

Worker roles live in one file you can edit, in Fern's config dir. It holds no secret.

| OS | Config dir |
| --- | --- |
| macOS | `~/Library/Application Support/fern` (or `$XDG_CONFIG_HOME/fern` when set) |
| Linux | `$XDG_CONFIG_HOME/fern`, else `~/.config/fern` |
| Windows | `%APPDATA%\fern` |

`FERN_HOME` puts the config and the log in one folder of your choosing.

## roles.json

A role gives a worker a purpose and a prompt. Fern seeds this file from `cli/roles.default.json` on first use. You can edit, add or remove roles. Existing files still work. Fern ignores old `candidates` entries, including their default models.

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

The driver can set `role` on [worker_start](multi-model.md) to prepend that role's `preamble`. Otherwise Fern uses the role for the task if it exists. [Routing](garden.md#worker-routing) uses the task and size independently of the role.

```sh
fern roles
fern roles edit                  # open roles.json in $VISUAL or $EDITOR
fern roles add designer --purpose "Sketches the UI." --preamble "Sketch a layout and explain the choices."
```
