<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg">
    <img alt="Fern" src="assets/banner.svg" width="100%">
  </picture>
</p>

<p align="center">
  <img alt="Fern's terminal garden" src="assets/demo-pane.svg" width="428">
</p>

Fern ships as one Rust executable for macOS and Linux. The default garden is a narrow sidebar with a small animated gardener and worker names.

## Documentation

[Install Fern, start a session and browse the guides](https://fern-agent.com/docs).

## Flags and commands

- Pass `--new`, `--continue` or `--resume` to skip the session prompt. Put harness flags after `--`.
- The compact garden shows one gardener and a row per worker. Run `fern garden --attach <run>` to follow one run, or `fern garden --full` for the crew and plan table. Pass `--full` at launch to open that view.
- Pass `--no-orchestrator` to skip the delegation prompt for this launch. `--no-garden` only hides the garden pane.
- Run `fern status` to see your account, default, daemon, runs, workers, quota, sync and harness logins.
- Run `fern pref` to change your default in a terminal. Without one, run `fern pref <harness> <model>`, `fern pref --clear` or `fern pref --share-failures on|off`.
- Run `fern stop` to stop workers, close garden viewers and shut down the daemon.
- Run `fern --version` to check your installed version or `fern --help` to list commands.

## Read more

- [Design](DESIGN.md)
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
