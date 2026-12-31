# Changelog

Every release of Heldout, newest first. The format follows Keep a Changelog, and versions follow semantic versioning.

## [1.1.0] - 2026-12-30

- **Zed:** the app opens folders and files in Zed and has no viewer of its own any more. The folder of a new chat opens by itself, **Open in Zed** and `Cmd+\` (`Ctrl+\` on Linux) open it again, links and edits open their file at its line, and each agent with its own folder has a button for it. Without Zed, the file manager shows them.
- **The Orchestrator** names files as links and has no tool `show` any more.
- **Agents:** the panel shows who works and who only waits. A sign moves while its agent works, new text is printed and stays long enough to be read, lines open and close in their place, and after a minute at the same step a line says for how long.

## [1.0.0] - 2026-12-30

The first release of Heldout, a desktop app for Claude Code, Codex and Antigravity on macOS and Linux. You talk to one Orchestrator, which queues bigger work for agents that you can watch and checks their results against written criteria.

### What it does

- **Window:** the agents stand in a tree beside the chat, each with its model and what it does now. Only those that work, wait or need you are there, and the chat names each one that is done.
- **Follow-ups:** you can edit one until the Orchestrator gets it, and correct any message after that. **Join** makes one message of several, which you read before it replaces them.
- **Another model** can take over a running chat, also from another client. The model before writes a briefing for the new one, and agents keep working.
- **Changes** in the viewer stand under the repository that they are in, with paths from its root.
- **Earlier chats** are under **Settings > History**, and `/restart` starts over.
- **Commands:** a message that starts with `!` runs a shell command in the folder of the chat.
- **Notes** are Markdown files in one folder that every model reads. You can edit them with any tool.
- **Results of tasks:** Heldout keeps for each project how tasks went, and the Orchestrator sees it when it chooses a model.
- **Retries** can start fresh instead of continuing the earlier work.
- **Sign-in** keeps only your email address online, no name and no picture.
- **Other programs:** an agent cannot end processes by name or pattern, so it no longer stops programs it did not start.
