# Fern Desktop

The Tauri client of the `fern` daemon, for macOS and Linux. Using it is covered in the [app guide](../docs/app.md).

## How the daemon talks to each client

The daemon runs the Orchestrator's client (`cli/src/lead.rs` and `cli/src/lead/`), and the app shows what the daemon sends.

| Client | Protocol |
|---|---|
| Codex | [App server](https://developers.openai.com/codex/app-server/), which also reports Computer Use availability |
| Claude Code | [Streaming output](https://code.claude.com/docs/en/agent-sdk/streaming-output), one process kept across turns |
| Antigravity | [Headless replies](https://antigravity.google/docs/cli/headless/), resumed by conversation ID |

- The app starts its bundled `fern` as the daemon. It checks the private API and desktop sockets in the same `FERN_HOME` before opening a session.
- During an [update](../docs/index.md), a busy older daemon can serve the window if it supports both sockets and the same protocol.
- Launched from Finder or a menu, the app finds clients on `PATH`, in `~/.local/bin`, `~/.cargo/bin`, Homebrew folders and nvm, never in a temporary folder or the folder it started in.

## Local builds

From the repository root, use Rust 1.90 or newer, a C compiler, Node 22.15 or newer and npm. Stream fixtures also need Python 3.

```sh
npm ci --prefix desktop --ignore-scripts
```

### macOS

Install the Xcode Command Line Tools. The first script builds [the page](#the-page) and `desktop/dist/Fern Desktop.app`, the second packages it.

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

## The page

`desktop/app` (React, Vite, TypeScript) is the window that ships. The build scripts build it first. A plain `cargo` command in `src-tauri` needs its `dist` folder, which `npm run --prefix desktop/app build` writes.

```text
 Rust shell ── commands, events ── src/bridge   the only module that knows Tauri
                                      │
                                  src/state     stores without React, App joins them
                                      │         src/lib: Markdown, diffs, streaming, the tree of agents
                                  src/parts     Markdown, code, signs, buttons, tips
                                      │
                         ┌────────────┼────────────┐
                   src/window    src/palette   src/screens
                   the chat and  Search        what opens over the chat,
                   the agents                  such as Settings
```

- A component reads a store with `useStore`, which renders it again only when that store changes. A streaming answer has a store of its own, so the conversation around it stays as it is.
- A screen in `list` of `src/screens/screens.ts` has an entry in Search and its keys. `src/screens/Screens.tsx` draws the one that is open.
- `src/screens/SignIn.tsx` stands in the place of the chat while `signedIn` of `src/state/app.ts` is false.
- [The rules](../heldout-app/STANDARDS.md) say how the code is written, and [the preview](../heldout-app/README.md) plays scripted chats in the same window without Rust.

| Task | Command, from the repository root |
|---|---|
| Develop with hot reload | `./desktop/scripts/dev.sh`, whose options go to the app |
| Check its types, build, rules and tests, and those of the preview | `./scripts/ci desktop-page` |
| Run it in the real shell with stand-in clients | [The automated run](tests/chat-evaluation.md#automated-run) |
| Build an app with the page before it, `desktop/ui` | `FERN_DESKTOP_UI=old ./desktop/scripts/build-macos.sh`, or `build-linux.sh` |

- `dev.sh` starts the engine it built, which would share the folder and the ports of an installed Fern. Set `FERN_HOME`, `FERN_HTTP_PORT` and `FERN_OTLP_PORT` to keep them apart.
- In development Vite sends the content security policy of `tauri.conf.json` plus what reloading needs. No build contains it.

To add a command to the bridge:

1. Write it in Rust and list it in `generate_handler!` in `src-tauri/src/main.rs`.
2. Add one line with its arguments and result to `Commands` in `app/src/bridge/bridge.ts`, or to `Events` for an event. Shared types go into `data.ts`.
3. Call `bridge.invoke` from a store, never from a component. Tests answer it with a fake bridge.

## Checks

Run from the repository root. The Linux staging test uses a synthetic executable on either host.

```sh
./scripts/ci desktop-check
```

It runs Clippy, `npm test`, the Linux staging test and the app's Rust tests. `./scripts/check desktop NAME` runs one Rust test, and `./scripts/ci lint` checks the formatting.

- [Desktop tests](tests/chat-evaluation.md): simulated webview runs, live checks and memory evaluation.
- [Regression log](tests/regressions.md): individual cases.
