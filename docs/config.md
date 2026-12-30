---
title: Configuration
description: Where Heldout keeps files, how to change limits, and the command line.
---

The app's [Settings](app.md#settings) cover the model, effort, appearance, folder and keeping the computer awake. Files and a few commands cover the rest.

## Where things live

```text
config folder
├── preferences.json        default model of the heldout command
├── config.json             workspace, limits, learning, keep awake
├── session.json            your sign-in, private
└── session.lock            locked while the sign-in changes
state folder
├── heldout.db                 conversation, tasks and their results,
│                           messages, Event log, corrections
├── heldout.db.broken-<n>      a damaged database, moved aside
├── daemon.lock             locked by the running daemon
├── daemon.log              daemon log
├── stopped                 written by `heldout stop`, gone once
│                           a daemon starts
├── desktop-failures.json   app problems
├── guard/                  refuses `pkill` and `killall` in
│                           shells of agents
├── commands/<run>/         long outputs of commands you ran
│                           in the chat
├── awake                   renewed while a closed Mac is kept awake
└── ipc/                    private sockets and telemetry key
notes folder
├── README.md               what this folder is
├── global/<note>.md        notes for every project
└── projects/<project>/     notes of one project, a file each
workspace
├── repos/<owner>/<repo>    checkouts Heldout never prunes
└── runs/<run>/
    ├── <agent>/            a writer's worktree or copy
    ├── <agent>.repo        the repository of a worktree,
    │                       to bring it back
    └── tmp/                shared temporary files
```

| System | Config folder | State folder |
|---|---|---|
| macOS | `~/Library/Application Support/heldout` | the same folder |
| Linux | `~/.config/heldout` | `~/.local/state/heldout` |

- `XDG_CONFIG_HOME` moves config to its `heldout` subfolder. On Linux, `XDG_STATE_HOME` does the same for state.
- `HELDOUT_HOME` puts both in one folder. Keep it on a local disk.
- The [notes folder](learning.md#notes-are-files) is `~/.heldout/memory` on both systems, or `memory` in `HELDOUT_HOME` if that is set. `HELDOUT_MEMORY` moves it alone. Only you can read it.
- A damaged `heldout.db` moves to `heldout.db.broken-<n>`, and Heldout starts a new one. The old file holds your conversation, tasks, corrections, failure records and Event log, and Heldout deletes it after 30 days.
- A locked database, or one with a newer schema version, stays where it is, and the daemon doesn't start.
- [Keeping a closed Mac awake](app.md#keep-awake) adds a system service in `/Library/PrivilegedHelperTools/app.heldout.awake` and `/Library/LaunchDaemons/app.heldout.awake.plist`.

## Workspace

An agent that writes gets its own `git worktree` and branch under `~/Heldout/workspace`, or a copy outside Git.

- To move it, set `workspace` in `config.json`. `HELDOUT_WORKSPACE` wins over it.
- A finished agent's worktree folder is [removed after an hour](multi-model.md#worktree-cleanup) if nothing would be lost. Its branch stays.
- A run with no activity for seven days is removed. Folders that still hold work stay, and the daemon logs them.
- `runs/<run>/tmp` survives daemon restarts and goes once the Orchestrator has left and no agent folder is left.
- Heldout unsets `CARGO_TARGET_DIR` for agents, so each checkout builds into its own directory.

## Limits

```json
{"min_free_gb": 8, "limits": {"running": 4, "starts": 120}}
```

| Key in `config.json` | Default | What it limits |
|---|---|---|
| `min_free_gb` | 5 | Free gigabytes (decimal) on the workspace volume before an agent starts or resumes. `0` turns it off, and `HELDOUT_MIN_FREE_GB` wins |
| `limits.depth` | 3 | Levels of nested tasks |
| `limits.running` | 8 | Agents working at once in one run, started for a task or [by a message](messages.md#send-a-message) |
| `limits.running_total` | 16 | Agents working at once across runs |
| `limits.open` | 100 | Open tasks in one run |
| `limits.children` | 8 | Open child tasks under one task |
| `limits.starts` | 60 | Agent starts in one run per day, by local time. When you agree to more, `queue_extend` adds 60 for today |
| `limits.attempts` | 3 | Attempts at one task |

Queued tasks wait while space, slots or starts run out, and show why.

`config.json` also holds `awake` (`off`, `open` or `closed`, default `open`), which the [Keep awake](app.md#keep-awake) setting writes.

`learning` in the same file holds `results` (`true` or `false`, default `true`), which **Keep results of tasks** writes. Use the setting to turn it off, because it also deletes the [results](learning.md#results-of-tasks) kept so far.

## Command line

The app bundles the `heldout` command (`bin/heldout` on Linux, `Contents/MacOS/heldout` in the Mac app). [The window](app.md#settings) already covers status, failures, signing out and shutdown.

| Command | What it does |
|---|---|
| `heldout desktop` | Open the app in the current folder. `--no-orchestrator` leaves out the delegation prompt |
| `heldout` | Start a terminal session, after a [sign-in](account.md#sign-in). `--new`, `--continue` or `--resume` skip the prompt, `--no-orchestrator` skips delegation and client flags go after `--` |
| `heldout pref` | See or change the default model, or `heldout pref <harness> <model>` and `--clear` |
| `heldout config set workspace <path>` | Move the workspace. `config get workspace` shows it |
| `heldout tasks --run <run>` | List a run's tasks as JSON lines |
| `heldout files --run <run>` | List file changes. Filter with `--agent w2`, continue with `--after <seq>` |
| `heldout history search` or `export` | Read this folder's Event log. `--after <seq>` starts later |
| `heldout memory list`, `recall` or `impact` | Read saved notes and which files are not used, or four weeks of note totals (`impact all` for every workspace) |
| `heldout status` | Account, daemon, runs, agents, plan limits and provider sign-ins |
| `heldout failures` | Recent agent failures by model, and bad briefs by Orchestrator model |
| `heldout login`, `heldout logout`, `heldout stop` | Sign in or out, or stop every run and command, and the daemon |
| `heldout models check` | Look for model IDs missing from the catalog |
| `heldout --version`, `heldout --help` | Version and command list |

- In an agent's shell, `heldout tasks` leaves out the criteria, and `heldout files`, `heldout history` and `heldout memory list` or `recall` are refused.
- Set `HELDOUT_DESKTOP_BIN` to pick which app build `heldout desktop` opens. On macOS, point it at the binary inside the app bundle. Otherwise Heldout looks beside `heldout`, then on `PATH`.
- Set `HELDOUT_HTTP_PORT` and `HELDOUT_OTLP_PORT` to move the browser callback and telemetry ports from 4319 and 4318. Another `HELDOUT_HOME` alone keeps the ports.
- `heldout stop` stops only the daemon of its own `HELDOUT_HOME`. If another one has the port, it says so and exits with an error. Use the matching older CLI to stop a daemon that predates the private API.
- Set `HELDOUT_CLAUDE_CHANNEL=1` before a terminal Claude Code session to have agent messages pushed to it.
- Don't move `heldout.db` while Heldout runs, and use the same `HELDOUT_HOME` for every client.
