# Changelog

Every release of Fern, newest first. The format follows Keep a Changelog, and versions follow semantic versioning.

## [1.2.0] - 2026-12-25

Fern records how each task went and shows the Orchestrator what worked in your project. If you also use the standalone CLI, update both to 1.2.0.

**Before upgrading**, finish active work, choose **Stop Fern and all agents** under **Settings > Advanced** and quit Desktop. With only the CLI, run `fern stop`. Back up `fern.db` and any `fern.db-wal` and `fern.db-shm` files beside it, and keep the old app. The database stays at v18 and gains three tables, which 1.1.0 ignores. To [go back](https://fern-agent.com/docs/#go-back), restore the previous app and its matching backup together.

### Results of tasks

- Fern keeps the prompt, model, effort, tokens, estimated cost and outcome of each agent's work on a task, by project. They stay on your computer for 180 days, at most the 2,000 newest. The finished tasks still stored from 1.1.0 become the first records.
- `routing_guide` shows the Orchestrator how much of each model's work was accepted at once in this project, and `rubric_guide` what went back and in which areas. Fern decides nothing from them.
- This is on by default. **Settings > Personalization > Keep results of tasks** turns it off and, once you confirm, deletes every record. **Settings > Event log > Delete…** also deletes those of the open project.

### Orchestrator and agents

- New rules for the Orchestrator and its agents. Tasks name the files that matter and which decisions are the agent's. Reviewers treat claims as unverified, and long work keeps notes and commits at each milestone.
- `task_retry` takes `fresh`, for when the approach failed: the new agent starts from the base and reads what went wrong, but not where the earlier work is.
- `task_queue` names the tasks that will miss uncommitted changes in their folder. `task_grade` says when the checker and the author run on models of one provider.

### Fixes

- The card of an agent's question goes once the Orchestrator has your reply in chat. It used to stay until the Orchestrator answered the agent.

## [1.1.0] - 2026-12-23

Fern keeps one session, and the Orchestrator chooses the model and effort of every task. Fern Desktop bundles its own daemon. If you also use the standalone CLI, update both to 1.1.0.

**Before upgrading**, finish active work, choose **Stop Fern and all workers** under **Settings > Advanced** and quit Desktop. With only the CLI, run `fern stop`. Back up `fern.db` and any `fern.db-wal` and `fern.db-shm` files beside it. On a Mac, keep the old app, because 1.0.2 has no Mac download. The database stays at v18, so 1.0.2 can open it, but 1.0.2 ignores what 1.1.0 added, such as the session. To [go back](https://fern-agent.com/docs/#go-back), restore the previous app and its matching backup together.

**When you first open it**, your last chat continues as the session. Its earlier messages stay with its client, and a note says how to read them. The app no longer lists your other saved chats, but keeps the list, so the previous version still has it if you roll back. Fern also removes the worktrees of finished agents from earlier runs when nothing would be lost, and keeps their branches.

### One session

- The daemon runs the Orchestrator and saves the conversation on your computer, so closing the window stops nothing. A second launch brings the open window forward.
- `/restart` opens an empty session with the same folder, client, model and effort. Fern deletes the old conversation 30 days later. It replaces **New chat**, **Recent chats**, `/new`, `/resume` and **Cmd+N**.
- The session goes on after its client, its workspace or the daemon fails. A damaged database is set aside for 30 days, and a new one takes its place.
- A daemon restart ends unfinished agents instead of resuming them, also in `fern` terminal chats. The Orchestrator gets their results and can start them again.

### Models, tasks and worktrees

- The Orchestrator chooses the model and effort of every task. Fern only checks that the model can start. `size` is gone from `task_queue`, and `model` is required. Older chats that queue without a model get a refusal that lists the models.
- The Orchestrator now writes criteria for each task it queues, and `task_queue` needs them. It grades the finished work against them with `task_grade`, and tasks that depend on one start only once all its criteria pass. Agents get only their task. The task's details show criteria, grades and evidence.
- Connected work stays with one agent, and only parts that can be checked alone run in parallel. The Orchestrator takes the lowest effort it is confident in and `max` only when a mistake could lose data or go unnoticed, a cause is still unknown or a lower effort fell short. It can hand much reading, searching and long test runs to a small, fast model.
- A retry keeps its model and effort. A stopped or cancelled agent no longer counts against its model.
- Recorded failures survive a restart of the daemon. They stay on your computer for 14 days by default, longer until a plan limit resets.
- The limit on agent starts (`limits.starts`) counts per day, not for a whole session.
- Each reply is tied to the message it answers, and a result names the messages it replies to.
- Fern removes the worktree of a finished agent after an hour when nothing would be lost. The branch stays, and a message to the agent brings the folder back.
- Fern suggests a note after you make the same correction on two days.

### Keep awake

- Fern now keeps the computer awake while agents work, with the lid open. **Settings > Keep awake while agents work** turns it off, or adds the closed lid. On a Mac, the closed lid needs an administrator password once.

### Viewer, Settings and privacy

- The viewer opens nearly any file type and colors code in about 70 languages. The Orchestrator opens important files itself, and only offers them with **Show** while you read. The viewer also shows the changes of a removed worktree.
- **Connections** is now **MCP servers**, with each client's own servers. **Local activity** is now **Event log**.
- **Settings > Advanced** no longer starts or continues client sessions, and `fern desktop --attach` is gone. **Open Agent View** stays. With Antigravity it still lists that client's conversations.
- Settings links the new Privacy and Terms pages. Signing in no longer asks about sharing. This version sends no failure reports and deletes any left waiting.
- A new logo and icons. The sidebar draws each message between agents as a frond.

### Mac

- Every release now has the Mac app, as disk images for Apple silicon and Intel. It needs macOS 13.3 or newer. An Intel build on Apple silicon says so.

### Fixes

- On Linux, the install script no longer replaces the `fern` that Fern Desktop brings, which kept the app from starting.
- A slow reply says why it waits, and **Escape** stops it even when the client never pauses.
- A follow-up stays visible when its turn ends before the client confirms it. One that Codex had not read when you stopped waits again and is not lost.
- Claude sessions compact between turns. With Claude and Codex, **Escape** lets a running compaction finish, so the next message does not start it again. A long chat shows that it is compacting instead of **Working**.
- An interrupted command shows as interrupted, not declined. A declined permission request says why.
- `fern stop` only stops the daemon of its own `FERN_HOME`. After **Stop Fern and all agents**, Fern stays stopped until you start it or send a message.
- A handoff keeps its card and its result until you send or dismiss it, also in a new window. Its buttons stay in view. An update of the daemon waits for it.
- A late answer to an approval or a question never reaches a newer one. A permission request with characters nobody can see is declined.
- A finished agent can be resumed for as long as its session is open, not only for a day.
- Quitting Fern and opening it again at once no longer ends in "Fern could not start".
- A client that is signed out or not installed says so and names the command or page that helps. Its errors show no terminal color codes.
- With Antigravity as Orchestrator, queued tasks also start between its turns. It goes on when its conversation is gone, and asks you in its reply.
- An approval is no longer declined because of the name of its folder, such as `token-service`.
- An agent keeps its results and unread messages when the database is busy or its turn ends early. The daemon stays responsive when something around it is slow or broken.

## [1.0.2] - 2026-12-22

Fern Desktop bundles its own engine. If you also use the standalone CLI, update both to 1.0.2.

**Before upgrading**, finish active work, quit Desktop and stop the old engine. Back up `fern.db` and any `fern.db-wal` and `fern.db-shm` files beside it. Fern upgrades the local ledger from v17 to v18 for the task queue and nested delegation. To roll back, restore the previous app and its matching backup together.

### Agent tree sidebar and layout

- The sidebar grows from the Orchestrator as a tree, replacing the horizontal crew band and the separate Code switch. A queued task keeps its row and avatar through pickup, progress, failure, retry and completion.
- Rows show official Claude, OpenAI and Gemini logos alongside role, model, short id, wait reason and message paths. Tree folds work with **Arrow keys**, **Home**, **End**, **Enter** and **Space**, with reduced-motion support.
- Non-Fern agents such as Claude subagents get short stable labels (`s1`, `s2` and so on) in the order they join. Fern workers keep `w1`, `w2` and so on.
- The tree and agent cards are read-only. Only questions explicitly referred to the user offer a reply in chat. Recent chats now has its own clock button.
- Press **Cmd+B** on Mac or **Ctrl+B** on Linux to toggle the sidebar, **Cmd+\\** or **Ctrl+\\** to toggle the viewer (add **Shift** to expand or collapse it), and **Cmd+J** or **Ctrl+J** to focus the reply box. **Escape** closes the active overlay, viewer, reply bar or sidebar drawer.
- Opus 5.6 is the new default for the Desktop Orchestrator. Legacy saved defaults migrate once (including old Astra entries without a source marker) while keeping supported effort settings.

### Viewer

- A read-only right-hand viewer opens files, unified diffs, Markdown, images and sandboxed HTML without sending viewer contents to models or saved history.
- The viewer remembers up to 20 navigation entries per chat, including selection, scroll position and expanded state, and validates the active run, chat key and workspace before reading or revealing files.
- Live `show` requests open from Codex, Claude Code and Antigravity.

### Task queue and nested delegation

- The Orchestrator queues tasks with `task_queue` and the daemon dispatches each ready task. Agents with large tasks can queue child tasks, wait for results and resume with a bundled summary capped at 16 KiB.
- Task and agent ids now start at `t1` and `w1` per run, continuing after the highest number in existing runs. Retries climb effort levels, cancellations cascade, and queues, open questions and working sessions survive daemon restarts.
- `task_queue` replaces `worker_start` and `tell_parent` replaces `tell_lead`. New tools include `task_release`, `task_retry`, `task_cancel`, `task_claim`, `task_done`, `queue_extend` and `refer_to_user`. Run `fern tasks --run <run>` to inspect task rows from a terminal.
- The ledger upgrade to v18 adds the `tasks` and `run_counters` tables along with `parent_id` and `task_id` columns on `agents`.

### Connections, prompts and fixes

- Antigravity connection checks now tell a bad `~/.gemini/config/mcp_config.json` settings file apart from a missing workspace and other check failures.
- Static agent prompts live in `prompts/`, shipped defaults including `roles.default.json` live in `defaults/`, and Orchestrator-facing handoff strings load from `prompts/`.
- Consolidated GitHub Actions into a single CI workflow with `scripts/ci` as its entry point.

## [1.0.1] - 2026-12-21

Fern Desktop bundles its own engine. If you also use the standalone CLI, update both to 1.0.1.

**Before upgrading**, finish active work, quit Desktop and stop the old engine. Back up `fern.db` and any `fern.db-wal` and `fern.db-shm` files beside it. Fern upgrades the local ledger from v10 or v16 to v17 for worker recovery. To roll back, restore the previous app and its matching backup together.

### Talking with the Orchestrator and workers

- Workers send questions and results straight to the Orchestrator. You can reply above the message box in either view. Fern keeps your draft if the Orchestrator answers first.
- Workers can exchange notes, questions and answers. The Orchestrator gets a copy and a request to help after two minutes without an answer.
- The Orchestrator can message one worker, broadcast to the team or leave a message without waking an idle worker. Claude can read messages mid-turn. Codex and Antigravity receive them on their next turn.
- Terminal sessions can collect messages with `worker_wait`. Claude Code users can enable notifications with `FERN_CLAUDE_CHANNEL=1`.

### Live activity and Code

- **Agents** replaces the Garden. See each worker’s role, model, access and progress above the chat box. Pulses show who’s talking to whom. Reduced motion uses highlights instead.
- Open a worker’s messages to read the exchange. Find past replies under **Finished** in the Orchestrator’s card.
- Select a worker to see its changes in **Code**, including new files and commits since it started. Select a line to read the source. Deleted lines open the original file.
- Press **Ctrl+Backtick** to switch between Agents and Code. Expand an edit in chat for the same diff, or run `fern files --run <run>` in a terminal to list changes by author.

### Workspaces and full access

- **Workers have full access by default.** Ask the Orchestrator to set `full_access: false` for a sandbox. Sandboxed workers can still use the web. A separate folder alone does not restrict access.
- Each writer gets a Git worktree, branch and build directory. Read-only tasks share the Orchestrator’s folder. You can request either arrangement.
- Outside Git, Fern copies the project for each writer. If it’s too large to copy, Fern tells you the worker will share the original folder.
- Fern checks for 5 GB of free space before starting or resuming work. You can change this limit. Cleanup keeps changed copies, uncommitted edits and unmerged branches.

### Effort and model selection

- Each model has a default effort. Desktop shows the chosen level and why. Fern compares eligible models by cost at that effort, remaining quota and recent failures.
- Retrying a failed or incomplete task with the same title and task type in the same run raises effort one level, up to the model’s limit. Follow-ups keep the current effort. A level you choose stays fixed across retries.

### Claude Code, Codex and Antigravity

- Opus 5.6 and Sonnet 5.6 default to medium effort and require Claude Code 2.1.354 or later. Opus 5.6 is the new default for Claude chats.
- Fern picks the newest installed client, including copies installed through nvm. A timeout identifies the client Fern couldn’t verify. Run `fern models check` to find new models in provider documentation.
- Fern tools are ready on the first turn. Claude stays open between messages and shows question previews, suggested answers and space for your own response.

### Fixes

- **Enter** sends a follow-up. **Cmd+Enter** on Mac or **Ctrl+Enter** on Linux interrupts and sends. **Escape** stops the reply and keeps your draft.
- Fern can retry once when a request fails before the client uses it. Failed turns preserve partial replies and let you recover your prompt.
- Large images resize locally. Supported systems convert HEIC images. Wide tables wrap more naturally.
- Fern confirms delivery when Claude reads a message and waits for background tasks to finish. Codex reconnects show as progress. Failed Antigravity tool calls stay visible.
- Reopened chats reconnect to existing workers. Engine restarts preserve open questions, idle sessions and pending messages. Desktop waits for workers to finish before upgrading the engine.
- Stopping a worker also stops its child processes. Fern checks which run a worker belongs to, and handoff approvals show the model that will act.
- The file list skips common build folders and combines repeated writes. If file watching fails, Fern warns you and the Orchestrator can still connect.
- Fern reports unknown CLI options before launch. Pass client options after `--`. Independent Fern sessions can use separate local ports.

## [1.0.0] - 2026-12-21

First official Fern Desktop release. Version numbering restarts at 1.0.0 after the CLI previews. Update the app, its bundled CLI and any separately installed CLI together.

- Fern Desktop brings streaming chat, tool details, approvals and the live Garden to macOS and Linux. Run `fern desktop` from a workspace.
- The Garden shows active workers, their models and estimated task costs. The `task_list` tool exposes progress for the current run.
- See reported actions in tool rows, queue follow-ups and review connector availability in Settings.
- Inspect local activity metadata and manage workspace preferences. Review why Fern recalled a note, choose whether to share it and rate its usefulness.
- Drag or paste images into Codex and Claude chats. Review matching simultaneous requests together when the client supplies a comparable scope.
- Existing Homebrew users on a higher preview version may need to reinstall Fern after updating the tap.
- **Upgrade caution.** Back up the stopped daemon’s database first. Starting the new daemon upgrades the ledger to v10. Earlier builds cannot read v10.

## [1.8.1] - 2026-12-20

### Added

- Choose from 15 worker specialties. Each adds task guidance and a matching character without changing model routing or access.
- Workers can report a wait and show a short speech bubble for four seconds. Bubbles stay out of Garden recordings.
- Select a worker with the keyboard or mouse, press Enter for details and press P for plan usage.

### Changed

- Fern runs as one Rust executable. The launcher, local daemon, worker tools and Garden share the same binary. Existing preferences and Garden data carry over.
- The Garden fills its pane with full-width crew rows. The initial tmux split is 40%. Ghostty uses its default split.
- The driver prompt assigns one writer per change and keeps independent reviews separate.

### Removed

- The full Garden is now the default for both `fern` and `fern garden`. Remove `--full` from existing commands. Use `--no-garden` to skip opening the pane.

## [1.7.5] - 2026-12-19

### Added

- Drivers can call `routing_guide` for optional model recommendations. Fern still selects workers automatically by default.

## [1.7.4] - 2026-12-19

### Fixed

- If Codex closes its input while Fern reads its instructions, Fern now shows the `--no-orchestrator` recovery hint even when the pipe breaks during cleanup.

## [1.7.3] - 2026-12-19

### Added

- Fern asks Claude Code, Codex and Antigravity drivers to delegate substantive work, report failures and verify results. Pass `--no-orchestrator` to skip the prompt for one launch.
- Garden workers can no longer start or manage other workers.

## [1.7.2] - 2026-12-19

### Fixed

- Claude workspace workers can run sandboxed Bash, edit files and call garden tools. Claude workspace workers and Codex workers load only the garden MCP server, and Codex workers skip ChatGPT apps and plugins.
- `fern pref --share-failures` requires sign-in on the current data notice and saves locally after the hosted update succeeds.

## [1.7.1] - 2026-12-19

### Added

- `fern pref <harness> <model>`, `fern pref --clear` and `fern pref --share-failures on|off` work without a terminal. They check the harness and model the same way the picker does.

### Fixed

- Preferences saved by Fern 1.6 upgrade to version 2 with failure sharing off, instead of showing "invalid preferences".
- The status hint and the no-default error name the command to set a default without a terminal.

## [1.7.0] - 2026-12-19

### Added

- Cheapest-first worker routing that skips models with a recent worker failure on the same task type within 14 days, enforces per-size quota headroom (doubled for hard implementation and long-horizon work), and leaves the final 1% available for small quick lookups.
- Workers can commit through the garden MCP tool `commit(message)` without expanding Codex sandbox permissions.
- `fern failures` separates worker failures from bad briefs by driver model. Set `FERN_FAILURE_WINDOW_DAYS` to change the routing window.
- Failure capture across follow-up messages to idle workers, retries, failed or stopped workers, and the new `report_failure` MCP tool, including automatic orchestrator-blame detection when a retry goes to the same model with a rewritten brief.
- Repo failure snapshots storing the normalized origin remote, base commit and either the last commit or a `git stash create` commit pinned at `refs/fern/<id>`, plus gzipped output and file diffs capped at 64 KB for non-git work.
- Synced v2 `preferences.json` (`version`, `harness`, `model`, `share_failures`) backed by two hosted Postgres tables (`preferences` and `failures`) under notice version 4.

### Changed

- Built-in worker roles now ship inside Fern without creating a user `roles.json` file.
- Local SQLite storage trims unused columns from `runs`, `agents` and `events`, drops `memory_sync` and `meta`, migrates existing databases cleanly and streams only the fields the reducer reads on replay.
- `fern garden` receives current plan usage as the first line on its daemon stream instead of polling `/usage`.
- OTLP ingest accepts protobuf logs on `/v1/logs` only.

### Fixed

- Antigravity workers load their own garden tools on start and resume. Early tool events stay with their worker.
- Explicit model overrides ignore fit floors and quota headroom, and Claude models hosted by Antigravity use only supported efforts (`low`, `medium`, `high`).
- A quota error blocks the affected pool until reset.
- The AGY plan row shows one pool's own windows and resets, explicit launch run ids win over cached sessions, Claude side requests no longer overwrite driver model or fill, mid-replay milestones arrive once in order, direct subagent titles consume stale pending entries, and terminal cell width is measured consistently.

### Removed

- Hosted `consents`, `evaluations`, `memories`, old `failures`, analytics views, `/v1/evaluations`, `/v1/routing-profile` and `/v1/memories`.
- `task_verdict`, `routing_profile`, memory sync, `cli/outbox.ts`, `cli/feedback.ts`, `docs/feedback.md`, `Store.snapshot`, `/v1/traces`, OTLP JSON decoding, the unbadged crew layout, the `isWaiting` state and duplicate milestone titles.

## [1.6.2] - 2026-12-19

### Changed

- Show one plan row per provider (`Claude`, `GPT` and `AGY`) in `fern garden` and `fern status`. AGY shows whichever pool is closest to its limit, and the bars stretch to span the pane.

## [1.6.1] - 2026-12-18

### Added

- Verify worker outcomes and respect memory corrections.

### Changed

- Redesign the plan usage table across `fern garden` and `fern status` with explicit `5h used` and `Week used` headers, per-window inline reset times, wider bars on spacious panes, `--` for unreported windows and `Antigravity Gemini` naming.
- Launch Antigravity drivers and workers with `--dangerously-skip-permissions`.

## [1.6.0] - 2026-12-18

### Added

- Choose Antigravity in `fern pref` to lead workers, continue a conversation or open Agent View. The garden shows token usage and tool calls for the active run.

## [1.5.1] - 2026-12-18

### Fixed

- Fern and the live garden replace an older daemon when it reports no live workers. They leave busy daemons and newer versions running.
- Store requests wait for SQLite to open and report the original startup error if it fails.
- The installer works when `SHELL` is unset.
- Releases update the Homebrew tap with its deploy key.
- The garden reads history in pages, filters attached runs and resumes promptly after sleep.
- Fern releases stale daemon state, limits worker diagnostics and shares concurrent login checks.
- SQLite reuses statements and indexes task traces and upload batches.
- Memory sync reads files asynchronously, batches local updates and restores missing files on repeat pulls.
- Hosted routing queries use indexed time ranges. Account exports support optional pages of 100 records per collection.

## [1.5.0] - 2026-12-18

### Added

- One-line install: `curl -fsSL https://fern-agent.com/install | sh`. Running it again upgrades, and `FERN_VERSION` pins a version.
- Self-contained `fern` binaries for macOS and Linux on arm64 and x64, published with SHA256 checksums on every release.
- A Homebrew tap: `brew install JayceBordelon/fern/fern`.
- `fern --version`.
- Async cloud sync from the daemon, with the local log in its own SQLite worker.
- Per-task routing evaluations and a routing profile, sent only with routing optimization on.
- One plan quota table across the garden and `fern status`.
- fern-agent.com, a landing page drawn from the live garden, deployed by Vercel from `site/` on main.
- Failure traces: a failed verdict keeps a short step trace, and the hosted store reports which model fails at which task across every user who opted in.
- Claude Code's plan windows reach the garden through the status line Fern sets.
- A check workflow on every pull request.

### Changed

- Installing Fern no longer needs Bun, Node or a package manager.
- Every harness gets the garden as the `fern garden` pane beside it.
- Releases build and publish themselves from the version bump. The version lives in one place.

### Removed

- The Claude Code plugin. Every harness gets the garden as the `fern garden` pane, and `fern` passes a Claude Code driver its hooks at launch.
- With it went the in-chat theme, words and footer, and worker results that woke a Claude Code driver, which now checks with `worker_status` as Codex does.
- Raw cross-user access to traces. Analysis goes through anonymous aggregate views.
- Installing with `bun install -g`.
