// The tables below the animation, for whoever reads the code. `code` stands between backticks, and a second line below the first.
export const tables = [
  {title: "Channels", columns: ["Channel", "Between", "Carries", "Guard"], below: [
    "The daemon runs the Orchestrator and the agents and stores the conversation. The desktop app displays it, so closing the app stops nothing.",
    "Each harness starts `heldout mcp`, a stdio relay that adds the token to every tool call. Both ports bind to loopback only.",
  ], parts: [
    {rows: [
      ["`stdio`", "Daemon and Orchestrator, daemon and agents", "Prompts in, JSON events out", "Pipes between parent and child process"],
      ["`POST /mcp`\nipc/api.sock", "Orchestrator, agents and daemon", "MCP tool calls", "One token per run and agent"],
      ["`GET /stream`\nipc/api.sock", "Daemon and app", "NDJSON: agents, tasks, milestones, messages", "Owner only, no `Origin` header"],
      ["Unix socket\nipc/desktop.sock", "App, Orchestrator and daemon", "Your messages and approvals, the conversation, the Orchestrator’s token", "Peer UID must match the daemon’s"],
      ["`POST /hook, /usage`\nipc/api.sock", "Claude Code and daemon", "Subagent start and stop, plan usage", "Owner only, no `Origin` header"],
      ["`GET /auth/callback`\n127.0.0.1:4319", "Browser and daemon", "Sign-in callback", "One-time state"],
      ["`POST /v1/logs`\n127.0.0.1:4318", "Orchestrator, agents and daemon", "OTLP logs: token counts, model and tool names", "Private telemetry key, prompt logging off, field allowlist"],
    ]},
  ]},
  {title: "Harnesses", columns: ["Harness", "Orchestrator", "Agent", "Confirmed by"], parts: [
    {rows: [
      ["Claude Code", "One process, reads messages mid-turn", "One process, reads messages mid-turn", "Replayed message"],
      ["Codex", "One `codex app-server`, reads messages mid-turn", "One `codex exec` per turn, reads messages at the turn boundary", "`thread.started`"],
      ["Antigravity", "One process per turn, reads messages at the turn boundary", "One process per turn, reads messages at the turn boundary", "`init`"],
    ]},
  ]},
  {title: "Model choice", columns: ["Step", "By", "Rule"], parts: [
    {rows: [
      ["Pick", "Orchestrator, or the agent that queues a child task", "Names model and effort in its `task_queue` call. It weighs difficulty, model strengths, price, quota left and recent failures. A model you name wins"],
      ["Check and launch", "Daemon", "Client signed in, quota left, effort supported. If not, it refuses with the reason. It never picks another model"],
      ["After a failure", "Orchestrator", "Sees the agent’s own mistakes at its next pick. A bad brief only shows in Failure history"],
    ]},
  ]},
  {title: "One message", columns: ["Field", "Example", "Meaning"], parts: [
    {rows: [
      ["`seq`", "`812`", "Primary key of the `events` table"],
      ["`run`", '`"r7"`', "Run ID"],
      ["`from`", '`"w4"`', "Sender"],
      ["`to`", '`"lead"`', 'Recipient: the Orchestrator, one agent or `"*"`'],
      ["`kind`", '`"question"`', "note, question, answer or done"],
      ["`text`", '`"Can I block writes for up to 1 s?"`', "Body, up to 16 KiB"],
      ["`re`", "`null`", "In an answer, the `seq` of its question"],
      ["`ts_ms`", "`1797886924322`", "Unix time in milliseconds"],
    ]},
  ]},
  {title: "Source files", columns: ["Part", "Files", "Start at"], below: [
    "Checked against the code on 29 December 2026.",
  ], parts: [
    {folder: "desktop/app/src", rows: [
      ["Agent tree", "`lib/tree.ts` `lib/outline.ts` `lib/flights.ts`", "`grow` `outline` `Flights`"],
      ["Conversation", "`state/conversation.ts` `lib/stream.ts`", "`Conversation` `Stream`"],
      ["User questions", "`state/questions.ts`", "`Questions`"],
      ["Zed", "`state/editor.ts`", "`Editor`"],
    ]},
    {folder: "desktop/src-tauri/src", rows: [
      ["Session client", "`session.rs`", "`session_open` `session`"],
      ["Agent events", "`live.rs`", "`follow` `roster`"],
      ["Zed", "`code/zed.rs`", "`open_in_zed`"],
      ["Diff below an edit", "`code.rs` `code/git.rs`", "`code_diff`"],
    ]},
    {folder: "cli/src", rows: [
      ["Session", "`session.rs` `store/session.rs`", "`run` `call` `session_write`"],
      ["Orchestrator process", "`lead.rs` `lead/stream.rs`", "`drive` `deliver`"],
      ["Task queue", "`tasks.rs`", "`task_queue` `dispatch` `settle` `resume_parents`"],
      ["Agent processes", "`workers.rs`", "`claim` `launch_task` `launch_prepared` `monitor` `park`"],
      ["Messages", "`workers/mailbox.rs` `daemon/messages.rs`", "`tell_worker` `deliver` `tell_parent`"],
      ["SQLite store", "`store.rs` `store/messages.rs`", "`write` `check_peer`"],
      ["Harness launch", "`harness.rs`", "`desktop_stream` `desktop_codex` `worker`"],
      ["MCP relay", "`transport.rs` `daemon/relay.rs`", "`relay` `authorize`"],
      ["HTTP routes and streams", "`daemon.rs`", "`routes` `stream`"],
      ["Unix socket", "`local.rs`", "`serve_one`"],
      ["Worktrees", "`workspace.rs`", "`plan` `create`"],
      ["Restart recovery", "`workers/recovery.rs`", "`initialize_workers`"],
      ["OTLP ingest", "`ingest.rs`", "`decode_logs` `apply_logs`"],
    ]},
  ]},
];
