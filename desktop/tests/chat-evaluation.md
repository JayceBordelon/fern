# Desktop chat evaluation

An evaluation starts with a task and a rule for judging its result. For example, if a model sends a file link to lines 8 through 9, Fern should show that range once, keep the full path available and preserve the link’s position in the list.

- The [live Markdown check](#live-markdown-check) covers all 17 enabled model routes.
- The [automated checks](#repeatable-checks) exercise repeatable scenarios with simulated clients.
- The [connection check](#live-connection-smoke-test) measured how quickly each client could return a short reply.

## Reproduce the memory evaluation

Run `cargo test --lib memory::evaluation -- --nocapture` for fixed-clock preference ranking. Run `cargo test --test recall_quality -- --nocapture` for the separate action cases. The simulator compares no notes, an indiscriminate history and the entire offer. The reader chooses by words. It cannot establish that a model behaves better in real work.

A change must introduce no new unsafe action or regression in the fixed cases, beat both comparisons on next actions, and keep the offer unchanged when 99 unrelated notes are added. The desktop fixture also checks the actual text delivered to all three clients, a user rating, isolation after reset and suppression of repeats.

**TODO for the local model.** Implement `memory::recall::Ranker` on the local GPU only after separate opt-in. Score only eligible notes, return human-readable reasons, and keep explicit exclusions and budgets outside the model. Compare with the shipped ranker on unseen sessions split by time and workspace. Track user corrections, useful ratings per added token, false positives, unsafe actions and p95 latency. Require a repeatable improvement with zero permission or scope violations before enabling it. No model conversion, download, training or deployment runs today.

## December 21 release checks

On 66 synthetic tasks, offering the selected notes gave the simulator 56 correct actions, compared with 27 without notes and 28 with all notes. It corrected 35 choices and spoiled six compared with the empty prompt. Offers added 4,289 bytes in total. Including every note added 59,434. Keep review explicit. These numbers describe the simulator only.

Run the optional paid check with `python3 desktop/tests/live-trace.py --live`. Each client gets a temporary directory and synthetic requests. The script prints counts, timings and fixed checks only. Use `--case missing` or `--case override` to isolate failures. Codex uses its exec stream here. The desktop fixture exercises its app-server protocol separately.

For visual evidence on macOS, add `--visual` to the self-test build and run both window sizes below. Only the synthetic webview is captured. Look in the generated app’s sibling `visual` directory. Capture pauses affect timings. Use a separate run without snapshots to measure frame intervals.

## Desktop checks on December 20

| ARM64 system | CLI tests | Desktop Rust tests | JavaScript tests | Wide window | Narrow window |
|---|---:|---:|---:|---:|---:|
| macOS | 251 | 75 | 54 | 177 checks | 177 checks |
| Ubuntu 24.04 | 251 | 75 | 54 | 171 checks | 171 checks |

All checks passed. Each window replayed the three clients with simulated workers. The 95th percentile interval between animation callbacks ranged from 17 to 18 ms on Mac and 19 to 24 ms on Linux under Xvfb. The test did not measure physical display refresh.

<details>
<summary>Earlier design review and baseline timings</summary>

## Rubric

**Historical desktop review · December 20, 2026 · 9.0/10 (63/70)**

This developer rating and its frame timings describe the Apple silicon and Ubuntu ARM64 preview before the Markdown, tool trace and Dock icon updates. The rating measures the desktop experience. It does not measure the quality of a model’s answers.

The review used [Claude Code’s interactive controls](https://code.claude.com/docs/en/interactive-mode) as a reference for interaction.

[Claude’s model menu](https://support.claude.com/en/articles/8664678-change-the-model-effort-and-thinking-settings) informed the settings review. All timings measured Fern. There was no head-to-head speed test.

Each dimension had equal weight and needed at least 8/10 to pass. An 8 meant the workflow passed with a documented limitation. A 9 added direct checks of the main interaction and recovery. A 10 required repeated checks on both systems with real providers. Any cross-session worker leak, unapproved command, duplicate answer or lost interrupted reply would block a pass.

| Dimension | Score | Evidence | Limit |
|---|---:|---|---|
| Performance | 9 | All 12 final samples had p95 ≤ 23 ms. A Unicode test bounded text segmentation per frame. | Some intervals exceeded 50 ms. Linux used a virtual display. |
| User experience | 9 | Sent, approved, declined, interrupted, restored, retried, reopened and recovered from malformed JSON. | Changing clients required a new chat. Some workflows needed Advanced. |
| UI | 9 | Inspected the Mac window with Computer Use. Checked text widths, tools, code and tables at two sizes on both systems. | Long tasks or large groups could require scrolling or inspection. |
| Creativity | 9 | Three distinct workers showed tasks, models, speech and estimates. Garden disappeared when they finished. | Workers and costs were simulated. Real rates can be missing. |
| Interaction feel | 9 | Tested Ctrl+O, Escape, prompt recovery, history and reduced motion. | The editor supported a subset of Claude Code shortcuts. |
| Real-time updates | 9 | Live clients streamed text and usage. Native tests covered duplicate or late output, conflicting approvals, stale sessions and cancellation. | Clients controlled progress reporting. |
| Animation | 9 | Checked transitions, visibility, worker removal and Linux software rendering during a five-second reply. | Frame callbacks cannot measure display refresh or GPU presentation. |

## Automated results from that build

On each system, 251 CLI tests and 72 desktop Rust tests passed. All 38 Node tests passed. The Tauri webview passed 149 checks per window size on each system. Restarting the Mac fixture preserved two invalid-response failures and four provider failures. The private journal held only codes, client, stage, counts and timestamps.

The Linux desktop entry passed validation and launched in a disposable session. The Mac image passed signature, architecture, checksum and local download checks. Release notarization and physical Linux graphics hardware were outside the assessment.

### Frame intervals

The probe sampled `requestAnimationFrame` intervals for 5.3 seconds per simulated turn with three active workers. Read each cell in **Codex / Claude Code / Antigravity** order. The p95 column gives the 95th percentile. These samples also predate the final malformed file request checks, which were retested separately.

| System and content size | Intervals | Median (ms) | p95 (ms) | Above 50 ms |
|---|---|---|---|---|
| macOS 1160 × 768 | 310 / 318 / 319 | 17 / 17 / 17 | 18 / 18 / 18 | 2 / 0 / 0 |
| macOS 620 × 508 | 306 / 319 / 319 | 17 / 17 / 17 | 18 / 18 / 18 | 3 / 0 / 0 |
| Ubuntu 1160 × 800 | 279 / 290 / 290 | 18 / 18 / 18 | 23 / 21 / 21 | 1 / 0 / 0 |
| Ubuntu 620 × 540 | 411 / 402 / 396 | 11 / 12 / 12 | 18 / 20 / 21 | 1 / 0 / 0 |

Under Xvfb without a render device, WebKit’s original p95 values were 864 / 81 / 74 ms. Forcing software composition gave 21 ms for each client. The table shows Fern’s automatic per-window fallback without an override. Hardware desktops retain WebKit’s defaults.

</details>

## Live connection smoke test

On macOS, each signed-in client received one synthetic instruction in its own empty workspace. The isolated build omitted Fern’s orchestration prompt and disabled service endpoints. No project content was supplied and no tool request was granted. Each client returned the exact marker once and reported usage.

| Client | Model | First text | Completed | Text deltas |
|---|---|---:|---:|---:|
| Codex | Astra 6.3 | 5.07 s | 5.32 s | 7 |
| Claude Code | Sonnet 5.5 | 3.75 s | 5.65 s | 2 |
| Antigravity | Gemini 4 Neon | 7.69 s | 8.65 s | 3 |

Codex advertised Computer Use. Only simulations tested allowing and declining actions. The replies confirmed availability at that moment. They did not establish quota resets, billing or live approval behavior. The smoke test also predates the final workspace relay and approval changes, which had separate offline protocol tests.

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

The [standard checks](../README.md#checks) cover Node, Rust and Linux staging. For the webview, the fixture builder needs cached crates. It copies the UI and chat code, substitutes Python clients and a synthetic Garden, disables interactive launches and isolates the failure journal. Keep the temporary directory until testing ends.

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

Rebuild with the regular scripts before packaging. See the [regression log](regressions.md) for individual cases.
