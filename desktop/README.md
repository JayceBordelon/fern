# Fern Desktop

Chat with Codex, Claude Code or Antigravity on macOS or Linux. Fern Desktop includes the Fern CLI and works without Ghostty or tmux. Install and sign in to each provider client you want to use.

Update the bundled and standalone CLI together. The desktop verifies the daemon protocol and local home before chat starts.

**Database compatibility.** The new daemon upgrades the ledger to v17. Before upgrading, finish active work, stop the old daemon and make a private backup of the database and its WAL files. An earlier build requires a matching backup. For isolated tests, set `FERN_HOME` to a new absolute directory and choose two distinct, unused ports with `FERN_HTTP_PORT` and `FERN_OTLP_PORT`.

## Start a chat

1. Open the app or run `fern desktop` from your workspace with this checkout’s CLI. If the CLI cannot find the app, set `FERN_DESKTOP_BIN` to its executable. Otherwise Fern looks for `fern-desktop` beside `fern`, then on `PATH`.
2. Type a message and press **Enter**. Fern asks for a default model, effort and workspace when needed. Change the default in **Settings** before starting a new conversation. Resumed chats stay with their original client.

Finder and the Dock use the dark green icon when Fern is closed. While Fern runs, **Settings > Dock icon** lets you follow macOS appearance with **System** or choose **Light** or **Dark**.

| Action | Control |
|---|---|
| Insert a line break | Shift+Enter |
| Send or follow up | Enter |
| Interrupt and send the new message | Cmd+Enter on macOS, Ctrl+Enter elsewhere |
| Attach an image | Drop, paste or `/attach` in a supported chat |
| Open Settings | `/settings` |
| Recall a prompt | ↑ |
| Show local commands | `/` |
| Inspect a tool | Expand it to see reported details such as the command, target, duration and exit code |
| Expand or collapse all tools and plans | Ctrl+O |
| Switch between Agents and Code | Ctrl+Backtick |
| Interrupt a reply | Escape |

Escape stops the current reply and leaves the editor open. A new message can go out immediately while earlier queued messages stay paused.

Stopped or failed turns keep partial replies. **Restore prompt** puts the request back in the editor without sending it. Fern retries once when a failed turn reports zero input and output tokens and there is no sign the request was used. A second failure shows the client’s error and returns the prompt to the editor once any newer draft has been sent.

Fern resizes large images locally to fit the 5 MiB encoded limit and a 1,568-pixel long edge. Resize images over 8,000 pixels on a side or 24 megapixels before attaching them. Fern converts HEIC to JPEG when the system supports it. Resizing an animated image sends a still frame.

Select a source link to reveal the file in your workspace. Fern asks before opening a web link. Replies support nested lists, tables, checklists, JSON, diffs and display equations. **Copy** below a reply keeps the original Markdown.

The progress line shows elapsed time, active tools and reported phases. **Thinking** is a status. The arrows show reported input (↑) and output (↓) tokens for this turn. Claude’s input count excludes separate cache reads and writes.

## Conversations and approvals

**Recent chats** stores up to 32 entries locally in the webview. New entries store a generic title, workspace path, session and run IDs, client, model and effort. The first message supplies a temporary in-memory title. The provider keeps the transcript.

Each chat keeps its own delivery position and answered question IDs even after it leaves Recent chats. When you reopen a chat, Fern checks both message streams before forwarding anything. It rebuilds pending direct reply notices from the local ledger without storing a second copy of your reply.

