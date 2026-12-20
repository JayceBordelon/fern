---
title: Your Fern account
description: Google sign-in, local session storage, optional data choices, cloud sync and harness logins.
---

# Your Fern account

## Sign-in

Sign in with Google in your browser. If sign-in times out, run `fern login` again. If the running daemon has an older notice, let its workers finish and run `fern stop` first.

Your [saved session](config.md) works offline. When it expires, Fern tries to renew it. If the server refuses, Fern asks you to sign in again. Signing out removes the local session.

## Share failures

Notice version 4 asks for permission to save worker failures to your account. Sharing starts off. To change your choice, run `fern logout` and then `fern login`. Fern asks again when the notice changes.

With sharing off, new failures guide [worker selection](multi-model.md) until the daemon stops. With sharing on, other sessions and machines can learn from them too.

Reports include the task title, type, brief, correction or error, responsible model, harness, effort, role, size and recent tool activity. They can contain private information.

- In a Git checkout with an origin and an initial commit, Fern records the repository URL without login details and the starting and ending commit IDs. Uncommitted tracked changes can be saved as a local snapshot under `refs/fern/`.
- Otherwise a report includes the worker's reply or error. Outside Git it can also include changes to text files. Fern compresses this output to at most 64 KiB.

Turning sharing off blocks new uploads. You can still read or export existing reports. Fern purges reports older than 180 days on uploads. The [account API](../server/README.md) also supports deleting your account.

## Sync

Fern pulls newer preferences at sign-in and launch. Changes to your default sync when online. The daemon loads recent failures once per account and queues new reports locally for background upload. Unsent reports expire after 30 days.

The Sync section of `fern status` shows the last upload, queue size and most recent error. If sharing is paused, check your sharing choice.
