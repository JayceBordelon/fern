# Desktop regression log

Bugs that must stay fixed: how to reproduce each, what should happen and the test that checks it. Keep project data out of the steps.

| Case | Reproduce and expect | Check |
|---|---|---|
| Dock icon turned bright on quit | Extract the icon named in the signed Mac bundle and compare it to the dark artwork before launch. | tests/package-macos.sh |
| Linux file reveal failed to compile | A Linux-only branch reused the workspace after validation took it. Derive the folder from the validated file and build both targets. | chat/reference.rs and Linux build |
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
| The console lost the last output of a program | Run `printf` in the console and start reading more than 0.6 seconds later. macOS had thrown the output away. Everything must arrive, then the end. | pty.rs |
| A closed console never ended | Close it while a background job holds the terminal and output waits. The program must be gone at once. | pty.rs |
| Missing stream error import | The first multi-harness compile referenced bail without importing it. Compile both workspaces. | scripts/check and desktop cargo test |
| Claude blank success | A blank result without any streamed text must become a visible failure. | lead/claude.rs |
| Claude final echo | Whole-turn text in a final result must leave earlier blocks intact without printing them twice. | lead/claude.rs |
| Antigravity multiple replies | A final echo joined by blank lines must not duplicate interleaved responses. | lead/agy.rs |
| Codex stale chunks | Feed a late delta after a final item, a delta from another turn and a malformed line. Preserve the good text and surface the protocol failure. | lead/tests.rs |
| Disconnect during replay | Delay a snapshot across multiple packets. On a current daemon wait for the end marker before showing live workers. | live.rs |
| Node module hooks unavailable | Node 20 cannot load the UI test harness. Run the suite on Node 22.15 or newer. | package.json |
| Provider error after cancellation | Force an unsuccessful turn after stopping a partial reply. Close the app, reopen it and check the timestamp and count. | macOS fixture and diagnostics.rs |
| Waiting on approval looked like execution | Open a simulated command review. The progress label and unconfirmed command must not claim execution. Approve once, decline and interrupt separately. | timeline.test.mjs and macOS fixture |
| Tool progress replaced planning | Interleave thinking, two running tools and a plan delta. Keep the current phase across tool completions. | timeline.test.mjs |
| Quadratic long tool transcripts | Insert 1,000 calls without reading back every existing label. Bound the summary and keep all rows accessible. | timeline.test.mjs |
| Punctuation prevented Markdown reuse | Stream comma-separated inline filenames and compare against a fresh rendering. | markdown.test.mjs |
| Input pipe backpressure | Send a large prompt to a stalled client. Stop and timeout must remain available. | Rust chat tests |
| Mixed session layer | Start with another active run, switch sessions and deliver a stale message. Only this chat’s workers may appear, and only its own lead receives messages. | crew.test.mjs |
| Inline whitespace disappeared | The two inputs in the demo table have different spacing. Preserve inline code whitespace. | macOS fixture |
| Test diagnostics isolation | A first fixture build stopped on the two diagnostics references. Check both the reader and writer and fail the build if the expected substitution count changes. | build-fixture.py |
| Unsigned fixture helper | Putting a Python stand-in in the macOS bundle's executable directory breaks nested signature checks. Use a signed helper in the Mac bundle and keep the transport simulators outside it. | build-fixture.py |
| Staged install under workspace | Start the app from a parent of its installation. Resolve the regular sibling CLI without trusting symlinks or adding this directory to PATH. | paths.rs |
| Serialized attachment | Pass a valid explicit run to chat. The webview must receive a plain string. Reject invalid bytes and malformed names. | live.rs |
| Assistant accessible name | Send a message after selecting a different model. Its reply must have that model's accessible name. | timeline.test.mjs and webview.js |
| Delayed Unicode stream | Feed new chunks for longer than one reveal interval. The first burst should finish within its own window and completed graphemes should not be repeatedly segmented. | stream.test.mjs |
| The page stopped following a reply | Let a reply grow while agents write to each other. WebKit goes back to a scroll position the page had left, with no change in size. Only a wheel, key, touch, scroll bar, focus, find or summary may end following. | session.test.mjs |
| Linux webview layout guard | The gradient beside chat bleeds 6% past its right edge. Check the widths of the transcript, dock and toolbar individually so the decoration does not trigger a false overflow alert. | webview.js |
| Packaged a half-edited tree | Build from one consistent source tree, compare its checksums with the working tree after packaging, and rebuild if anything changed. | Native builds and release checks |
| Hidden test window missed frames | A second macOS benchmark with the same bundle ID missed the live roster while another test app was open. Require animation callbacks before starting. The self-test keeps its window beside the screen, where frames go on. | webview.js |
| Software GL stalled frames | On Ubuntu under Xvfb with no render device, WebKit's default mode gave 74 to 864 ms p95 frame intervals. CPU composition gave 21 ms in all three runs. | frame-probe.js |
| Narrow worker model clipped | In a 620-pixel window, showing cost on the same line left only three letters of some model names. Give estimates their own line, wrap tasks and check the actual text dimensions. | webview.js |
| Folder selection returned nothing | When the native dialog returns no folder, preserve the draft and show how to select a workspace. Ignore a late result after changing sessions. | chat.js |
| Cross-project worker launch | Run the daemon in folder A, open a chat in folder B and delegate with no cwd. The bridge must supply B even when the client starts the bridge in a third directory. | harness.rs and transport.rs |
| Unscoped edit approval | Interleave file edits and approve one. Check that exact paths and move destinations are shown. Incomplete, ambiguous and stale scopes must never be accepted. | lead/permissions.rs and lead/tests.rs |
| Timed checks during Computer Use | macOS paused frame callbacks before the second timing line. Keep the test window visible and uninterrupted. | frame-probe.js |
| Mac image ran out of disk | The temporary HFS+ image needed more space than was free after a native build. Clear the target cache first, and verify the image, its SHA-256 and the served copy before replacing a download. | package-macos.sh |
| HFS+ added metadata to signed files | Strict verification of a mounted hybrid image failed on FinderInfo attached to the nested CLI. Verify the mounted signature and every embedded executable. | package-macos.sh |
| Finished web readers stayed on "Starting" | Claude Code 2.1.354 sends usage for its `web-fetch` helper but no `SubagentStart` or `SubagentStop`. List a subagent only after it starts. | tree.test.mjs |
| A long chat looked frozen on "Working" | Resume a Claude chat near its context limit and send a message. Claude compacts for a minute or more before it echoes the input. Name the compaction, show the message, keep the composer usable and do not apply the 90 second start limit. | session.test.mjs, timeline.test.mjs, lead/tests.rs |
| Helpers outlived their worker | Claude sends no `SubagentStop` when a worker is stopped or crashes. End the worker and check that its helpers stop too, stay stopped through a follow-up and accept a late end. | tree.test.mjs |
| Button text vanished on hover | One rule set the text and another the background. Rest the pointer on, press and focus every control in both themes. | states.test.mjs |
| Finished rows never settled | A resting pointer or keyboard focus anywhere in the tree kept every finished row. Hold only the focused row and the rows above a moving pointer. | tree-motion.test.mjs |
| Only the last message of a frame traveled | Deliver a question and its reply together. Both must travel, one after the other. | tree-motion.test.mjs |
| A row update stopped a message halfway | Add a task while a message travels. The same stem must keep growing. | tree-motion.test.mjs |
| Peer messages bent through the parent | Send both ways between siblings, distant siblings, different depths and a folded branch. The frond must run directly between the two discs, clear of intervening discs and text at every width. | tree-motion.test.mjs |
| Arrows and rings vanished in one frame | Sample the opacity while a message leaves and while a worker stops working. | tree-motion.test.mjs |
| Discs moved at pickup and lines fell between pixels | Compare the logo position in every state. Check discs, lines, toggles and right edges at 266, 280, 304, 328 and 420 pixels. | tree-motion.test.mjs |
| A queued task broke the trunk | Put a queued task between two claimed ones. The trunk must stay solid past it. | tree-motion.test.mjs |
| A message failed at once after a restart | Resume a chat whose background task died with the old process. Claude closes that task with an empty result first. The message must wait for its real answer. | lead/tests.rs |
| A busy or signed out Claude closed the chat after 90 seconds | Answer with an overload before the model starts. The message must count as delivered, the reason and attempt must show and the composer must stay open. | lead/tests.rs and timeline.test.mjs |
| `/context`, `/compact` and `/clear` hung or failed | Send each twice. Claude names them only in the result, and `/clear` changes the session. | lead/tests.rs |
| A task notice confirmed a follow-up | Replay a notice while a follow-up waits. Only a row that names the follow-up may confirm it. | lead/tests.rs |
| Stop did nothing while a client kept writing | Send `flood`. Stop must still end the turn at once. | lead/tests.rs |
| A late answer to a worker vanished | Answer a question that the Orchestrator, a peer or the end of the worker closed first, once while typing and once from the queue. The draft keeps its question and the chat says who was first. | tree-layout.test.mjs |
| Codex waited forever for an answer | Send a question without a list, with a secret field and without an ID. Each must get a reply and a notice. | lead/tests.rs |
| Stop during background work sent the waiting message anyway | Send while a background turn runs, then stop. The message must stay unsent. | lead/tests.rs |
| "Compacting context" outlived Codex's compaction | Finish the compaction item inside a running turn. | lead/progress.rs |
| A busy history hid other messages | Make a write to the Event log fail. The notice must appear once. | session/event_log.rs |
| A follow-up confirmed late vanished | Finish the turn before the steer is confirmed. The message must open its own turn. | lead/tests.rs and cli/tests/daemon.rs |
| A silent client looked busy | Say nothing for a minute. The status line must name the client and the time, and clear with its next row. | lead/tests.rs and timeline.test.mjs |
| Interrupt and send waited for a whole extra turn | Queue a follow-up, then interrupt and send. The follow-up opens its own turn, which must be interrupted too. | lead/tests.rs |
| A reconnect erased the conversation | Lose the daemon during a reply, then reconnect. Every row must be there once. | session.test.mjs |
| Output landed outside any turn | Compact, let background work run, then confirm the message. Its answer needs a turn with a footer. | lead/tests.rs |
| Escape was offered but did nothing | Open an approval. The key hint is hidden, Escape leaves the turn alone and a click stops it. | session.test.mjs |
| A client kept running after it was ended | End an interactive client while it opens. Its terminal must close too. | tree-layout.test.mjs |
| An interrupted command read "Permission declined" | Interrupt a running command. Claude calls it rejected, then corrects itself. The row must say interrupted. | lead/activity.rs |
| A long chat stuttered on every update | Open 2,000 messages and run tools. Measure style time per update. | tree-layout.test.mjs |
| Stop threw away a compaction, so the next message started it again | Stop while Claude compacts. The turn stops when the summary is ready and the next message needs no second one. Stop twice to end it at once. | lead/tests.rs, session.test.mjs |
| A held Escape stopped the turn that came next | Hold Escape while a turn stops and a worker's message starts the next one. Only one Stop is sent. | session.test.mjs |
| A full chat made the next message wait a minute | End a turn over Claude's compaction limit. Fern compacts while the chat is idle. A message sent meanwhile shows at once, and Stop gives it back without ending the compaction. | lead/tests.rs, session.test.mjs |
| An export reported events that its file did not hold | Fill the disk on the last event. The export must end in an error, not in a count. | history.rs |
| A failed export blocked its own filename | Fail an export at the first page, halfway and on a full disk. No file stays, and the same name works again. A file that was there before stays as it was. | history.rs |
| A large tool result never reached the daemon | Post a hook of exactly 8 MiB, the most that `fern hook` reads. The daemon must take it, and refuse one byte more. | commands.rs |
| Failures of the past 14 days read "past 0 days" | Run `fern failures` with the default window, with one day and with half a day. The sentence names that period. | commands.rs |
| `fern stop x` stopped everything | Give `fern stop`, `fern logout` and `fern status` a word or an option they do not know. Each must refuse it before anything happens. | commands.rs |
| `fern stop` with another `FERN_HOME` stopped the daemon in use | Start a daemon, then run `fern stop` on its ports with another folder. It must name that folder, exit with an error and leave the daemon running. | cli/tests/daemon.rs |
| A command panicked when `head` closed its output | Close the output before each command prints. It must end by SIGPIPE without a word. `fern hook`, the daemon and the relay must not end by that signal. | commands.rs |
| A weak charger let the Mac run until it turned off | Close the lid on AC power while the charge falls to 20 percent. The limit must apply until the charge rises, although macOS says "charging". The same number twice changes nothing. | awake/tests.rs |
| `fern --help` offered an option that was gone | Read every option in the help text. The program must accept each of them. | main.rs |
| The card of a question stayed after the user replied | Refer a question to the user and reply before the turn and during it, with each client. The card must go once the client has the message, and come back only when the Orchestrator refers the question again. A quoted question takes only its own card along. | session/queue.rs and cli/tests/daemon.rs |
