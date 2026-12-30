# Changelog

Every release of Heldout, newest first. The format follows Keep a Changelog, and versions follow semantic versioning.

## [Unreleased]

- **Agents** also start in a repository that has a branch named `heldout`. Their own branches are then under `heldout-agents/`.
- **Models:** the panel beside the chat shows which model the Orchestrator and each agent run on.
- **Panel:** it shows only agents that work, wait or need you. The chat names each one that is done, and work that waits for its check is one line.
- **Follow-ups:** you can edit one until the Orchestrator gets it, and correct any message after that. **Join** makes one message of several, which you read before it replaces them.
- **Change the model** of a running chat, also to another client. The model before writes a briefing for the new one, and agents keep working.
- **Changes** in the viewer stand under the repository that they are in. Their paths start at its root, also if the chat started in a subfolder.
- **Earlier chats** are under **Settings > History**, and only `/restart` starts over. The bar at the top ends with Settings alone.
- **Tables** in the chat and the viewer keep every word whole. One that is too wide scrolls sideways.

## [1.0.0] - 2026-12-29

The first release of Heldout, a desktop app for Claude Code, Codex and Antigravity on macOS and Linux. You talk to one Orchestrator, which queues bigger work for agents that you can watch and checks their results against written criteria.

### What it does

- **Window:** the agents stand in a tree beside the chat.
- **Commands:** a message that starts with `!` runs a shell command in the folder of the chat.
- **Notes** are Markdown files in one folder that every model reads. You can edit them with any tool.
- **Results of tasks:** Heldout keeps for each project how tasks went, and the Orchestrator sees it when it chooses a model.
- **Retries** can start fresh instead of continuing the earlier work.
- **Sign-in** keeps only your email address online, no name and no picture.
- **Other programs:** an agent cannot end processes by name or pattern, so it no longer stops programs it did not start.
