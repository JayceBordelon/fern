# Fern Desktop

Chat with Codex, Claude Code or Antigravity on macOS or Linux. Fern Desktop includes the Fern CLI and works without Ghostty or tmux. Install and sign in to each provider client you want to use.

**Database compatibility.** Opening a v8 database with the new Fern daemon upgrades it to v9. Older versions reject v9. Test upgrades on a disposable database with a separate `FERN_HOME`. Check ports 4318 and 4319 first. Changing `FERN_HOME` alone can still connect you to a running daemon.

## Start a chat

1. Open the app or run `fern desktop` from your workspace with this checkout’s CLI. See [launch options](../docs/garden.md#desktop-garden) if the CLI cannot find the app.
2. Select the model beside **Send** to open **Settings**. Choose a model and reasoning effort. The model selects the client.
3. Type a request and press **Enter**. Fern asks for a workspace if needed. The folder sets the working directory. Use **New chat** to change the workspace or client.

On macOS, **Settings > Dock icon** changes the running app’s Dock icon. **System** follows macOS appearance. **Light** and **Dark** stay fixed. The app on disk keeps the default light artwork.

| Action | Control |
|---|---|
| Insert a line break | Shift+Enter |
| Recall a prompt | ↑ |
| Show local commands | `/` |
| Inspect a tool | Expand it to see reported details such as the command, target, duration and exit code |
| Expand or collapse all tools and plans | Ctrl+O |
| Interrupt a reply | Escape |

Stopped or failed turns keep partial replies. **Restore prompt** puts the request back in the editor without sending it.

Select a source link to reveal the file in your workspace. Fern asks before opening a web link. Replies support nested lists, tables, checklists, JSON, diffs and display equations. **Copy** below a reply keeps the original Markdown.

The progress line shows elapsed time, active tools and reported phases. **Thinking** is a status. The arrows show reported input (↑) and output (↓) tokens for this turn. Claude’s input count excludes separate cache reads and writes.

## Conversations and approvals

**Recent chats** stores up to 32 entries locally in the webview. Each includes a title taken from the first message, workspace path, session and run IDs, client, model and effort. The provider keeps the transcript.

| Client | In chat | Reopening a chat |
|---|---|---|
| Codex | Questions, command and file edit approvals, turn-scoped permissions and MCP forms | Close the other client first. Fern can replay the saved thread. |
| Claude Code | [Streamed replies](https://code.claude.com/docs/en/agent-sdk/streaming-output) and tool decisions under your permission settings | Continues by session ID on the next message. |
| Antigravity | Step updates and [headless replies](https://antigravity.google/docs/cli/headless/) | Continues by conversation ID on the next message. |

For Claude and Antigravity, Fern shows a continuation marker. Read earlier messages in the native client.

Fern declines Codex prompts it cannot fully display. The [Codex app server](https://developers.openai.com/codex/app-server/) reports Computer Use availability. Fern cannot install plugins or grant OS access.

Antigravity can deny actions that need interactive review. Select an Antigravity model and choose **Settings > Advanced > Open Agent View** to review them.

### Settings > Advanced

Start, continue or browse sessions in the client’s terminal UI inside Fern. Extra arguments go directly to the client, one per line, and can change permissions. Closing the console ends that client and returns to the draft. Closing the window ends its own chat processes. The shared daemon and independent CLI sessions can keep running.

Advanced also offers accounts, preferences, plan usage and shutdown. **Stop Fern and all workers** affects every run.

**Desktop failures** groups up to 100 entries in `desktop-failures.json` in Fern’s state directory. Fern replaces this private file atomically. It stores only client, stage, code, latest timestamp and count. It excludes messages, paths and arguments. [Worker failure sharing](../docs/account.md#share-failures) is separate.

## Garden

Chat shows only workers active on its run. Select a worker for its task, model and estimated cost. Escape closes the inspector. The standalone Garden also shows waiting and completed tasks in **Run history**. Pausing motion keeps labels live. Reduced motion starts the Garden paused. Speech bubbles last up to four seconds.

- Use `fern desktop --no-orchestrator` to omit the delegation prompt.
- Use `fern desktop --attach <run>` to watch a run initially. Its terminal stays independent.
- In a Fern-launched Antigravity conversation, ask for Garden’s `task_list` to see worker titles, progress, states and estimates. This requires the updated daemon. Fern uses `--no-server` and does not publish tasks to Google’s conversation store.

### Worker estimates

Worker costs are list price estimates for recorded input and output. Your bill can differ. Totals exclude the main chat, separate Claude cache charges and plan credits. Missing usage or rates leave the estimate pending. Resumed tasks keep their totals. Each usage event counts once.

The v9 daemon saves each new estimate with its usage event. Previously unpriced rows stay unpriced.

## Local builds

From the repository root, use Rust 1.90 or newer, a C compiler, Node 22.15 or newer and npm. Stream fixtures also need Python 3.

```sh
npm ci --prefix desktop --ignore-scripts
```

### macOS

Install the Xcode Command Line Tools. The first command builds `desktop/dist/Fern Desktop.app`. The second packages it.

```sh
./desktop/scripts/build-macos.sh
./desktop/scripts/package-macos.sh
```

Finder launches search standard binary directories, `~/.local/bin`, `~/.cargo/bin` and installed NVM versions.

The packager creates a chip-specific disk image and SHA-256 file without overwriting prior packages. It mounts the image read-only, checks signatures and the Applications shortcut, and compares both executables. Local builds use ad hoc signing. Public releases still need Developer ID signing, notarization and hosting.

The [download page](../site/download.html) checks for `/downloads/Fern-Desktop-arm64.dmg` for Apple silicon. Its curl command installs the CLI.

See [issue #20](https://github.com/JayceBordelon/fern/issues/20) for Intel Macs.

For a local demo with a running v8 daemon, build a separate preview with `FERN_PREVIEW_LEDGER=1 ./desktop/scripts/build-macos.sh`. Its estimate reader opens the v8 database read-only and uses each worker’s current model. Changing models can change historical estimates.

### Linux

Use a graphical session with GTK 3 and WebKitGTK 4.1 development packages and `pkg-config`. Fetch both sets of locked crates on the target machine before the offline build.

```sh
cargo fetch --locked
cargo fetch --locked --manifest-path desktop/src-tauri/Cargo.toml
./desktop/scripts/build-linux.sh
./desktop/dist/linux/bin/fern-desktop
```

The script stages both executables, a desktop entry and an icon in `desktop/dist/linux`. The entry expects `fern-desktop` on `PATH`.

## Checks

Run the automated checks from the repository root. The Linux staging test uses a synthetic executable on either host.

```sh
npm test --prefix desktop
./desktop/tests/linux-package.sh
cd desktop/src-tauri
cargo fmt --all --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --all-features
```

The [automated webview run](tests/chat-evaluation.md#automated-webview-run) exercises the app with simulated clients.

See the [regression log](tests/regressions.md) for individual cases.

The [desktop evaluation](tests/chat-evaluation.md) separates the design review from the live formatting and connection checks.
