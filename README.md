# Fern

Fern brings Codex, Claude Code and Antigravity into one workspace on macOS and Linux. Chat in the desktop app or use the terminal.

## Desktop demo

![Fern checking a Python helper, with an expanded file read and three live workers](assets/png/desktop-demo.png)

In this simulated run, Astra checks how a slug helper handles repeated spaces. Expand **Read file** to see the path and duration. Ask the Orchestrator for a task list to see each worker’s model, progress and estimated cost.

[Build Fern Desktop and start a chat](desktop/README.md#local-builds).

## Documentation

[Install Fern, start a session and browse the guides](https://fern-agent.com/docs).

For an interactive diagram of how Fern's processes talk to each other, see [How it works](https://fern-agent.com/docs/how-it-works/).

## Flags and commands

- Pass `--new`, `--continue` or `--resume` to skip the session prompt. Put harness flags after `--`.
- Run `fern desktop` to chat in the current workspace.
- Pass `--no-orchestrator` to skip the delegation prompt for this launch.
- Run `fern status` to see your account, default, daemon, runs, workers, quota, sync and harness logins.
- Run `fern pref` to change your default in a terminal. Without one, run `fern pref <harness> <model>`, `fern pref --clear` or `fern pref --share-failures on|off`.
- Run `fern stop` to stop workers and shut down the daemon.
- Run `fern config set workspace <path>` to choose a root for worktrees and build caches.
- Run `fern files --run <run>` to see file changes. Add `--agent w2` to filter by worker or `--after <seq>` to continue from a sequence number.
- Run `fern history search` or `fern memory list` from a workspace to inspect local activity or preferences.
- Run `fern failures` to see recent worker failures by worker model and driver model.
- Run `fern models check` to look for model IDs that are missing from the catalog.
- Run `fern --version` to check your installed version or `fern --help` to list commands.

## Read more

- [Design](DESIGN.md)
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
