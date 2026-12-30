---
title: How Heldout learns
description: What Heldout keeps from your work, what changes next time and how to undo it.
---

Heldout records how each task went and keeps the preferences you save. The Orchestrator reads the failures and results when it picks a model, and saved notes come back when they match what you type.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/learning-loop-dark.svg">
  <img src="diagrams/learning-loop-light.svg" alt="How Heldout learns. When a task fails or is retried, Heldout records the cause. The Orchestrator sees an agent's own mistake the next time it picks a model, but a bad brief only shows in Failure history. When you make the same correction on two days, Heldout suggests a note. Once saved, Heldout recalls it as you type." width="440">
</picture>

## Limits

- Learning from corrections is off until you turn it on. The rest is on by default.
- What you say becomes a note only when you save it or the Orchestrator does, which the chat then tells you.
- Notes, corrections and ratings are stored only on your computer. A note that is used goes to your model provider with the message.
- Results of tasks stay on your computer too, each in its own project.
- Nothing is pooled between users, and no failure report leaves your computer.

## When a task goes wrong

Heldout records each failure: the kind of task, the model, what happened and who was at fault. The two rules below use these records.

- **Stored:** on your computer, up to 1,000 records. They survive a restart and [never hold text](account.md#what-stays-on-your-computer). They count for this computer, whoever signs in.
- **Default:** on.
- **See it:** **Settings > Advanced**, set **Open** to **Failure history**, counted by agent model and by Orchestrator model.
- **Undo it:** name the model you want. A record stops counting after 14 days, or the days set in `FERN_FAILURE_WINDOW_DAYS` before the daemon starts.

### What the Orchestrator sees

- **Trigger:** an agent fails, a task is retried after its agent couldn't finish it, or the Orchestrator reports a wrong, incomplete, broken, slow or costly result. Stopping or cancelling an agent records nothing, and a follow-up message isn't a retry.
- **Changes:** `routing_guide` lists each model's recent failures, by kind of task with the latest cause. It also shows how often the model's work was [accepted](multi-model.md#acceptance) at the first grading, by kind of task, over the same 14 days. The Orchestrator weighs both when it picks.
- **Agents** see only what to avoid. Heldout itself skips no model.
- A plan limit error doesn't count as a failure of the model. It [closes that quota](multi-model.md#model-choice) instead.

### Brief or model at fault

- **Trigger:** every record blames one of the two.
- **Changes:** only an agent's own mistake shows up for its model. A bad brief counts against the Orchestrator's model, which only **Failure history** shows. A retry that rewrites the brief and lands on the same model counts as a bad brief.

## Results of tasks

Heldout keeps one record for each agent that worked on a task: its kind, prompt, role, model and effort, the version of Heldout's prompts, the commit it started from, tokens, estimated cost and how it ended. It holds the [area](multi-model.md#acceptance) of each criterion that failed, but not the evidence.

- **Results:** accepted, returned (the work went to another agent), failed, cancelled (also by a restart) or ungraded. Heldout also counts how often the work went back to the same agent.
- **Changes:** for the project of its folder, the Orchestrator sees two things. `routing_guide` shows for each model and kind of task how much was accepted at once, the follow-ups and the median cost. `rubric_guide` shows how much went back and in which areas. Heldout itself decides nothing from them.
- **Project:** a repository with its worktrees, or a folder outside Git. A second clone is a project of its own, even with the same remote.
- **Stored:** on your computer for 180 days, at most the 2,000 newest.
- **Default:** on. After an update from 1.1.0, the finished tasks still stored become the first records.
- **Undo it:** turn off **Settings > Personalization > Keep results of tasks**, which deletes the records of every project. **Settings > Event log > Delete…** deletes those of the open one.

## What you prefer

### Saved notes

All models share the notes, whichever client you chat with.

- **Trigger:** you add one under **Settings > Personalization**, save a suggestion or write a [file](#notes-are-files). The Orchestrator can save one too.
- **Changes:** notes reach a model in three ways, and then its provider gets them.
  - As you type, Heldout offers up to three that match, about 300 tokens. Only the ones you tick are sent. Editing a waiting message drops its notes.
  - If it had none to offer while you typed, for example because you sent at once, the first message of a chat takes the matching ones along. The limit counts everything that is added. They are marked as notes and not as your instructions, and a line in the chat names them. In a terminal, only notes for any message go along.
  - The Orchestrator and its agents can search them.
- A note that goes against your message isn't offered.
- **Stored:** on your computer, for one project or all of them. A project is the same as for [results of tasks](#results-of-tasks).
- **Default:** **Recall notes** is on. Turning it off stops all three ways.
- **See it:** **Personalization**, and the receipt under a message that used notes.
- **Undo it:** pause, edit or delete the note. A provider keeps what it already received.

### Notes the Orchestrator saves

- **Trigger:** it learned something that later chats need and the project does not say.
- **Changes:** the note counts at once and names the client and model that wrote it. A line in the chat says what was saved. In a terminal, the Orchestrator is asked to tell you.
- It cannot change your notes or save one that goes against them, and it deletes only notes that an Orchestrator saved.
- Agents can search, and Heldout gives them no tool to save, so a web page that an agent reads cannot write a note that way. An agent with full access can write any file of yours, these too.
- **Default:** on.
- **Undo it:** edit, pause or delete the note, or turn off **Let the Orchestrator save notes**, which also keeps it from deleting any. A note you reword is yours.

### Notes are files

Each note is a Markdown file in the [notes folder](config.md#where-things-live), and the files are the only record. **Open the folder** in Personalization shows them.

```markdown
---
id: n1798000060000
created: 2026-12-23T04:27:40Z
updated: 2026-12-23T04:27:40Z
author: user
always: false
enabled: true
helpful: null
---

Use pnpm instead of npm.
```

- Read, edit, copy or delete them with any tool, or put the folder into Git. Changes count at once. If a note changed while you edited it in Personalization, Heldout shows what it says now and asks before it saves yours.
- A file without the part between the lines counts as your note.
- No note can grant a permission or skip an approval, and none may hold a password or a key. That also goes for files you write yourself.
- Such a file isn't used, and neither is one that Heldout can't read, a link, one over about 300 tokens or more than 100 in one place. It stays as it is. Personalization and `fern memory list` name it with the reason.
- **After an update from 1.1.0,** each note in `fern.db` becomes a file once, those of every account included. The old rows stay as a backup that nothing reads. **Reset** deletes them too, deleting a single note does not. It leaves files that Heldout can't use, and says how many and why.

### Suggestions from your corrections

- **Trigger:** you state the same lasting choice on two different days, such as "use pnpm, not npm", and on more days than you say otherwise. Questions, passing requests ("for now") and sentences about permissions or secrets don't count.
- **Changes:** Heldout suggests a note and shows your quotes. Nothing uses it until you choose **Save as note**.
- **Stored:** up to 200 sentences per workspace on your computer, plus daily counts of note use for four weeks.
- **Default:** off. Turn on **Learn from my corrections**.
- **See it:** **Personalization**, under **Suggestions** and **Heard, but not suggested**.
- **Undo it:** **Never suggest**, **Forget** or **Reset**. Turning it off stops collection and clears the counts.

### Ratings

- **Trigger:** you mark a sent note **Helpful** or **Not helpful**.
- **Changes:** helpful notes rank higher. A poor rating hides the note.
- **Stored:** in the file of the note.
- **Default:** nothing is rated until you rate it.
- **See it:** on the note under **Personalization**.
- **Undo it:** **Clear rating**, or edit the note.

## The rules it starts with

These ship with Heldout. They don't change as you work, only when you update.

- The Orchestrator follows [built-in rules](../prompts/driver.txt):
  - Connected work stays with one agent.
  - Each task is written for somebody who knows nothing else.
  - Work is accepted only when every criterion passes, on evidence anyone can repeat.
  - The effort is the lowest it is confident in.
  - Independent reviews go to another model family and stay apart until all are collected.
  - Failures are recorded before a retry, and your decisions are left to you.
- Each agent gets one of 19 [roles](multi-model.md#roles), whose short instructions open its brief.
