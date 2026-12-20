# Native Fern candidate

This is a development build of the local CLI for macOS and Linux. The release workflow still ships the TypeScript CLI. Both builds use the version in `package.json`, the same preferences, the same SQLite schema and the same loopback ports.

## Preview without starting a daemon

From the checkout root, run these commands in a terminal. Resize the terminal to 24 columns to preview the sidebar. Press `q` to exit.

```sh
./scripts/setup
./scripts/check-native
./native/target/release/fern garden --replay cli/tests/fixtures/run.jsonl
```

Set `FERN_REDUCED_MOTION=1` to hold the gardener still, or `FERN_TRUECOLOR=0` for the 256-color palette. The native build includes only the compact view. The original view is available in the TypeScript build with `--full`.

## What runs

The executable contains the launcher, viewer, loopback daemon, SQLite store, trace ingestion, worker supervisor, router, account commands and MCP relay. Bun exports the existing palette, gardener poses, prompts, consent page, picker choices and tool definitions during the build. The resulting binary runs without Bun or Node. External coding harnesses still need their own installations.

The viewer reads a bounded queue, keeps only the latest screen for its writer and emits changed rows. Idle poses wait on deadlines. The native gardener uses precomputed watering and pruning sequences in 5% growth steps. The header uses the actual reported fill. The compact viewer never requests plan usage. Codex quota reads start a temporary helper on demand. Claude and Codex drivers replace the launcher process. The Antigravity launcher remains to remove its temporary workspace on exit.

## Testing and rollout

`./scripts/check` covers TypeScript and the site. `./scripts/check-native` runs formatting, Clippy, Rust tests, a release build and offline terminal checks against the unpacked binary. It writes a host archive and checksums to `dist/native/`. No command here installs the candidate.

The native loopback test uses ephemeral ports and a fake harness in a separate process. A different `FERN_HOME` alone does **not** isolate live daemon ports. A normal launch will reuse a compatible running daemon. For an independent live test, use an isolated environment with ports 4318 and 4319 free. Never run two daemons on one database.

Before switching the release, verify all four target builds, real provider sign-in and permissions, prolonged usage, upgrade and rollback. Stop an idle daemon before changing implementations. Keep live accounts and real work out of automated tests.
