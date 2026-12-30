# Desktop session evaluation

How to check the session in the app: memory ranking, live clients, the webview and formatting.

## Memory ranking

| Command | Checks |
|---|---|
| `cargo test --lib memory::evaluation -- --nocapture` | Preference ranking with a fixed clock |
| `cargo test --test recall_quality -- --nocapture` | Separate action cases |

The simulator compares no notes, every note and the offered notes by their words, so it can't show that a model behaves better in real work. A change must:

- add no unsafe action or regression in the fixed cases,
- beat both comparisons on the next action,
- keep the offer unchanged when 99 unrelated notes are added.

The desktop fixture also checks the text delivered to all three clients, a user rating, isolation after reset and no repeats.

### Local model ranker (not built)

- Implement `memory::recall::Ranker` on the local GPU, behind a separate opt-in.
- Score only eligible notes, give readable reasons, and keep exclusions and budgets outside the model.
- Compare with the shipped ranker on unseen sessions split by time and workspace: corrections, useful ratings per added token, false positives, unsafe actions and p95 latency.
- Enable it only after a repeatable gain with no permission or scope violations. Nothing converts, downloads or trains a model today.

### Release check, December 21

On 66 synthetic tasks:

| Notes given | Correct actions |
|---|---|
| None | 27 |
| Every note (59,434 bytes added) | 28 |
| The offered notes (4,289 bytes added) | 56 |

Compared with no notes, the offer fixed 35 choices and spoiled six. These numbers describe the simulator only, so keep review explicit.

## Live clients

These use your signed-in clients and quota.

### Native Orchestrator test (macOS)

```sh
app=$(python3 desktop/tests/build-fixture.py --old --native)
output=$(mktemp -d)
for harness in claude codex agy; do
  python3 desktop/tests/native.py "$app" "$output" "$harness"
done
```

Each run uses a new Fern home, a throwaway Git repository and two private ports. Keep the window visible: WebKit stops painting a minimized one. The test:

1. Sends a turn without tools.
2. Has the Orchestrator queue two agents. One asks the other a question, then asks you one.
3. Answers through **Reply in chat**, and the Orchestrator relays it.
4. Checks both worktrees, peer copies without extra fronds, finished entries with effort labels, the waiting state, and that the daemon and Claude processes were reused.

With motion on, it freezes a real peer frond for light and dark screenshots. Keep the run folder private: it holds the stream, DOM, screenshots and `report.json`.

Add `--first-tool`, with a fresh output folder, to check only that the Orchestrator's first call is `task_queue`, with no search before it, and that the isolated daemon refuses it.

### Smoke test

`python3 desktop/tests/live-trace.py --live` gives each client a temporary folder and synthetic requests, and prints only counts, timings and fixed checks. Isolate failures with `--case missing` or `--case override`. Codex uses its exec stream here, and the webview fixture covers its app-server protocol.

## Webview fixture

It builds the app and its daemon with Python clients. Each launch gets its own Fern home, folder and ports, and no real client starts. It needs cached crates.

- Set up the [build prerequisites](../README.md#local-builds) first and run from the repository root.
- The [standard checks](../README.md#checks) cover Node, Rust and Linux staging.

### Automated run

Run one instance at a time, at both window sizes. On macOS the window stays beside the screen and takes no focus, so you can keep working. It prints a summary and exits nonzero on failure.

macOS:

```sh
app=$(python3 desktop/tests/build-fixture.py --self-test)
"$app/Contents/MacOS/fern-desktop"
"$app/Contents/MacOS/fern-desktop" --narrow
```

Linux, in a graphical session or under Xvfb with a session bus:

```sh
exe=$(python3 desktop/tests/build-fixture.py --self-test --release)
dbus-run-session -- xvfb-run -a "$exe"
dbus-run-session -- xvfb-run -a "$exe" --narrow
```

Both runs send messages, stop a reply, allow a request, run and stop a command, answer an agent, end the daemon and read an earlier chat. A failure names the step it waited for and prints the end of the page.

### The page before it

`--old` builds `desktop/ui`, the page that shipped before, and runs the same way. On macOS, `--visual` also saves snapshots of the synthetic webview in the app's sibling `visual` folder. Snapshot pauses skew timings, so measure frame intervals without them, and compare only runs on the same hardware, build profile and window size.

Its run walks through these journeys, each surface once and all three clients where they differ:

| Journey | Steps |
|---|---|
| First message | Settings, themes, models, images, the folder of a second launch, first replies |
| Crew | One real agent of the daemon in its own worktree: its question, the reply through the Orchestrator, the open diff in the viewer, the kept worktree |
| Interrupted | Follow-up, Stop, retry, provider error, `/restart` refused and accepted, the window closed and opened during a turn |
| Permission | Approve, decline, ten at once, a handoff declined and then allowed |
| Command | A shell command with a link, its answer, one that fails, one stopped with Escape |
| What Fern keeps | Correction, note, recall, Event log, export, erase |
| Terminal | Open Preferences, press a key, resize, end the session |

The three agents of `demo` are synthetic, so their timings stay comparable. The export of the earlier page goes to a fixed file, because the system dialog can't be pressed. Agent View is left out: it asks for a sign-in first.

### Manual walkthrough

On macOS, build without `--self-test`, open **Fern Chat Benchmark** at the printed path and send only synthetic prompts.

1. With Codex, send `demo`. Look for Thinking, two plan steps, overlapping read and command calls, one answer, one code block and one table. Check the three agents and the timing line, wait for them to leave, then send `/restart` and repeat.
2. Send `demo` with Claude Code and Antigravity, with `/restart` before each. Check the title, token counts, tool details and Markdown.
3. With Codex, send `review` twice, declining once and allowing once. Look for **Awaiting decision** and a visible declined command. Send `hold`, press Escape and restore the draft.
4. Send `retry`, `fail` and `malformed`. Check **Settings > Advanced > Desktop failures**, then recovery with the next message.
5. With Codex, send `formats`, then `json`. Check short source links, nested bullets, the divider, a patch, a fraction and an exact 20-digit number.

Rebuild with the regular scripts before packaging.

## Formatting across clients, December 20

All 17 enabled routes got the same prompt at low effort in an empty folder on macOS, with Fern's services and orchestration prompt left out. No tools ran.

| Client | Models | Streamed with usage | Exact formatting |
|---|---|---:|---:|
| Claude Code | Fable 5.2 and 5.1, Opus 5.5 and 5, Sonnet 5.5 and 5, Haiku 5.5 | 7/7 | 7/7 |
| Codex | Astra 6.3 and 6.2, Sol, Luna | 4/4 | 2/4 |
| Antigravity | Neon, Carbon, Hydrogen, Helium, hosted Opus 5.5 and Sonnet 5.5 | 6/6 | 6/6 |

All showed the heading, divider and JSON block, and 15 the exact label `tools.json:8-9`. The two Codex misses went unattributed. On a second pass Fern showed each model's line range as sent.

<details>
<summary>The prompt</summary>

````text
Small rendering test. No tools, files, browsing, or delegation. Return exactly the following Markdown, with no enclosing code fence, explanation or extra text.

## Check

- **Files**
  - [tools.json](file:///workspace/tools.json#L8-L9)

---

~~~json
{"count":3}
~~~
````

</details>
