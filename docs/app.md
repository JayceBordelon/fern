---
title: The app
description: The chat, the agents, the viewer and Settings in the desktop app.
---

The desktop app is one window: the chat with the Orchestrator in the middle, its agents on the left while they work and files on the right. It is dark unless you choose the light appearance in Search.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/app-window-dark.svg">
  <img src="diagrams/app-window-light.svg" alt="The app window. On the left, the agent tree: the Orchestrator, an agent in progress, an agent waiting for an answer from it, and a queued task with two open dependencies. In the middle, the chat with the Orchestrator. On the right, the viewer with a diff." width="440">
</picture>

## One open chat

- Heldout keeps one chat open. The daemon runs the Orchestrator and saves the conversation on this computer, so closing the window stops nothing.
- Opening Heldout again shows the conversation. A second launch brings the open window forward.
- The folder and the client are fixed from the first message. The model and effort can change between turns.
- **New chat** and `/restart` close it and open an empty one with the same folder, client, model, effort and draft.
- **Search** lists the open chat and the closed ones, by the first message in each. A closed chat opens to be read, and nothing can be sent in it. Heldout deletes it 30 days after it was closed.
- While a turn, a handoff or [a command](#run-a-command) runs, a message waits or an agent or task is unfinished, Heldout says what a new chat would end and asks first. A task the Orchestrator claimed itself is cancelled without asking. Done work that is not accepted doesn't hold it up, and nothing grades it afterwards.
- A new chat also [removes the worktrees](multi-model.md#worktree-cleanup) of finished agents at once, unless something would be lost. It keeps the branches and says why a worktree stayed.
- A daemon restart ends the running reply and unfinished agents, and the Orchestrator waits for your next message. See [what a restart does](messages.md#after-a-restart).
- If the client no longer has its session, the next turn starts a new one, and the chat says that it does not know the earlier messages.
- If the folder is gone, Heldout asks you to restore it or run `/restart`.

## Send and steer

- **Enter** sends. During a reply, Codex and Claude Code can take a follow-up into the current turn. Otherwise it waits in order in the daemon, also with the window closed, and you can edit or cancel it.
- **Cmd+Enter** (**Ctrl+Enter** on Linux) stops the reply and sends your message now.
- **Escape** stops the reply. Waiting messages stay paused until you press **Resume**.
- **Escape** does nothing while an approval or a question from the client is open. Answer it, or press the stop button. In the viewer or a menu, **Escape** closes that first.
- **Restore prompt** brings a stopped or failed request back to the editor without sending it. Partial replies stay.
- A failed turn that used no tokens is retried once. If it fails again, you get the client's error and your prompt back.
- After 60 seconds without output, Heldout offers to restart the client. It reopens the same session in a new process, and agents keep working.
- A message that may or may not have arrived is marked **Delivery not confirmed**. Check the conversation before you choose **Send again**.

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
| Search chats and actions | Cmd+K | Ctrl+K |
| New chat | Cmd+N | Ctrl+N |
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
- With Antigravity as Orchestrator, Heldout's task and agent tools run without prompting. To see Antigravity's conversations and approvals, choose **Settings > Advanced > Open Agent View**.
- Agent View does not list Heldout's agents, so ask Antigravity for `task_list`.
- **Permissions** in Settings lists session grants. **Clear session grants** restarts the client process and keeps the session and its agents.
- Codex keeps session grants in its process, so they end with it.
- Permanent rules and computer access stay in the client and your system settings. Heldout can't install plugins or grant OS access.

## Agents

- While agents work, a panel on the left shows each one with its task, its state, what it does right now and whom it waits for. It is there to be watched, and nothing in it opens. A window narrower than 832 px has one line for all of them instead.
- Whoever started an agent stands above it. A message between agents shows on its way from the sender to the recipient.
- Claude's own subagents appear once they report starting. One cut off when its agent ends shows as stopped.
- When the last one is done, the panel leaves, and a line in the chat names them. A failed agent stays in the panel as long as others still work.
- Select the name of an agent in the chat for what is known about its task: model, effort, access, estimated cost, brief, result, messages and the rubric, which is each criterion with its basis, check, grade and evidence, and what changed or went back.
- When the Orchestrator needs your decision on an agent's question, the question stands above the message box, and your next message answers it. **Write something else** sends a message of its own instead. Your answer goes to the Orchestrator, which passes it on. See [how questions travel](messages.md#questions-and-answers).

### Cost estimates

- Costs are list price estimates from recorded input and output tokens. Your bill can differ.
- They leave out the Orchestrator, Claude cache charges and plan credits.
- An agent without usage, or on a model without a price, shows no estimate. Follow-ups add to its total.

## Viewer

The viewer on the right shows files and diffs, read only.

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
- Select the name of an agent in the chat and choose **View changes** to see what it changed, grouped by author.
- Expand an edit in chat for the file's current diff. Select a line to read the file, and **← Diff** to return. Removed lines open the original.

Limits:

- Text, office files and file lists show their first 2 MiB, and notebooks their first 16 MiB. A diff over 2 MiB shows a notice.
- Media over 32 MiB gets the card. HEIC and TIFF show only where the system web view can draw them.
- Tables stop at 2,000 rows and archive lists at 2,000 entries.
- Private files, such as `.env` and keys, and links that leave the workspace show a notice.

How changes are measured:

- An agent with its own worktree is compared with its starting commit, including new commits and untracked files. Once its folder is removed, Heldout compares its branch.
- Edits in a shared folder show under the Orchestrator.
- The Orchestrator's changes start at your first message, so your own earlier edits and untracked files stay out.
- Heldout keeps your uncommitted edits from that moment in `refs/fern/<run>` until `/restart`. If Git needs more than a second to record the starting point, your own changes can show too.

## Settings

| Setting | What it changes |
|---|---|
| Model, Reasoning effort | The Orchestrator's, from the next turn |
| Appearance | Dark, or Light on request |
| Keep awake while agents work | See [Keep awake](#keep-awake) |
| Dock icon (macOS) | The icon while Heldout runs: System, Light or Dark |
| Workspace | The session's folder, until the first message |
| MCP servers | What each client reports, and which agents can use it |
| Permissions | Session grants |
| Personalization | [Saved notes and corrections](learning.md#what-you-prefer), the folder with the notes, whether the Orchestrator saves some, and whether Heldout keeps [results of tasks](learning.md#results-of-tasks) |
| Event log | Search, export or delete what Heldout recorded in this workspace. Deleting includes the results of its project's tasks |
| Advanced | Status, preferences, failures, signing out and stopping Heldout |
| Privacy, Terms | Open [Privacy](privacy.md) or Terms in your browser |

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

## MCP servers and handoffs

**Settings > MCP servers** has one section per client, with its servers, their status and their tool counts.

- Press **Check** to ask a client for its servers. Checks can start MCP servers, so check only trusted workspaces.
- Antigravity does not report whether a plugin's server is connected, so it shows as **On, not tested**.
- Add and sign in to servers with each client's own commands. Heldout never copies a credential into an agent's prompt.
- Of Heldout's agents, only Antigravity agents and Claude Code agents with full access can use their client's servers.
- When the Orchestrator can't reach a tool, it can propose a **handoff**: one call by a new session of Codex or Claude Code.
- Review the tool, resource, recipient and arguments, then allow that client once or decline.
- That client uses its own account and rules. If its rules allow something different without asking, Heldout may notice too late.
- Read the result before you send it to the Orchestrator, or dismiss it. It stays in the chat until then, also in a new window. It is only in memory, so `/restart` or a restart of the daemon removes it.

## Advanced

- **Open** runs Preferences, Status & accounts (with plan usage), Failure history, Sign out or Command help in a terminal inside the window. **Back to chat** closes it.
- **Stop Fern and all agents**, in the same list, stops the daemon, the Orchestrator and every agent. They stay stopped until you choose **Try again**, send a message or open the app again.
- With Antigravity as Orchestrator, **Open Agent View** opens Antigravity's own list of conversations and approvals.
- **Desktop failures** lists up to 100 grouped problems with client, stage, code, time and count, never messages or paths.
