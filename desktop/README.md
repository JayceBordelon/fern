# Fern Desktop

The Tauri app around the Fern engine, for macOS and Linux. Using it is covered in the [app guide](../docs/app.md).

## How chat talks to each client

| Client | Protocol |
|---|---|
| Codex | [App server](https://developers.openai.com/codex/app-server/), which also reports Computer Use availability |
| Claude Code | [Streaming output](https://code.claude.com/docs/en/agent-sdk/streaming-output), one process kept across turns |
| Antigravity | [Headless replies](https://antigravity.google/docs/cli/headless/), resumed by conversation ID |

- The bundled `fern` is the engine. Chat starts only after the app checks the daemon's protocol and local home.
- Launched from Finder or a menu, the app finds clients on `PATH`, in `~/.local/bin`, `~/.cargo/bin`, Homebrew folders and nvm, never inside the chat's folder.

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
- For a demo against a running v8 daemon, build with `FERN_PREVIEW_LEDGER=1`. It reads that database read-only and prices with each worker's current model, so estimates can change.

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
npm test --prefix desktop
./desktop/tests/linux-package.sh
cd desktop/src-tauri
cargo fmt --all --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --all-features
```

- [Desktop tests](tests/chat-evaluation.md): simulated webview runs, live checks and memory evaluation.
- [Regression log](tests/regressions.md): individual cases.
