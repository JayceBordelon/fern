---
title: How it works
description: How Heldout's app, agents and daemon pass messages, with an interactive diagram.
---

Every agent runs as its own process, and a daemon on your computer carries the messages between them. The diagram shows how, step by step.

<div class="heldout-diagram">
  <iframe data-heldout-diagram title="Heldout architecture diagram: the processes and the messages between them"></iframe>
  <p><a data-heldout-diagram-open href="/docs/architecture/">Open full screen</a></p>
</div>

<script src="/docs/architecture/embed.js"></script>

Choose a flow at the top, then step through it. The address changes with each step, so `/docs/how-it-works/#peer/2` links to the second step of a message between two agents. The [full screen version](/docs/architecture/) also names each part's source file.

## The parts

| Part | What it does |
|---|---|
| Desktop app | The [app](app.md) you use. It displays the conversation, the agents and their diffs. Closing it stops nothing |
| Orchestrator | The Claude Code, Codex or Antigravity agent you chat with. It plans, [queues tasks](multi-model.md#tasks), picks the model for each, grades the results and merges what it accepts |
| Relay | One beside each agent. It passes Heldout tool calls to the daemon |
| Daemon | Runs the Orchestrator and the agents, saves the conversation, messages and task queue, and streams events to the app |
| Agents | One process and one task each. Writers get [their own `git worktree`](multi-model.md#workspace-access) |
