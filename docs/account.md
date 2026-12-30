---
title: Account and data
description: Signing in with your email, what leaves your computer and what stays.
---

You sign in with Google to use Heldout. Online, Heldout keeps your email address and what the sign-in needs with it. The [Privacy](privacy.md) page says who gets what.

## Sign in

1. Open Heldout and select **Continue with Google**. In a terminal, run `heldout login`.
2. Sign in with Google in your browser. You have five minutes.
3. Go back to Heldout once the page says you're signed in.

- Until you do, the first start fills the window. If there are chats already, the sign-in takes only the place of the message box.
- **Needs a sign-in:** starting a chat, a command with `!` or a task.
- **Works without:** reading your conversation, Personalization, History and its export, `heldout status` and `heldout stop`.
- **Offline:** a saved sign-in works for as long as you like. About once a day Heldout asks the server whether it still holds. No answer changes nothing.
- **Asks again** only after you sign out, or when the server says that the sign-in was revoked or the account deleted. Agents that already work finish either way. A message that still waits stays, and you resume it after the next sign-in.
- **Sign out** is under **Settings > Account**, or run `heldout logout`.
- If an older daemon refuses the sign-in, let agents finish, stop Heldout and try again.

## What is kept online

Supabase Auth runs the sign-in and stores:

- your email address, and that Google has confirmed it
- an ID for you, and the one Google uses for your account
- when you signed in, with the IP address and the program that did
- a log of sign-ins, which names your email address, the time and the IP address
- a token that renews the sign-in, and for a short time one from Google that can only read your email address

Heldout asks Google for no name and no picture, and drops both if they arrive. It uses the email for signing in only, and never puts it into a prompt, a note or a log on your computer.

To have all of it deleted, [write to me](privacy.md#your-rights). The app cannot do it.

## What leaves your computer

| Goes to | What | When |
|---|---|---|
| Your model provider, through its own client | Prompts, attachments and the code agents read | Every message and task |
| The same provider | [Saved notes](learning.md#saved-notes) that match | With a message you tick them for, with the first one of a chat and when a model searches |
| The same provider | A [command you run with `!`](app.md#run-a-command), its exit code and up to 30,000 characters of its output | When it ends, or with your next message if you stopped it |
| The provider of a model that takes over the chat | A [briefing or a record](app.md#change-the-model) of it | When you change the model of a running chat |
| The provider of each installed client, through that client | Your sign-in with it, to read its state and plan limits | When Heldout checks which models can start, and with `heldout status` |
| Supabase, through Google | Your [email address](#what-is-kept-online) | When you sign in, and once a day the token that renews it |

Output can hold secrets, such as a token that a command prints. Run such a command in a terminal instead.

Heldout has no server for anything else, so your conversation, Event log, results of tasks, notes, corrections, ratings and failure records are never uploaded to one.

## What stays on your computer

| Data | Kept |
|---|---|
| Your conversation, with the commands you ran and the end of their output | As long as the session, and 30 days after **New chat** or `/restart` |
| The whole output of a command, if it is longer than 30,000 characters | As long as the conversation |
| Details of tool calls | 30 days |
| Messages between agents, including their replies | 30 days, longer for unread messages and questions in active runs |
| Finished task briefs and results, with their criteria and grades | 30 days, longer while a queued task depends on them |
| [Results of tasks](learning.md#results-of-tasks): prompt, model, tokens, cost, how it ended and which areas failed | 180 days, at most the 2,000 newest, or until you turn this off |
| [Failure records](learning.md#when-a-task-goes-wrong): model, kind of task, cause, fault and time, never message text | 14 days by default, longer until a plan limit resets |
| Event log, searchable and exportable in **History > Event log** | 30 days |
| File changes (relative paths and times) | 1 day |
| Telemetry events | 1 day, longer for what resumes an agent while its session is open or has open tasks |
| [Saved notes](learning.md#notes-are-files), one file each | Until you delete or reset them |
| Notes from before they were files, as a backup in `heldout.db` | Until you reset them |
| [Corrections](learning.md#suggestions-from-your-corrections) | Until you forget or reset them, at most the 200 newest per project |
| A damaged database that Heldout [set aside](config.md#where-things-live) | 30 days |
| Your sign-in: email address and the token that renews it, readable only by you | Until you sign out |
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
