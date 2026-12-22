---
title: Account and data
description: Sign in, choose what to share and check sync.
---

On first launch, sign in with Google in your browser. Run `fern login` to retry a timed-out sign-in. If the daemon has an older data notice, let its workers finish and [stop it](../README.md#flags-and-commands) before retrying.

A saved session with the current notice works offline. Fern tries to renew it near expiry. Sign in again if the server rejects the session or the notice changes.

## Share failures

Notice 4 offers one optional setting, **Share failures**. It starts off. Turn it on or off with `fern pref --share-failures on|off`. The command needs a sign-in on the current notice, so run `fern login` first if it asks.

New failures inform [routing](multi-model.md#model-selection) while the daemon runs. Turn sharing on to make new reports available to other sessions and machines on your account.

Reports can contain private data. They include the task title, type, brief, what went wrong, blame, model, harness, effort, role, size and recent tool activity. In a Git worktree with a usable origin and an initial commit, Fern includes the repository location without login details and the starting and ending commit IDs. The ending ID can refer to a local snapshot of tracked changes. In other cases Fern includes output or an error and may include text file changes.

Turning sharing off blocks new uploads. Existing reports stay on your account. The app has no control to export or delete them yet. The [server API](../server/README.md#api) has routes for both. Fern purges reports older than 180 days during uploads.

## Sync

Fern loads newer preferences from your account at launch or sign-in. Default changes can sync while online. Shared failure reports upload in the background. Unsent reports expire after 30 days.

Open the Sync section of [`fern status`](../README.md#flags-and-commands) to see the last upload, pending reports and the most recent error.
