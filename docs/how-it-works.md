---
title: How it works
description: How Fern's Desktop, Orchestrator, daemon and workers pass messages, with an interactive diagram.
---

Fern runs each agent as its own process. The Orchestrator is the agent you chat with. It starts workers for separate tasks, and the Fern daemon on your machine carries the messages between them. The diagram shows the parts and three flows you can step through.

<div class="fern-diagram">
  <iframe data-fern-diagram title="Fern architecture diagram: the processes, the messages between them and three flows"></iframe>
  <p><a data-fern-diagram-open href="/docs/architecture/">Open full screen</a></p>
</div>

<script src="/docs/architecture/embed.js" defer></script>

## The parts

- **Fern Desktop** is the app. It starts the Orchestrator for each chat and shows the team as it works.
- **The Orchestrator** runs in Claude Code, Codex or Antigravity. It plans the work, hands out tasks and combines the results.
- **The relay** sits beside each agent. It passes the agent's calls to Fern's tools on to the daemon.
- **The daemon** keeps the message ledger, starts and watches workers, and sends events to Desktop as they happen.
- **Workers** are separate agents, each with one task. A task that writes code gets its own git worktree on a new branch. In a project without git, it gets a copy of the project instead.

## Messages

Every message has a kind: note, question, answer or done. Questions and results reach the Orchestrator at once. Notes can wait up to 30 seconds, so several can arrive together.

A Claude Code worker reads messages while its turn is running. A Codex or Antigravity worker reads them on its next turn. For the message format, see [worker messages](messages.md).

## Three flows

### Start a worker

The Orchestrator writes a brief and calls `worker_start`. The daemon checks free disk space and your plan limits, then the router picks the harness, model and effort unless the Orchestrator set them. The call returns the worker's name, folder and branch right away, so the Orchestrator can start more workers. When the worker finishes, its result wakes the Orchestrator.

### Ask a question

A worker that is stuck calls `tell_lead` with a question. The daemon numbers the question and saves it, and the Orchestrator or you can answer it. Desktop shows the worker as waiting.

A Claude Code worker keeps its turn open, and the answer goes in on stdin. The answer counts as delivered once Claude Code repeats it back. A Codex or Antigravity worker ends its turn and resumes with the answer as its next prompt.

### Two workers talk

One worker calls `tell_worker` to send a question to another worker in the same run. The daemon allows each worker 10 of these a minute and each run 200 in total. It saves the question for the other worker and a copy for the Orchestrator. If no answer comes within 2 minutes, the daemon passes the question to the Orchestrator.

## Step through the diagram

Pick a flow at the top of the diagram, then use Next step and Back to move through it. The address changes with each step, so a link opens the same step. For example, `/docs/how-it-works/#peer/2` opens the worker to worker flow at its second step.

The [full screen version](/docs/architecture/) also lists the source file for each part.
