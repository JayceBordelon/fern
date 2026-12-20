---
title: Garden
description: Follow runs, read plan usage and find out what Fern keeps locally.
---

Watch the fern grow as your session fills its context window. The gardener prunes it when Fern detects compaction. Each [worker](multi-model.md) gets one line with a name and a status mark. A fraction shows completed milestones when there is room. `! full` means the worker has full access.

The default sidebar takes 24 columns in tmux. At 81 to 84 columns it takes 20. Below that, Fern leaves the chat alone. Open a small pane and run `fern garden` to attach manually. Press `q` to close it.

Run `fern garden --full` to see the crew, model badges and plan table. Launch with `fern --full` for the larger automatic split in tmux or Ghostty on macOS.

Find a run ID in the Daemon section of [`fern status`](../README.md#flags-and-commands). Run `fern garden --attach <run>` to follow that run or `fern garden --replay <file>` to view a recording offline.

Set `FERN_REDUCED_MOTION=1` to hold the animation still. Use `FERN_TRUECOLOR=0` for 256 colors.

Closing the pane leaves the shared daemon running between sessions.

## Plan usage

Run `fern status` to check plan usage. The full garden also shows the percentage used for each reported five-hour or weekly limit. If a provider has multiple quota pools, the garden shows the pool closest to its limit. Recordings omit plan usage. The compact viewer never requests a quota refresh. The daemon reads quotas for routing, status and full viewers.

## Local data

Fern keeps a day of garden events in [local storage](config.md#paths). Events include token counts and tool outcomes. Run and worker records include model names and task titles. The garden log omits prompts, replies and tool contents. See [what shared failure reports contain](account.md#share-failures).
