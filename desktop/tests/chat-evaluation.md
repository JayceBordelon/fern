# Desktop chat evaluation

## Reproduce the memory evaluation

Run `cargo test --lib memory::evaluation -- --nocapture` for fixed-clock preference ranking. Run `cargo test --test recall_quality -- --nocapture` for the separate action cases. The simulator compares no notes, an indiscriminate history and the entire offer. The reader chooses by words. It cannot establish that a model behaves better in real work.

A change must introduce no new unsafe action or regression in the fixed cases, beat both comparisons on next actions, and keep the offer unchanged when 99 unrelated notes are added. The desktop fixture also checks the actual text delivered to all three clients, a user rating, isolation after reset and suppression of repeats.

**TODO for the local model.** Implement `memory::recall::Ranker` on the local GPU only after separate opt-in. Score only eligible notes, return human-readable reasons, and keep explicit exclusions and budgets outside the model. Compare with the shipped ranker on unseen sessions split by time and workspace. Track user corrections, useful ratings per added token, false positives, unsafe actions and p95 latency. Require a repeatable improvement with zero permission or scope violations before enabling it. No model conversion, download, training or deployment runs today.

## Native Orchestrator test on macOS

This opt-in test uses the signed-in clients and consumes quota. Each run opens a debug webview, starts the bundled engine on two private ports and creates a new Fern home with a disposable Git repository. Keep the window visible while the test runs. WebKit suspends painting in a minimized window.

```sh
app=$(python3 desktop/tests/build-fixture.py --native)
output=$(mktemp -d)
for harness in claude codex agy; do
  python3 desktop/tests/native.py "$app" "$output" "$harness"
done
```

To check tool discovery alone, add `--first-tool` to the `native.py` command in a fresh output directory. The webview requests one worker in the first turn. Only the Orchestrator can see installed clients. The isolated engine rejects the request before starting a worker. The test checks that the first activity in `report.json` is Fern’s `worker_start`, with no preceding search.

The full test sends two turns. Iris asks Pine a question, gets an answer and asks the Orchestrator a separate question. The test replies from the worker card. With motion enabled, it pauses a real peer pulse for light and dark screenshots. It checks both worktrees, delivery of both copies without extra pulses, completed replies in Finished, effort labels, state changes, the daemon PID and Claude process reuse.

Each harness directory retains the stream, webview receipts, DOM, screenshots and `report.json`. Keep it private and use a fresh directory for a rerun.

## December 21 release checks

On 66 synthetic tasks, offering the selected notes gave the simulator 56 correct actions, compared with 27 without notes and 28 with all notes. It corrected 35 choices and spoiled six compared with the empty prompt. Offers added 4,289 bytes in total. Including every note added 59,434. Keep review explicit. These numbers describe the simulator only.

Run the optional paid check with `python3 desktop/tests/live-trace.py --live`. Each client gets a temporary directory and synthetic requests. The script prints counts, timings and fixed checks only. Use `--case missing` or `--case override` to isolate failures. Codex uses its exec stream here. The desktop fixture exercises its app-server protocol separately.

For visual evidence on macOS, add `--visual` to the self-test build and run both window sizes below. Only the synthetic webview is captured. Look in the generated app’s sibling `visual` directory. Capture pauses affect timings. Use a separate run without snapshots to measure frame intervals.

## Earlier baseline

The December 20 three-client fixtures passed on macOS and Ubuntu ARM64. Keep performance comparisons within the same hardware, build profile and window size. The [regression log](regressions.md) describes the cases.

## Live Markdown check

The December 20 macOS test used all 17 enabled routes. Each received the same synthetic prompt at low effort in a fresh empty folder. The instrumented desktop used the installed clients, disabled Fern’s service connections and omitted the orchestration prompt. No tools ran.

| Client | Requested models | Streamed with usage | Exact formatting checks passed |
|---|---|---:|---:|
| Claude Code | Fable 5.2 and 5.1, Opus 5.5 and 5, Sonnet 5.5 and 5, Haiku 5.5 | 7/7 | 7/7 |
| Codex | Astra 6.3 and 6.2, Sol, Luna | 4/4 | 2/4 |
| Antigravity | Neon, Carbon, Hydrogen, Helium, hosted Opus 5.5 and Sonnet 5.5 | 6/6 | 6/6 |

All 17 rendered a heading, divider and JSON block. Fifteen also produced the exact nested label `tools.json:8-9`. This last check depended on both the model preserving the requested range and Fern displaying it.

On a second pass, Astra 6.2 returned the requested range. Sol returned only line 8. Fern displayed both accurately. The initial probe recorded pass or fail only, so the original two differences remain unattributed. The offline Markdown suite now checks both destinations one character at a time.

<details>
<summary>Exact synthetic prompt</summary>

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

## Repeatable checks

Start with the [desktop build prerequisites](../README.md#local-builds). Run commands from the repository root.

The [standard checks](../README.md#checks) cover Node, Rust and Linux staging. For the webview, the fixture builder needs cached crates. It copies the UI and chat code, substitutes Python clients and a synthetic run stream, disables interactive launches and isolates the failure journal. Keep the temporary directory until testing ends.

### Automated webview run

Run one instance at a time in the foreground. The self-test prints a summary and exits nonzero on failure. Run both window sizes.

On macOS, the benchmark bundles a stand-in CLI alongside the three synthetic clients.

```sh
app=$(python3 desktop/tests/build-fixture.py --self-test)
"$app/Contents/MacOS/fern-desktop"
"$app/Contents/MacOS/fern-desktop" --narrow
```

On Linux, use a graphical session or run under Xvfb with a session bus.

```sh
exe=$(python3 desktop/tests/build-fixture.py --self-test --release)
dbus-run-session -- xvfb-run -a "$exe"
dbus-run-session -- xvfb-run -a "$exe" --narrow
```

### Manual walkthrough

On macOS, run `python3 desktop/tests/build-fixture.py` without `--self-test` and open the **Fern Chat Benchmark** app at the printed path. Use only synthetic prompts in the fixture.

1. Send `demo` with Codex. Look for Thinking, two plan steps, overlapping read and command calls, one answer, one code block and one table. Check three workers and the timing line. Wait for the workers to disappear. Repeat in a new chat for a warm run.
2. In separate new chats, send `demo` with Claude Code and Antigravity. Check the title, token counts, tool details and rendered Markdown.
3. With Codex, send `review` twice. Decline once and allow once. Look for **Awaiting decision** and a visible declined command. Send `hold`, press Escape and restore the draft.
4. Send `retry`, `fail` and `malformed` in order. Check **Settings > Advanced > Desktop failures** and recovery in a fresh chat. Switch chats while workers disappear and verify they stay gone.
5. In a fresh Codex chat, send `formats` and then `json`. Check short source links, nested bullets, the divider, a patch, a fraction and an exact 20-digit number.

Rebuild with the regular scripts before packaging.
