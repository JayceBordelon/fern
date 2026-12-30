---
title: Heldout
description: Get the Heldout app, send your first message and find the guides.
---

Heldout is a desktop app for Claude Code, Codex and Antigravity. You talk to one Orchestrator, which queues bigger work for agents that you can watch and checks their results against written criteria. Heldout [gets smarter as you use it](learning.md): it remembers what went wrong and the preferences you save. The Orchestrator uses recent failures when it picks a model, and gets the preferences you tick with a message.

## Get the app

| System | File in the [latest release](https://github.com/JayceBordelon/heldout/releases/latest) |
|---|---|
| Mac with Apple silicon, M1 or later | `Heldout-Desktop-arm64.dmg` |
| Mac with an Intel processor | `Heldout-Desktop-x64.dmg` |
| Linux x64 | `Heldout-Desktop-linux-x64.tar.gz` |

The Mac files need macOS 13.3 or later. There is no app for Windows or for Linux on arm64. On Apple silicon, the x64 app runs only through Rosetta, which macOS 28 keeps only for some older games, and its start screen links the arm64 file.

An agent can run every step except signing in, entering your password and approving the first launch on macOS. It should ask before it replaces an existing Heldout or its data.

### macOS

First check for `/Applications/Heldout.app` or a `heldout` command you installed earlier. If you have either, follow [Upgrade](#upgrade), which brings you back to these steps.

The first line picks the file for your Mac's chip.

```sh
[ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && file=Heldout-Desktop-arm64.dmg || file=Heldout-Desktop-x64.dmg
cd "$(mktemp -d)"
curl -fLO "https://github.com/JayceBordelon/heldout/releases/latest/download/$file"
curl -fLO https://github.com/JayceBordelon/heldout/releases/latest/download/SHA256SUMS
grep " $file\$" SHA256SUMS | shasum -a 256 -c -
```

If a browser already downloaded the file, replace the first `curl` line with this one, which copies the newest file for your chip from **Downloads**:

```sh
cp "$(ls -t ~/Downloads/"${file%.dmg}"*.dmg | head -1)" "$file"
```

Go on only if the last line prints `OK`. If it doesn't, the file is incomplete or from another release, so use the `curl` line.

Open the disk image and drag **Heldout** to **Applications**, or do the same in the terminal:

```sh
mkdir mounted
hdiutil attach -nobrowse -readonly -mountpoint "$PWD/mounted" Heldout-Desktop-*.dmg
ditto "mounted/Heldout.app" "/Applications/Heldout.app"
hdiutil detach "$PWD/mounted"
plutil -extract CFBundleShortVersionString raw "/Applications/Heldout.app/Contents/Info.plist"
```

The last line prints the installed version. A copy downloaded with `curl` then opens right away. Heldout isn't signed with an Apple Developer ID, so macOS blocks the first launch of a copy downloaded in a browser:

1. Open the app once and close the warning. Do not choose **Move to Trash**.
2. In **System Settings > Privacy & Security**, under **Security**, select **Open Anyway**. The button stays for about an hour. If it is gone, open the app again.
3. Select **Open Anyway** again and enter your login password.

Each new version downloaded in a browser needs this again. If macOS says the app is damaged, download it again. Only you can approve the launch: an agent should tell you these steps and leave the quarantine flag and Gatekeeper as they are.

### Linux

First check for `~/.local/bin/heldout`. If it's there, follow [Upgrade](#upgrade), which brings you back to these steps.

The app runs on x64, where `uname -m` prints `x86_64`. It needs GTK 3 and WebKitGTK 4.1 and is built on Ubuntu 24.04, where `sudo apt install libwebkit2gtk-4.1-0` adds both.

```sh
cd "$(mktemp -d)"
curl -fLO https://github.com/JayceBordelon/heldout/releases/latest/download/Heldout-Desktop-linux-x64.tar.gz
curl -fLO https://github.com/JayceBordelon/heldout/releases/latest/download/SHA256SUMS
grep ' Heldout-Desktop-linux-x64.tar.gz$' SHA256SUMS | sha256sum -c -
```

If a browser already downloaded the file, replace the first `curl` line with this one, which copies the newest one from your downloads folder:

```sh
cp "$(ls -t "$(xdg-user-dir DOWNLOAD)"/Heldout-Desktop-linux-x64*.tar.gz | head -1)" Heldout-Desktop-linux-x64.tar.gz
```

Go on only if the last line prints `OK`. If it doesn't, the file is incomplete or from another release, so use the `curl` line.

```sh
mkdir -p ~/.local
tar -xzf Heldout-Desktop-linux-x64.tar.gz -C ~/.local
~/.local/bin/heldout --version
```

The last line prints the installed version. Then open **Heldout** from your app menu. Its menu entry needs `~/.local/bin` on your `PATH`. If it doesn't open, `ldd ~/.local/bin/heldout-desktop | grep 'not found'` names any missing library.

### Provider clients

Heldout runs Claude Code, Codex and Antigravity with your accounts. Install each one you want to use and sign in to it:

| Client | Sign in | Check the sign-in |
|---|---|---|
| [Claude Code](https://code.claude.com/docs/en/quickstart) | `claude auth login` | `claude auth status` |
| [Codex](https://learn.chatgpt.com/docs/codex/cli) | `codex login` | `codex login status` |
| [Antigravity](https://antigravity.google/docs/getting-started/?tab=cli) | `agy login` | `agy login --status` |

### Build from source

To build the app yourself on either system, follow the [local builds](../desktop/README.md#local-builds).

## First message

1. Open Heldout and [sign in](account.md#sign-in) with Google.
2. Type what you want. **Settings** picks the model and effort.
3. Press **Enter** and choose the folder to work in.
4. Watch the agents on the left, and read their changes in [Zed](app.md#zed).

Heldout keeps [one chat open](app.md#one-open-chat), so closing the window loses nothing.

## Upgrade

1. Finish active work, choose **Stop Heldout** in **Settings**, then quit. The daemon stays stopped until you open Heldout again. In a terminal, quit the app and run `heldout stop` instead. The app [brings `heldout`](config.md#command-line).
2. To keep a backup, copy `heldout.db` and, if they exist, `heldout.db-wal` and `heldout.db-shm` ([where they are](config.md#where-things-live)). Your [notes](learning.md#notes-are-files) are files in a folder of their own.
3. On a Mac, delete the old app from **Applications**.
4. Install the new version with the steps above.
5. Update a standalone `heldout` command too. Run `curl -fsSL https://heldout.app/install | sh`, or `brew upgrade heldout` if it came from Homebrew. On Linux, the app has already replaced the one in `~/.local/bin`.

If the daemon of the last version is still busy, the new window opens its session so you can answer waiting agents.

The [changelog](../CHANGELOG.md) says when an upgrade changes your data.

## Remove

1. If you chose **Also with the lid closed** in Settings, choose another option, so that the [Mac service](app.md#keep-awake) removes itself. If you delete Heldout first, sleep works as usual, and the idle service stays until you delete Heldout's state folder.
2. Finish active work, choose **Stop Heldout** in **Settings**, then quit.
3. On a Mac, delete **Heldout** from **Applications**. On Linux, run:

```sh
rm ~/.local/bin/heldout ~/.local/bin/heldout-desktop
rm ~/.local/share/applications/heldout-desktop.desktop ~/.local/share/icons/hicolor/scalable/apps/heldout-desktop.svg
```

Your settings and history [stay on your computer](config.md#where-things-live). So does `~/Heldout/workspace`, which can hold agent changes you haven't merged.

## Guides

- [How Heldout learns](learning.md): what it remembers and how to undo it.
- [The app](app.md): the chat, approvals, agents, Zed and Settings.
- [How it works](https://heldout.app/docs/how-it-works/): an interactive diagram of the processes.
- [Tasks and models](multi-model.md): tasks, acceptance, model choice and file access.
- [Agent messages](messages.md): questions, delivery and the client protocol.
- [Configuration](config.md): files, limits and the command line.
- [Account and data](account.md): what leaves your computer.
