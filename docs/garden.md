---
title: Garden
description: Follow runs, read plan usage and find out what Fern keeps locally.
---

Watch the fern grow as your session fills its context window. The gardener prunes it when Fern detects compaction. Subagents and [workers](multi-model.md) have their own model badges and milestone tracks.

Find a run ID in the Daemon section of [`fern status`](../README.md#flags-and-commands). Run `fern garden --attach <run>` to follow that run or `fern garden --replay <file>` to view a recording offline.

Closing the pane leaves the shared daemon running between sessions.

## Plan usage

The live garden shows the percentage used for each reported five-hour or weekly limit. If a provider has multiple quota pools, the garden shows the pool closest to its limit. Recordings omit plan usage.

## Local data

Fern keeps a day of garden events in [local storage](config.md#paths). Events include token counts and tool outcomes. Run and worker records include model names and task titles. The garden log omits prompts, replies and tool contents. See [what shared failure reports contain](account.md#share-failures).
