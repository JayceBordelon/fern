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
    { "name": "gpt", "harness": "codex", "config_dir": null, "label": "gpt", "permissions": "default" }
  ]
}
```

- `config_dir`: `null` is the CLI's own default. A folder isolates the login (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`).
- `label`: shown on badges.
- `permissions` (Claude only): `default` passes nothing, any Claude Code permission mode (`acceptEdits`, `auto`, `manual`, `dontAsk`, `plan`, `bypassPermissions`) is passed as `--permission-mode`, and `dangerously-skip-permissions` passes that flag. Fern never picks one for you. New profiles start at `default`.
- Codex profiles use the config in their own `CODEX_HOME`.

Commands:

```sh
fern profiles                                   # who each one is logged in as
fern profiles add side --harness claude --isolated
fern login side                                 # runs the CLI's own login
fern profiles remove side
```

`fern start` clears `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE` and every `CLAUDE_CODE_USE_*` so the profile's own login is the one used. A Claude console sign-in under `~/.config/anthropic` is shared by every profile.

## roles.json

A role is a kind of worker. The first time it is read it is seeded from `cli/roles.default.json`, and from then on it is yours: rename, add or remove anything.

```json
{
  "roles": [
    {
      "name": "reviewer",
      "purpose": "Reviews a finished diff for bugs and broken rules.",
      "preamble": "You are a reviewer. ...",
      "candidates": [
        { "provider": "openai", "model": "gpt-6.3-astra", "effort": "xhigh", "cost": "$$$$", "default": true, "when": "Adversarial review." },
        { "provider": "anthropic", "model": "claude-opus-5-5", "effort": "xhigh", "profile": "work", "when": "Routine pre-merge review." }
      ]
    }
  ]
}
```

- `provider`: `anthropic` runs on Claude Code, `openai` on Codex.
- `effort`: passed as is (`claude --effort`, Codex `model_reasoning_effort`).
- `profile`: optional, a profile name. Without one the worker runs on the CLI's default account.
- `default`: the recommended candidate, at most one per role, offered first.
- `preamble`: put before every task the role is given.

Commands:

```sh
fern roles                       # list them
fern roles edit                  # open roles.json in $VISUAL or $EDITOR
fern roles add designer --purpose "Sketches the UI." --provider anthropic --model claude-opus-5-5 --effort high --when "Most UI work."
```
