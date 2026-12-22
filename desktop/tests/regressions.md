# Desktop regression log

Keep reproduction steps free of project data. Runtime failures have a separate local history in the app.

| Case | Reproduction and expected behavior | Check |
|---|---|---|
| Dock icon turned bright on quit | Extract the icon named in the signed Mac bundle and compare it to the dark artwork before launch. | tests/package-macos.sh |
| Linux file reveal failed to compile | The Linux-only branch reused the workspace after validation had taken ownership. Derive the containing folder from the validated file. Build both native targets. | chat/reference.rs and Linux build |
| Clipped settings | Model and effort moved out of the toolbar. Verify both labels fit in the settings window at both sizes. | webview.js |
| A model returned a single line instead of a range | Sol emitted `/workspace/tools.json:8` instead of the requested `#L8-L9`. Verify the label against the actual destination. Both forms must work in a nested list. | markdown.test.mjs |
| Paused webview during a partial reply | Cover the window during the `hold` fixture. The progress timer must reveal pending text even if animation frames pause. Run the separate frame benchmark in a visible window. | stream.test.mjs and webview.js |
| Literal Markdown in reports | Send `formats` in the Codex fixture. File references should show short names and line ranges inside a nested list. Check the divider, task, JSON, diff, equation and terminal text. | markdown.test.mjs, outputs.test.mjs and webview.js |
| Missing trace fields | Expand a read and command in `demo`. Keep the target, time and exit code across partial updates. Exclude raw arguments and output. | timeline.test.mjs and webview.js |
| Low contrast in the Dock | Switch between System, Light and Dark on macOS. Compare the stem and tile at 32 pixels. | dock.test.mjs and webview.js |
| Solo mode lost at launch | Launch desktop with --no-orchestrator. Both driver paths must omit the orchestration prompt. | CLI launch and harness tests |
| Finder could not resolve Node | Launch with an OS-only PATH and an NVM installation. Resolve the npm wrapper and its matching Node. | paths.rs fixtures |
| Worker tools reopened the window | A graphical driver must give Fern's MCP server the bundled CLI path. | harness.rs fixtures |
| Silent denials | Send a scoped computer-use form and decide once. Replaying the decision must do nothing. | chat protocol and permission tests |
| Escaped table delimiter and emphasis | Stream a table ending in an escaped pipe and nested emphasis across split chunks. | markdown.test.mjs |
| Slow list rendering | Append 512 list entries. Existing items must survive incremental renders. | markdown.test.mjs |
| Launching Antigravity Agent View | Global flags including effort must precede agentview. Keep the driver interactive. | harness.rs |
| PTY EOF on macOS | The terminal can echo and erase Ctrl-D after a line. Require the line and exit, independent of that echo. | pty.rs |
| Missing stream error import | The first multi-harness compile referenced bail without importing it. Compile both workspaces. | scripts/check and desktop cargo test |
| Claude blank success | A blank result without any streamed text must become a visible failure. | chat/claude.rs |
| Claude final echo | Whole-turn text in a final result must leave earlier blocks intact without printing them twice. | chat/claude.rs |
| Antigravity multiple replies | A final echo joined by blank lines must not duplicate interleaved responses. | chat/agy.rs |
| Codex stale chunks | Feed a late delta after a final item, a delta from another turn and a malformed line. Preserve the good text and surface the protocol failure. | chat/tests.rs |
| Disconnect during replay | Delay a snapshot across multiple packets. On a current daemon wait for the end marker before showing live workers. | live.rs |
| Node module hooks unavailable | Node 20 cannot load the UI test harness. Run the suite on Node 22.15 or newer. | package.json |
| Provider error after cancellation | Force an unsuccessful turn after stopping a partial reply. Close the app, reopen it and check the timestamp and count. | macOS fixture and diagnostics.rs |
| Waiting on approval looked like execution | Open a simulated command review. The progress label and unconfirmed command must not claim execution. Approve once, decline and interrupt separately. | timeline.test.mjs and macOS fixture |
| Tool progress replaced planning | Interleave thinking, two running tools and a plan delta. Keep the current phase across tool completions. | timeline.test.mjs |
| Quadratic long tool transcripts | Insert 1,000 calls without reading back every existing label. Bound the summary and keep all rows accessible. | timeline.test.mjs |
| Punctuation prevented Markdown reuse | Stream comma-separated inline filenames and compare against a fresh rendering. | markdown.test.mjs |
| Input pipe backpressure | Send a large prompt to a stalled client. Stop and timeout must remain available. | Rust chat tests |
| Mixed session layer | Start with another active run, switch sessions and deliver a stale message. Only this chat’s workers may appear, and only its own lead receives messages. | crew.test.mjs and live.test.mjs |
| Inline whitespace disappeared | The two inputs in the demo table have different spacing. Preserve inline code whitespace. | macOS fixture |
| Test diagnostics isolation | A first fixture build stopped on the two diagnostics references. Check both the reader and writer and fail the build if the expected substitution count changes. | build-fixture.py |
| Unsigned fixture helper | Putting a Python stand-in in the macOS bundle's executable directory breaks nested signature checks. Use a signed helper in the Mac bundle and keep the transport simulators outside it. | build-fixture.py |
| Staged install under workspace | Start the app from a parent of its installation. Resolve the regular sibling CLI without trusting symlinks or adding this directory to PATH. | paths.rs |
| Serialized attachment | Pass a valid explicit run to chat. The webview must receive a plain string. Reject invalid bytes and malformed names. | live.rs |
| Assistant accessible name | Send a message after selecting a different model. Its reply must have that model's accessible name. | timeline.test.mjs and webview.js |
| Delayed Unicode stream | Feed new chunks for longer than one reveal interval. The first burst should finish within its own window and completed graphemes should not be repeatedly segmented. | stream.test.mjs |
| Linux webview layout guard | The gradient beside chat bleeds 6% past its right edge. Check the widths of the transcript, dock and toolbar individually so the decoration does not trigger a false overflow alert. | webview.js |
| Partial source snapshot | Copying the approval handler during an edit captured its new signatures before their definitions. Use a consistent source tree for packaging and final tests. | Native builds |
| Delayed frame callbacks in a hidden test window | A second macOS benchmark with the same bundle ID missed the live roster while another test app was still open. Require animation callbacks before starting the benchmark and run self-tests in their own window. | webview.js |
| Software GL fallback | With no render device on Ubuntu under Xvfb, WebKit's default mode delivered 74–864 ms p95 intervals. The same executable with CPU composition delivered 21 ms p95 in all three runs. | frame-probe.js |
| Narrow worker model clipped | In a 620-pixel window, showing cost on the same line left only three letters of some model names. Give estimates their own line, wrap tasks and check the actual text dimensions. | webview.js |
| Folder selection returned nothing | When the native dialog returns no folder, preserve the draft and show how to select a workspace. Ignore a late result after changing sessions. | chat.js |
| Cross-project worker launch | Run the daemon in folder A, open a chat in folder B and delegate with no cwd. The bridge must supply B even when the client starts the bridge in a third directory. | harness.rs and transport.rs |
| Unscoped edit approval | Interleave file edits and approve one. Check that exact paths and move destinations are shown. Incomplete, ambiguous and stale scopes must never be accepted. | chat/permissions.rs and chat/tests.rs |
| Timing during Computer Use | The narrow webview reported three workers through accessibility and screenshot inspection. macOS then paused frame callbacks before the second timing line. Run timed checks with the test window visible and uninterrupted. | frame-probe.js |
| Mac image creation ran out of disk space | The temporary HFS+ image needed more space than was free after a native build. Clear the disposable target cache first and verify the image, SHA-256 and served copy before replacing a download. | package-macos.sh |
| Snapshot drift while packaging | Compare the tested source checksums with the working tree after packaging. Rebuild and retest if the worker was still finishing edits. | Cross-platform release check |
| HFS+ added metadata to signed files | The source bundle and the image checksum passed. Strict verification of the mounted hybrid image failed on FinderInfo attached to the nested CLI. Verify both the mounted signature and every embedded executable. | package-macos.sh |
| Finished web readers stayed on "Starting" | Claude Code 2.1.354 sends usage for its `web-fetch` helper but no `SubagentStart` or `SubagentStop`. List a subagent only after it starts. | tree.test.mjs |
| A long chat looked frozen on "Working" | Resume a Claude chat near its context limit and send a message. Claude compacts for a minute or more before it echoes the input. Name the compaction, show the message, keep the composer usable and do not apply the 90 second start limit. | composer.test.mjs, timeline.test.mjs, chat/tests.rs |
