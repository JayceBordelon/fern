---
title: Heldout
description: Get the Heldout app, send your first message and find the guides.
---

Heldout is a desktop app for Claude Code, Codex and Antigravity. You talk to one Orchestrator, which queues bigger work for agents that you can watch and checks their results against written criteria. Heldout [gets smarter as you use it](learning.md): it remembers what went wrong and the preferences you save. The Orchestrator uses recent failures when it picks a model, and gets the preferences you tick with a message.

## Get the app

| System | File in the [latest release](https://github.com/JayceBordelon/heldout/releases/latest) |
|---|---|
| Mac with Apple silicon, M1 or later | `Fern-Desktop-arm64.dmg` |
| Mac with an Intel processor | `Fern-Desktop-x64.dmg` |
| Linux x64 | `Fern-Desktop-linux-x64.tar.gz` |

The Mac files need macOS 13.3 or later. There is no app for Windows or for Linux on arm64. On Apple silicon, the x64 app runs only through Rosetta, which macOS 28 keeps only for some older games, and its start screen links the arm64 file.

An agent can run every step except signing in, entering your password and approving the first launch on macOS. It should ask before it replaces an existing Heldout or its data.

### macOS

First check for `/Applications/Fern Desktop.app` or a `fern` command you installed earlier. If you have either, follow [Upgrade](#upgrade), which brings you back to these steps.

The first line picks the file for your Mac's chip.

```sh
[ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && file=Fern-Desktop-arm64.dmg || file=Fern-Desktop-x64.dmg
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

Open the disk image and drag **Fern Desktop** to **Applications**, or do the same in the terminal:

```sh
mkdir mounted
hdiutil attach -nobrowse -readonly -mountpoint "$PWD/mounted" Fern-Desktop-*.dmg
ditto "mounted/Fern Desktop.app" "/Applications/Fern Desktop.app"
hdiutil detach "$PWD/mounted"
plutil -extract CFBundleShortVersionString raw "/Applications/Fern Desktop.app/Contents/Info.plist"
```

The last line prints the installed version. A copy downloaded with `curl` then opens right away. Heldout isn't signed with an Apple Developer ID, so macOS blocks the first launch of a copy downloaded in a browser:

1. Open the app once and close the warning. Do not choose **Move to Trash**.
2. In **System Settings > Privacy & Security**, under **Security**, select **Open Anyway**. The button stays for about an hour. If it is gone, open the app again.
3. Select **Open Anyway** again and enter your login password.

Each new version downloaded in a browser needs this again. If macOS says the app is damaged, download it again. Only you can approve the launch: an agent should tell you these steps and leave the quarantine flag and Gatekeeper as they are.

### Linux

First check for `~/.local/bin/fern`. If it's there, follow [Upgrade](#upgrade), which brings you back to these steps.

The app runs on x64, where `uname -m` prints `x86_64`. It needs GTK 3 and WebKitGTK 4.1 and is built on Ubuntu 24.04, where `sudo apt install libwebkit2gtk-4.1-0` adds both.

```sh
cd "$(mktemp -d)"
curl -fLO https://github.com/JayceBordelon/heldout/releases/latest/download/Fern-Desktop-linux-x64.tar.gz
curl -fLO https://github.com/JayceBordelon/heldout/releases/latest/download/SHA256SUMS
grep ' Fern-Desktop-linux-x64.tar.gz$' SHA256SUMS | sha256sum -c -
```

If a browser already downloaded the file, replace the first `curl` line with this one, which copies the newest one from your downloads folder:

```sh
cp "$(ls -t "$(xdg-user-dir DOWNLOAD)"/Fern-Desktop-linux-x64*.tar.gz | head -1)" Fern-Desktop-linux-x64.tar.gz
```

Go on only if the last line prints `OK`. If it doesn't, the file is incomplete or from another release, so use the `curl` line.

```sh
mkdir -p ~/.local
tar -xzf Fern-Desktop-linux-x64.tar.gz -C ~/.local
~/.local/bin/fern --version
```

The last line prints the installed version. Then open **Fern Desktop** from your app menu. Its menu entry needs `~/.local/bin` on your `PATH`. If it doesn't open, `ldd ~/.local/bin/fern-desktop | grep 'not found'` names any missing library.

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
4. Watch agents in the sidebar and open their changes in the viewer.

Heldout keeps [one chat open](app.md#one-open-chat), so closing the window loses nothing.

## Upgrade

1. Finish active work, choose **Stop Fern and all agents** under **Settings > Advanced**, then quit. The daemon stays stopped until you open Heldout again. In a terminal, quit the app and run `fern stop` instead. The app [brings `fern`](config.md#command-line).
2. Back up `fern.db` and, if they exist, `fern.db-wal` and `fern.db-shm` ([where they are](config.md#where-things-live)). You need them to go back. Your [notes](learning.md#notes-are-files) are files in a folder of their own.
3. On a Mac, move the old app out of **Applications** and keep it, in case you want to go back.
4. Install the new version with the steps above.
5. Update a standalone `fern` command too. Run `curl -fsSL https://fern-agent.com/install | sh`, or `brew upgrade fern` if it came from Homebrew. On Linux, the app has already replaced the one in `~/.local/bin`.

If a compatible older daemon is still busy, the new window opens its session so you can answer waiting agents. If the older daemon lacks the private API, finish its agents and run `fern stop` with the older CLI before reopening the app.

The [changelog](../CHANGELOG.md) says when an upgrade changes your data.

### Go back

An older version may open the newer database, but it ignores what the newer version added. Restore the backup you made before the upgrade. Anything newer is missing from it. Version 1.1.0 and older read notes from the database only, so it has those from before they became files.

1. If you chose **Also with the lid closed** in Settings, choose another option, because an older version may not remove the [Mac service](app.md#keep-awake).
2. Stop Heldout and quit, as in step 1 of the upgrade.
3. Move `fern.db`, `fern.db-wal` and `fern.db-shm` to another folder, whichever exist. Then copy the backup to their place.
4. On a Mac, delete the new app and put back the one you kept. On Linux, unpack the archive of [the older release](https://github.com/JayceBordelon/heldout/releases) as you did the new one.
5. For a standalone `fern`, name the version: `curl -fsSL https://fern-agent.com/install | FERN_VERSION=1.0.2 sh`.

## Remove

1. If you chose **Also with the lid closed** in Settings, choose another option, so that the [Mac service](app.md#keep-awake) removes itself. If you delete Heldout first, sleep works as usual, and the idle service stays until you delete Heldout's state folder.
2. Finish active work, choose **Stop Fern and all agents** under **Settings > Advanced**, then quit.
3. On a Mac, delete **Fern Desktop** from **Applications**. On Linux, run:

```sh
rm ~/.local/bin/fern ~/.local/bin/fern-desktop
rm ~/.local/share/applications/fern-desktop.desktop ~/.local/share/icons/hicolor/512x512/apps/fern-desktop.png
```

Your settings and history [stay on your computer](config.md#where-things-live). So does `~/Fern/workspace`, which can hold agent changes you haven't merged.

## Guides

- [How Heldout learns](learning.md): what it remembers and how to undo it.
- [The app](app.md): the session, approvals, sidebar, viewer and Settings.
- [How it works](https://fern-agent.com/docs/how-it-works/): an interactive diagram of the processes.
- [Tasks and models](multi-model.md): tasks, acceptance, model choice and file access.
- [Agent messages](messages.md): questions, delivery and the client protocol.
- [Configuration](config.md): files, limits and the command line.
- [Account and data](account.md): what leaves your computer.