| Client | In chat | Reopening a chat |
|---|---|---|
| Codex | Questions, command and file edit approvals, turn-scoped permissions and MCP forms | Close the other client first. Fern can replay the saved thread. |
| Claude Code | [Streamed replies](https://code.claude.com/docs/en/agent-sdk/streaming-output), questions with selectable or custom answers, and tool decisions under your permission settings | Keeps the same process across turns. After Stop, a model or effort change, or an exit, the next message resumes the session by ID, reconnects to the run's workers and keeps Fern's tools. |
| Antigravity | Step updates and [headless replies](https://antigravity.google/docs/cli/headless/) | Continues by conversation ID on the next message. |

For Claude and Antigravity, Fern shows a continuation marker. Read earlier messages in the native client.

Codex and Claude commands with line breaks or tabs get a full scrollable review and one-time approval. Fern declines commands over 64 KiB, individual lines over 4 KiB, potentially sensitive values and hidden controls. For long descriptions, use a file argument such as `gh pr create --body-file NOTES.md`.

After an automatic decline, choose **Open client settings** or go to **Settings > Advanced > Browse sessions**. Finish the active response, open the client and select the matching conversation. Review the original request before retrying. Opening settings grants nothing.

The [Codex app server](https://developers.openai.com/codex/app-server/) reports Computer Use availability. Fern cannot install plugins or grant OS access.

In Orchestrator mode, Antigravity can start, message, inspect and stop Fern workers without prompting. This permission applies only to the current session. Antigravity can deny actions that need interactive review. Select an Antigravity model and choose **Settings > Advanced > Open Agent View** to review them.

### Local controls

**Connections** distinguishes the client’s reported connections from tools available to its workers. A provider can restrict a worker even when the desktop account is connected. Sign in through the client’s native controls. Fern never copies a credential into a worker prompt.

**Permissions** shows the scopes the client can actually offer. Review each operation before approving. A provider or operating system may still require another decision. Closing a session does not undo an operation already performed.

**Local activity** keeps up to 30 days of searchable workspace metadata. Export or delete it here. The local ledger also stores the full text of messages between agents so Fern can replay them. Exports and sync omit that text. The ledger excludes images. A crash before a metadata write commits can leave an incomplete turn. Inspect provider history before retrying an uncertain send.

**Personalization** keeps notes on this computer, scoped to this workspace or all workspaces in your Fern home. Save a preference such as “Use pnpm for package installs.” Type “Install a package” in chat. Expand **Fern recalled** to see its source, scope, matching words and estimated cost. Check only what you want this provider to receive. Nothing is selected by default. A receipt under the message lets you rate the note.

Fern offers up to three notes and about 300 tokens per direct message. Follow-ups sent during a reply and workers receive no automatic additions. A note already included in this open chat stays out of later offers. Your current instructions take priority. A negative rating suppresses a note in this workspace until you change the rating or edit the note.

**Learn from my corrections** is off by default. When enabled, Fern keeps matching sentences from your messages as local evidence. Two independent chats can produce a suggestion. Inspect the quotes and competing notes before confirming. Learning never grants access. Turning learning off stops new evidence and clears usage totals. Use **Reset** to erase corrections across workspaces, a workspace’s memory or the entire profile. This cannot retract content already sent to a provider.

The seven-day summary counts messages with selected notes, skipped offers, estimated added tokens and explicit ratings. Only the user can judge whether a note saved time. Review four weeks of local totals with `fern memory impact`. No note, correction or rating is uploaded automatically.

**Connector handoffs** start with one proposed operation. Review the destination, arguments and recipient before allowing a separate client to check for the tool. The receiving client uses its own account and native rules. If its policy allows a different action without asking, detection may come too late to prevent it. Review the result before choosing to send an update back. Use **Connections** to set up future access. A declined or uncertain action needs human review.

**Follow-ups** join the current Codex or Claude turn when possible. Claude confirms delivery when it reads the message. If the final answer has started, the follow-up opens its own turn. Other messages wait in order, including during approvals. You can edit or cancel pending messages. Restart recovery keeps identifiers and lengths locally. Re-enter the text, reattach any images and check the provider transcript before resending a message whose delivery is uncertain.

### Settings > Advanced

Start, continue or browse sessions in the client’s terminal UI inside Fern. Extra arguments go directly to the client, one per line, and can change permissions. Closing the console ends that client and returns to the draft. Closing the window ends its own chat processes. The shared daemon and independent CLI sessions can keep running.

Advanced also offers preferences, status and accounts with plan usage, failure history, sign in and sign out, command help and shutdown. **Stop Fern and all workers** affects every run.

**Desktop failures** groups up to 100 entries in `desktop-failures.json` in Fern’s state directory. Fern replaces this private file atomically. It stores only client, stage, code, latest timestamp and count. It excludes messages, paths and arguments. [Worker failure sharing](../docs/account.md#share-failures) is separate.

## Workers

The Orchestrator and active workers appear above the message box. A worker shows its role, model, state, reported progress and latest status. Its color follows its model family. Open the Orchestrator’s card to find past replies under **Finished**.

A pulse travels from sender to recipient. When two workers exchange a question, answer or note, both avatars light up. The Orchestrator receives a copy without a second pulse. After two minutes without an answer, a question travels to the Orchestrator and you can reply. Reduced motion uses static highlights.

Select a worker to see its changes in **Code**. The message button beside it opens its task, open question, final reply and messages. Escape closes the worker’s details. A question stays above the message box in either view. **Reply** answers that worker directly. See [Worker messages and activity](../docs/messages.md) for delivery and replay details.

This chat’s Orchestrator receives workers’ messages after your own follow-ups. A question or result wakes the Orchestrator immediately and brings all earlier notes from every worker in sequence order. Notes alone travel in bundles at most once every 30 seconds. Messages join a running turn when the client accepts them or start the next turn when the Orchestrator is free. A turn that a worker started names it beside the model.

- Use `fern desktop --no-orchestrator` to omit the delegation prompt.
- Use `fern desktop --attach <run>` to watch a run initially. Its terminal stays independent, and its Orchestrator receives its own messages.
- In a Fern-launched Antigravity conversation, ask for Fern’s `task_list` to see worker titles, progress, states and estimates. This requires the updated daemon. Fern uses `--no-server` and does not publish tasks to Google’s conversation store.

### Code

Choose **Code** to browse changed files by author. **All files** clears a worker filter. Select a line in the diff to read the full file there. Removed lines open the original. **← Diff** returns to the changes. Expanding an edit in chat shows the same current diff for that file.

Fern compares each worker’s Git checkout with its starting commit, including committed changes and untracked files. Shared edits appear under **Orchestrator**. Desktop keeps the Orchestrator’s starting commit and up to 2 MiB of pre-existing edits in memory for the last 32 chats. Reopening after quitting Desktop starts a new comparison for the Orchestrator. When attaching to a terminal run, Fern uses the commit from when the Orchestrator registered.

Previews are read only. Binary files, links, private files and files or patches above 512 KiB or 8,000 lines show a notice.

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

See [desktop tests](tests/chat-evaluation.md) for simulated webview runs, live checks and memory evaluation. The [regression log](tests/regressions.md) covers individual cases.
