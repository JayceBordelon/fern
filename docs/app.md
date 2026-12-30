---
title: The app
description: The chat, the agents, the viewer and Settings in the desktop app.
---

The desktop app is one window: the chat with the Orchestrator in the middle, its agents on the left while they work and files on the right. It is dark unless you choose another appearance in [Settings](#settings).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/app-window-dark.svg">
  <img src="diagrams/app-window-light.svg" alt="The app window. On the left, the agent tree: the Orchestrator, an agent in progress, an agent waiting for an answer from it, and a queued task with two open dependencies. In the middle, the chat with the Orchestrator. On the right, the viewer with a diff." width="440">
</picture>

## One open chat

- Heldout keeps one chat open. The daemon runs the Orchestrator and saves the conversation on this computer, so closing the window stops nothing.
- Opening Heldout again shows the conversation. A second launch brings the open window forward.
- The folder is fixed from the first message. The effort can change between turns, and [another model](#change-the-model) can take over at any time.
- `/restart` closes it and opens an empty one with the same folder, client, model, effort and draft.
- **Settings > History > Earlier chats** lists the closed ones, each with its first message, its folder and when it was last used. A closed chat opens to be read, and nothing can be sent in it. **Back to the open chat** or **Escape** leaves it. Heldout deletes it 30 days after it was closed.
- While a turn, a handoff or [a command](#run-a-command) runs, a message waits or an agent or task is unfinished, Heldout says what `/restart` would end and asks first. A task the Orchestrator claimed itself is cancelled without asking. Done work that is not accepted doesn't hold it up, and nothing grades it afterwards.
- `/restart` also [removes the worktrees](multi-model.md#worktree-cleanup) of finished agents at once, unless something would be lost. It keeps the branches and says why a worktree stayed.
- A daemon restart ends the running reply and unfinished agents, and the Orchestrator waits for your next message. See [what a restart does](messages.md#after-a-restart).
- If the client no longer has its session, the next turn starts a new one, and the chat says that it does not know the earlier messages.
- If the folder is gone, Heldout asks you to restore it or run `/restart`.

## Send and steer

- **Enter** sends. During a reply, Codex and Claude Code can take a follow-up into the current turn. Otherwise it waits in order in the daemon, also with the window closed. It stands above the message box.
- **Cmd+Enter** (**Ctrl+Enter** on Linux) stops the reply and sends your message now.
- **Escape** stops the reply. Waiting messages stay paused until you press **Resume**.
- **Escape** does nothing while an approval or a question from the client is open. Answer it, or press the stop button. In the viewer or a menu, **Escape** closes that first.
- **Restore prompt** brings a stopped or failed request back to the editor without sending it. Partial replies stay.
- A failed turn that used no tokens is retried once. If it fails again, you get the client's error and your prompt back.
- After 60 seconds without output, Heldout offers to restart the client. It reopens the same session in a new process, and agents keep working.
- A message that may or may not have arrived is marked **Delivery not confirmed**. Check the conversation before you choose **Send again**.

### Change what you sent

- **Edit** and **Remove** work on a follow-up until the Orchestrator gets it. An open editor holds it back.
- If it left first, the window says so. Your text is then in the message box and goes out as a correction, which names the earlier message.
- Every message that you sent has **Correct** beside it when you point at it or reach it with Tab. A follow-up on its way into the current turn has **Edit** for the same.
- What was in the message box before a correction comes back after it.

### Join follow-ups

With two or more waiting follow-ups, **Join** makes one message of them. Among three or more, you choose which.

- A cheap, fast model writes it: Haiku 5.5, or Luna 6 if Haiku cannot start. With a Codex Orchestrator, Luna goes first. It gets the text of these messages and the number of their images, but no images, files, tools or chat history, and it counts toward the limits of your plan.
- You read and edit the text first. **Use this text** puts it in the place of the originals with all of their images, and **Keep the originals** drops it.
- Until it is delivered, **Undo the join** brings the originals back.
- Nothing is delivered while you choose, wait for the model or read its text. The model has 90 seconds.
- If no model can start or it fails, the follow-ups stay as they are, and the window says why.
- The result of a `!` command cannot be joined.

## Change the model

Choose another model of any client in the message box, also while the Orchestrator or its agents work. The chat, the folder, the tasks and the agents stay the same.

- The model before finishes its turn and then writes a briefing: what you want and decided, the state of the work, tasks, open questions, next steps, files and traps. The new model starts a fresh session from it. The briefing can take 5 minutes.
- **Switch now** stops the turn first. **Skip** goes on without the briefing, and **Cancel** leaves the chat to the model before.
- Agents keep working. What they and you write meanwhile goes to the new model, each message once and yours in order.
- Without a briefing, for example because the quota is used up, the new model gets a record that Heldout puts together: your messages, the last replies, the tasks and the open questions.
- A line in the chat names both models. It opens the briefing or the record, and says why Heldout had to write one.
- If the new model cannot start after a second try, the model before still leads, the chat gives the reason, and waiting messages are paused. A daemon restart during the change also leaves the chat to the model before.
- Approvals for this chat end with the change. Heldout removes what looks like a key from the text, and the new model is told that it grants no permission.
- A model that cannot start now shows the reason in the menu.

## Run a command

Start a message with `!` to run the rest as a shell command on your computer, such as `!npm login`. The field says so before you press **Enter**.

- Only the first character counts. A `!` later in the text, in an answer to an agent or in an edited follow-up stays text.
- It runs in the session's folder and in your own shell, which reads the same startup files as in a terminal. So it finds the same programs and aliases.
- The output shows while the command runs, and `https` links open in your browser. An exit code other than 0 shows at the end.
- There is no terminal. A command that asks for input gets none, and an editor or a password prompt fails. Run it in a terminal instead.
- **Escape** stops every running command with the processes it started, also while an approval is open. A second **Escape** stops the reply. Closing the window stops nothing, and there is no time limit.
- A command counts as running until everything that can still print has ended, so `!npm start &` stays under **Escape**. A program that detaches as a service of its own goes on without Heldout.
- When it ends, the Orchestrator gets the command, the exit code and the output, and answers. During a reply the result waits like a follow-up, and **Remove** keeps it from the Orchestrator.
- The Orchestrator gets the result of a command you stopped only with your next message.
- The chat and the Orchestrator get the last 30,000 characters without color codes. The whole output is then in a file, which the chat names.
- **Open the output** shows it beside the chat, with a search.
- Up to eight commands run at once. They don't [keep the computer awake](#keep-awake).
- A command ends with the daemon. The chat then shows it as interrupted, and Heldout never runs it again. The daemon waits for commands before it updates itself.

Agents cannot start a command this way. See [who can start one](account.md#who-can-start-a-command).

## Read replies

- Source links open in the viewer. Heldout asks before opening a web link.
- Lists, tables, checklists, JSON, diffs and display equations render. **Copy** keeps the original Markdown.
- The progress line shows elapsed time, tools, phases and this turn's input (↑) and output (↓) tokens. Claude's input count leaves out cache reads and writes.
- Heldout compacts a Claude session near its context limit between turns, so that your next message does not wait. Codex compacts its own sessions, usually when a turn starts.
- A turn that compacts shows **Compacting context**, which can take a minute or two. **Escape** then waits for the summary. Press it again to stop at once.

## Attach images

- Drop or paste an image, or type `/attach`. A message takes up to five images.
- Heldout shrinks large images to 5 MiB encoded and 1568 pixels on the long edge. A resized animation sends one still frame.
- Shrink images over 8000 pixels on a side or 24 megapixels yourself.
- HEIC becomes JPEG when the system supports it.
- Antigravity can't take images.

## Shortcuts

| Action | macOS | Linux |
|---|---|---|
| Send or follow up | Enter | Enter |
| New line | Shift+Enter | Shift+Enter |
| Stop the reply and send now | Cmd+Enter | Ctrl+Enter |
| Stop running commands, then the reply unless an approval or a question is open | Escape | Escape |
| Run a [shell command](#run-a-command) | ! at the start | ! at the start |
| Settings | Cmd+, | Ctrl+, |
| Show or hide the viewer | Cmd+\ | Ctrl+\ |
| Expand or restore the viewer | Cmd+Shift+\ | Ctrl+Shift+\ |
| Reply to a waiting question, or jump to the message box | Cmd+J | Ctrl+J |
| Expand or collapse tools and plans | Ctrl+O | Ctrl+O |
| Recall an earlier prompt | ↑ | ↑ |

Type `/` for `/attach`, `/model`, `/settings`, `/tools`, `/transcript` and `/restart`.

## Approvals

Heldout shows the choices each client offers. A one-time decision ends with that request. A session decision lasts as long as the client says.

| Client | What the chat handles |
|---|---|
| Codex | Questions, command and file edit approvals, permissions for one turn and MCP forms |
| Claude Code | Questions with preset or custom answers, and tool decisions under your permission settings |
| Antigravity | Step updates and replies. Approvals happen in its own client |

- Codex and Claude commands with line breaks or tabs get a full, scrollable review and a one-time approval.
- Heldout declines commands over 64 KiB, lines over 4 KiB and characters you could not see or would take for a normal space, such as zero-width characters, no-break spaces and variation selectors, except the one that gives an emoji its color. Put long text in a file, such as `gh pr create --body-file NOTES.md`.
- It also declines a command, a reason or a file name that looks sensitive: words such as `token` or `password`, URLs, and runs of 32 or more letters and digits. In a command it shows two of these for approval: `http://` addresses of `localhost`, `127.0.0.1` or `[::1]`, and the ID of the current run, which is in the folder of each of its agents. The folder of a request and the folders above a file can have any name.
- The chat says why it declined. Split the command, or do that step in the client itself.
- With Antigravity as Orchestrator, Heldout's task and agent tools run without prompting. Its own conversations and approvals are in `agy agentview`, which you run in a terminal. That list leaves out Heldout's agents, so ask Antigravity for `task_list`.
- **Permissions** in Settings lists session grants. **Clear…** restarts the client process and keeps the session and its agents.
- Codex keeps session grants in its process, so they end with it.
- Permanent rules and computer access stay in the client and your system settings. Heldout can't install plugins or grant OS access.

## Agents

- A panel on the left shows the agents that work, wait or need you, the most urgent first. Each has its task and its state, and below that its model and what it does right now. A line on the right leads to an agent from those it waits for.
- The sign of an agent moves as long as it works. Its circle fills up with the progress that the agent reports, and after a minute at the same step the line also says for how long.
- The first line has the model of the Orchestrator. A queued task shows the model that was chosen for it, and one of Claude's own subagents shows a model only if the client reports it.
- The panel is there to be watched, and nothing in it opens. A window narrower than 832 px has one line for all of them instead.
- Whoever started an agent stands above it. A message between agents shows on its way from the sender to the recipient.
- Claude's own subagents appear once they report starting, and one that never does stays out. One cut off when its agent ends shows as stopped.
- Agents whose work waits for the check of the Orchestrator share one line, such as `3 to check`.
- An agent that finished or was stopped leaves the panel at the end of the reply that took its result, and a line in the chat names it there. One that starts again comes back.
- A failed agent stays in the panel until its task runs again or is cancelled, the agent that started it has ended, or you have written since and have a reply. Then the chat names it as failed.
- Once nobody works and nothing waits for a check, the panel leaves.
- Select the name of an agent in the chat for what is known about its task: model, effort, access, estimated cost, brief, result, messages and the rubric, which is each criterion with its basis, check, grade and evidence, and what changed or went back.
- When the Orchestrator needs your decision on an agent's question, the question stands above the message box, and your next message answers it. **Write something else** sends a message of its own instead. Your answer goes to the Orchestrator, which passes it on. See [how questions travel](messages.md#questions-and-answers).

### Cost estimates

- Costs are list price estimates from recorded input and output tokens. Your bill can differ.
- They leave out the Orchestrator, Claude cache charges and plan credits.
- An agent without usage, or on a model without a price, shows no estimate. Follow-ups add to its total.

## Viewer

The viewer on the right shows files and diffs, read only. In a narrow window it covers the chat.

| It opens | As |
|---|---|
| Code in about 70 languages, and JSON | Highlighted source |
| Markdown, HTML, SVG, CSV, notebooks and minified JSON | A rendered view, with the source one switch away |
| PDF, images, audio, video and fonts | The page, picture, player or type sample |
| XLSX | Its first sheet |
| DOCX, PPTX and ODT | Their text |
| Zip and tar archives | A list of what's inside |
| Anything else | A card with its type, size and first bytes |

- The Orchestrator opens important files itself, one at a time: a critical change, a finished page or something you must judge. Ask it to open anything else.
- It never replaces what you're reading. While you read a file, or type where the viewer would cover your message, it only offers the next one with **Show**.
- Switch with **Diff** and **File**, or **Render** and **Source**. Back and forward return to earlier views.
- Select the name of an agent in the chat and choose **View changes** to see what it changed. `Cmd+\` (`Ctrl+\` on Linux) opens the viewer where you left it, at first with the changes of everybody.
- The changed files stand under their project and the author who changed them. A project is a Git repository, named by the folder of its main checkout. Two folders with the same name also show enough of the path above them. Paths start at the root of the repository, also if the chat started in a subfolder.
- Expand an edit in chat for the file's current diff.

Limits:

- Text, office files and file lists show their first 2 MiB, and notebooks their first 16 MiB. A diff over 2 MiB shows a notice.
- Media over 32 MiB gets the card. HEIC and TIFF show only where the system web view can draw them.
- Tables stop at 2,000 rows and archive lists at 2,000 entries.
- Private files, such as `.env` and keys, and links that leave the project show a notice.

How changes are measured:

- An agent with its own worktree is compared with its starting commit, including new commits and untracked files. Once its folder is removed, Heldout compares its branch.
- Edits in a shared folder show under the Orchestrator.
- The Orchestrator's changes start at your first message, so your own earlier edits and untracked files stay out, in the whole repository.
- Heldout does not always know which untracked files outside the folder of the chat are yours: the chat began before Heldout looked there, there are more than 4,000, or Git needed more than a second. New files outside that folder then stay out of the list, also those of the Orchestrator.
- An open list follows changes in the folder of the chat and in the folders of agents. For a change elsewhere in the repository, open the list again.
- Heldout keeps your uncommitted edits from that moment in `refs/heldout/<run>` until `/restart`. If Git needs more than a second to record the starting point, your own changes in the folder of the chat and your edits to tracked files can show too.

## Settings

The gear at the top opens Settings, and so does `Cmd+,` (`Ctrl+,` on Linux). **Settings**, **Personalization**, **History** and **Connections** are its tabs. They take the place of the chat, which goes on meanwhile, and **Escape** leads back to it with your draft unchanged.

| Group in Settings | What it holds |
|---|---|
| Account | Your email address, signing in and out |
| Appearance | Dark, light or like the system, and on a Mac the Dock icon while Heldout runs |
| Work | The Orchestrator's [model](#change-the-model), its effort from the next turn, and [Keep the computer awake](#keep-awake) |
| Learning | What Heldout may [keep from your work](learning.md) |
| Permissions | What you allowed for the whole chat |
| About | [Privacy](privacy.md) and Terms in your browser, and stopping Heldout |

- **Personalization** has the [notes and suggestions](learning.md#what-you-prefer).
- **History** has the **Event log** of this project to search, export or delete, the **Failure history** and the [**Earlier chats**](#one-open-chat). The Failure history counts the mistakes of agents and of the Orchestrator by model, and up to 100 grouped problems of the app with client, stage, code, time and count, never messages or paths.
- **Stop Heldout** ends the daemon, the Orchestrator and every agent, in every project. They stay stopped until you choose **Try again**, send a message or open the app again.

### Keep awake

Heldout keeps the computer awake while the Orchestrator replies or an agent's process runs, also with the window closed. Waiting for you, or a queued task, does not count.

| Option | Effect |
|---|---|
| Off | The computer sleeps as usual, and agents pause with it |
| While the lid is open (default) | No idle sleep |
| Also with the lid closed | No idle sleep, and no sleep when the lid closes |

- A computer without a lid shows **Off** and **On**.
- On a Mac, the lid closed option asks for an administrator password once and installs a small service. Choosing another option removes it.
- With the lid closed, the computer may sleep at 20% battery or less, or on a Mac under serious heat. Settings says why.
- Keep a closed computer on a hard surface, not in a bag.

## Connections

**Connections** has one section per client: whether you are signed in to it, how much of your plan is used, and its MCP servers with their status and tool counts. A client that is missing or signed out shows the command to type in a terminal.

- Press **Check** to ask a client again. Checks can start MCP servers, so check only in projects you trust.
- Antigravity does not report whether a plugin's server is connected, so it shows as **On, not tested**.
- Add and sign in to servers with each client's own commands. Heldout never copies a credential into an agent's prompt.
- Of Heldout's agents, only Antigravity agents and Claude Code agents with full access can use their client's servers.

### Handoffs

When the Orchestrator can't reach a tool, it can propose a **handoff**: one call by a new session of Codex or Claude Code.

- Review the tool, resource, recipient and arguments, then allow that client once or decline.
- That client uses its own account and rules. If its rules allow something different without asking, Heldout may notice too late.
- Read the result before you send it to the Orchestrator, or dismiss it. It stays in the chat until then, also in a new window. It is only in memory, so `/restart` or a restart of the daemon removes it.
