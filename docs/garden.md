---
title: How the garden works
description: Shared daemon, worker routing, plan usage, local SQLite log and privacy boundaries.
---

# The garden

Each launch gets a run ID. The garden follows the driver, its subagents and its [workers](multi-model.md) together. Use `fern garden --attach <run>` to follow one run or `fern garden --replay <file>` to play a saved recording offline.

Closing a pane leaves the local daemon running. All sessions share it, even with different `FERN_HOME` directories. If startup times out, check that ports 4318 and 4319 are free. Set `FERN_DAEMON_TIMEOUT_MS` to allow more startup time.

## What the harness reports

| Harness | Context and pruning | Plan usage |
| --- | --- | --- |
| Claude Code | Reports its context window, compaction and clears. Hooks identify subagents. | The status line supplies usage. The row disappears after five minutes without an update. |
| Codex | Fern looks up the model's context window at startup. A drop in fill over 40% signals pruning. | Some plans report only a weekly limit. |
| Antigravity | Reports token counts without a window size. | Gemini and hosted Claude have separate limits. The garden shows the pool closest to its limit. |

Plan figures show the percentage used over five hours and a week. A missing figure means the provider has yet to report it. The live pane receives updates as they arrive. Offline recordings omit plan usage.

## Local data

Fern listens on this machine only. Local clients can see run IDs, worker status, model names and usage. Fern turns off content logging in each harness. It keeps event metadata, including task titles, token counts and tool outcomes, in [local storage](config.md). Each harness manages its own history.

Fern removes events older than a day and drops old runs with no remaining events or active workers. The separate upload queue follows your [sharing choice](account.md).
