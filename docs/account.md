---
title: Account and data
description: Signing in, what leaves your computer and what stays.
---

The app chats without a Heldout account. Signing in syncs the `fern` command's default model. The [Privacy](privacy.md) page says who gets what.

## Sign in

1. Open **Settings > Advanced**, set **Open** to **Sign in** and select **Sign in**. In a terminal, run `fern login`.
2. Sign in with Google in your browser. You have five minutes. Google sends Heldout your email, name and picture.
3. Go back to Heldout once the page says you're signed in.

- **Open Agent View** (Antigravity) under Advanced asks you to sign in too.
- A saved sign-in works offline. If the server is busy, Heldout tries again on the next check. Heldout renews it near expiry, and asks again if the server rejects it or the data notice changes.
- If an older daemon refuses the sign-in, let agents finish, stop Heldout and try again.
- At startup and sign-in, Heldout compares the server update time with the local preferences file’s modification time. It keeps the local settings on a tie. An empty default on the server never clears your local choice. A change uploads when you save it, and one saved offline uploads with your next change or sign-in.
- **Sign out** is under Advanced, or run `fern logout`.
- The app can't copy or delete your account data. [Ask for it](privacy.md#your-rights) instead.

## What leaves your computer

| Goes to | What | When |
|---|---|---|
| Your model provider, through its own client | Prompts, attachments and the code agents read | Every message and task |
| The same provider | A [command you run with `!`](app.md#run-a-command), its exit code and up to 30,000 characters of its output | When it ends, or with your next message if you stopped it |
| The provider of each installed client, through that client | Your sign-in with it, to read its state and plan limits | When Heldout checks which models can start, and with `fern status` |
| Your Heldout account | Default model and sharing setting | While signed in |

Output can hold secrets, such as a token that a command prints. Run such a command in a terminal instead.

Heldout never uploads your conversation, Event log, results of tasks, saved notes, corrections or ratings. This version uploads no [failure reports](learning.md#sharing-failure-reports) either.

## What stays on your computer

| Data | Kept |
|---|---|
| Your conversation, with the commands you ran and the end of their output | As long as the session, and 30 days after `/restart` |
| The whole output of a command, if it is longer than 30,000 characters | As long as the conversation |
| Details of tool calls | 30 days |
| Messages between agents, including their replies | 30 days, longer for unread messages and questions in active runs |
| Finished task briefs and results, with their criteria and grades | 30 days, longer while a queued task depends on them |
| [Results of tasks](learning.md#results-of-tasks): prompt, model, tokens, cost, how it ended and which areas failed | 180 days, at most the 2,000 newest, or until you turn this off |
| [Failure records](learning.md#when-a-task-goes-wrong): model, kind of task, cause, fault, time and the ID of the signed-in account, never message text | 14 days by default, longer until a plan limit resets |
| Event log, searchable and exportable in **Settings > Event log** | 30 days |
| File changes (relative paths and times) | 1 day |
| Telemetry events | 1 day, longer for what resumes an agent while its session is open or has open tasks |
| [Saved notes and corrections](learning.md#what-you-prefer) | Until you delete or reset them |
| A damaged database that Heldout [set aside](config.md#where-things-live) | 30 days |
| One-line status updates | Not stored |

The Event log, its search and its export hold metadata only, never message text or images. Providers keep their own transcripts.

## Who can read your data

Heldout trusts every program running as your user, including full-access agents. Private sockets, per-connection tokens and process checks stop accidental mix-ups, not a hostile program, which can read tokens with tools such as `ps -E`.

### Who can start a command

A command after `!` has all your rights and no sandbox, so the daemon takes one only from the window of the desktop app.

- It travels over a private socket that only your user can open. No local port, tool, hook or message between agents leads there.
- The daemon looks at the program on the other end. It must be the app beside the daemon, or in `/Applications` or `~/Applications` on a Mac.
- It refuses agents, everything they started and every process in a sandbox, so a sandboxed agent cannot get out this way.
- The same goes for a draft that starts with `!`, so nothing else can leave one in the message field.

Another program without a sandbox can already run anything as your user, and this check doesn't change that.

Other accounts on this computer cannot use Heldout’s local ports to read tasks or messages or to stop Heldout. Those requests use a socket only your account can open. The two ports accept browser sign-in callbacks with a one-time code and telemetry with a private key. An older daemon keeps its previous access rules until it stops.
