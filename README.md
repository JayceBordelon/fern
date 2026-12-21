<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="Fern" src="assets/banner.svg" width="100%">
  </picture>
</p>

Fern brings Codex, Claude Code and Antigravity into one workspace on macOS and Linux. Chat in the desktop app or use the terminal.

## Desktop demo

![Fern checking a Python helper, with an expanded file read and three live workers](assets/png/desktop-demo.png)

In this simulated run, Astra checks how a slug helper handles repeated spaces. Expand **Read file** to see the path and duration. The Garden shows each active worker’s task, model, progress and estimated cost. It disappears when the workers finish.

[Build Fern Desktop and start a chat](desktop/README.md#local-builds).

<details>
<summary>See the terminal Garden</summary>

<img alt="Fern's terminal garden" src="assets/demo-pane.svg" width="428">

</details>

## Documentation

[Install Fern, start a session and browse the guides](https://fern-agent.com/docs).

## Flags and commands

- Pass `--new`, `--continue` or `--resume` to skip the session prompt. Put harness flags after `--`.
- Run `fern garden` to see the crew. Select a worker with the arrow keys, press Enter for details or press `p` for plan usage. Use `fern garden --attach <run>` to follow one run.
- Run `fern desktop` to chat in the current workspace.
- Pass `--garden desktop` to open the [desktop preview](desktop/README.md) for a run.
- Pass `--no-orchestrator` to skip the delegation prompt for this launch. `--no-garden` only hides the garden pane.
- Run `fern status` to see your account, default, daemon, runs, workers, quota, sync and harness logins.
- Run `fern pref` to change your default in a terminal. Without one, run `fern pref <harness> <model>`, `fern pref --clear` or `fern pref --share-failures on|off`.
- Run `fern stop` to stop workers, close garden viewers and shut down the daemon.
- Run `fern history search` or `fern memory list` from a workspace to inspect local activity or preferences.
- Run `fern --version` to check your installed version or `fern --help` to list commands.

## Read more

- [Design](DESIGN.md)
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
