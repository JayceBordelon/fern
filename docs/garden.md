---
title: Garden
description: Follow runs, read plan usage and find out what Fern keeps locally.
---

When you work alone, the gardener tends a fern that grows with the session's context window. As soon as a [worker](multi-model.md) starts, its character, task and state appear in the crew list. Each row uses the available width. A track shows reported milestones. Without a total, Fern leaves out the track.

Working, Waiting, Done and Failed are separate states. A quiet worker is still working until it reports a wait. Completed rows remain available for review. The selected row shows the model when there is room. The red `! full` warning means the worker has full access. The header counts full-access workers even when you scroll past them.

Fern opens a right pane in tmux (initially 40%) and in Ghostty on macOS (the terminal's default split). Drag the divider to resize it or run `fern garden` in a pane of your own. Small panes switch to text.

| Key | Action |
| --- | --- |
| ↑ / ↓ or mouse wheel | Move through the list or scroll a page |
| 1–9 or click | Select a visible worker |
| Enter | Open or close worker details |
| P | Show or hide plan usage |
| Esc | Go back |
| q | Close just the viewer |

Find a run ID in the Daemon section of [`fern status`](../README.md#flags-and-commands). Run `fern garden --attach <run>` to follow that run or `fern garden --replay <file>` to view a recording offline.

Set `FERN_REDUCED_MOTION=1` to hold the animation still. Use `FERN_TRUECOLOR=0` for 256 colors.

Closing the pane leaves the shared daemon running between sessions.

## Desktop Garden

Run `fern desktop` to chat with the Garden alongside the conversation. Only active workers on the current run appear. Ask the driver for `task_list` to check progress and estimated costs in the conversation.

On macOS and Linux, run `fern --garden desktop` to open the standalone Garden app for this session. Fern passes `--attach <run>` to the app and starts the driver without waiting for a window. This works outside tmux and Ghostty, even if another viewer is open.

Set `FERN_DESKTOP_BIN` to the app executable to choose a specific build. Otherwise Fern looks for an executable named `fern-desktop` beside `fern`, then on `PATH`. If the app cannot start, Fern warns and continues the session.

Omit `--garden desktop` to return to the usual terminal behavior. `--no-garden` takes precedence over both modes.

## Plan usage

Press `p` to see the same plan usage as `fern status`, including the percentage used for each reported five-hour or weekly limit. If a provider has multiple quota pools, the garden shows the pool closest to its limit. Recordings omit plan usage.

## Local data

Use `fern history search` in a workspace to inspect its local activity, or `fern history export` for a page of metadata. Use `--after` with the last sequence number to continue. Confirmed preferences are available with `fern memory list` and `fern memory recall`. The private Unix socket in the state directory connects these commands and Desktop Settings to the daemon’s SQLite writer. Set `FERN_HOME` consistently across clients to choose a different root. Do not move a database while Fern is running.

Fern keeps 30 days of activity metadata and a day of garden events in [local storage](config.md#paths). Events include token counts and tool outcomes. Run and worker records include model names, task titles and optional specialties. Speech bubbles only go to live viewers. The latest waiting state stays in the daemon until the next state change or end of the turn. A provider may still retain its own tool transcript. The garden log omits prompts, replies and tool contents. See [what shared failure reports contain](account.md#share-failures).
