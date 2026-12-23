# Fern Desktop

The Tauri client of the `fern` daemon, for macOS and Linux. Using it is covered in the [app guide](../docs/app.md).

## How the daemon talks to each client

The daemon runs the Orchestrator's client (`cli/src/lead.rs` and `cli/src/lead/`), and the app shows what the daemon sends.

| Client | Protocol |
|---|---|
| Codex | [App server](https://developers.openai.com/codex/app-server/), which also reports Computer Use availability |
| Claude Code | [Streaming output](https://code.claude.com/docs/en/agent-sdk/streaming-output), one process kept across turns |
| Antigravity | [Headless replies](https://antigravity.google/docs/cli/headless/), resumed by conversation ID |

- The app starts its bundled `fern` as the daemon and connects only to one with the same version, protocol and `FERN_HOME`.
- An older daemon that still runs agents keeps running, and the app connects when they finish.
- Launched from Finder or a menu, the app finds clients on `PATH`, in `~/.local/bin`, `~/.cargo/bin`, Homebrew folders and nvm, never in a temporary folder or the folder it started in.

## Local builds

From the repository root, use Rust 1.90 or newer, a C compiler, Node 22.15 or newer and npm. Stream fixtures also need Python 3.

```sh
npm ci --prefix desktop --ignore-scripts
```

### macOS

Install the Xcode Command Line Tools. The first script builds `desktop/dist/Fern Desktop.app`, the second packages it.

```sh
./desktop/scripts/build-macos.sh
./desktop/scripts/package-macos.sh
```

- The packager writes a chip-specific disk image and SHA-256 file and never overwrites earlier ones.
- It mounts the image read-only, checks signatures and the Applications shortcut, and compares both executables.
- Builds are signed ad hoc, without an Apple developer account.

### Linux

Use a graphical session with the GTK 3 and WebKitGTK 4.1 development packages and `pkg-config`. Fetch both sets of locked crates on the target machine before the offline build.

```sh
cargo fetch --locked
cargo fetch --locked --manifest-path desktop/src-tauri/Cargo.toml
./desktop/scripts/build-linux.sh
./desktop/dist/linux/bin/fern-desktop
```

The script stages both executables, a desktop entry and an icon in `desktop/dist/linux`. The entry expects `fern-desktop` on `PATH`. Releases ship it prebuilt as `Fern-Desktop-linux-x64.tar.gz`.

## Checks

Run from the repository root. The Linux staging test uses a synthetic executable on either host.

```sh
./scripts/ci desktop-check
```

It runs Clippy, `npm test`, the Linux staging test and the app's Rust tests. `./scripts/check desktop NAME` runs one Rust test, and `./scripts/ci lint` checks the formatting.

- [Desktop tests](tests/chat-evaluation.md): simulated webview runs, live checks and memory evaluation.
- [Regression log](tests/regressions.md): individual cases.
