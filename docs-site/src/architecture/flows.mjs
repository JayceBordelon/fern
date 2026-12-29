// The job, the cast and the steps of every flow. They all show one run: issue #2318 asks an established document
// workspace to keep the data of a workspace in the EU.
//
// go     The way of a message, from line to line of the picture. "daemon w4" starts at the daemon.
// at     The line of words that go nowhere.
// first  What changes before the message leaves. drop: as it reaches a line. then: once it is there, one by one.
//
// An agent is "queued", "working", "waiting", "asks" (the user), "reported" (done, but not accepted yet) or "accepted". A child
// has no criteria, so it is "done". A number tells how many of its three milestones are done and "?" that a question is open. The
// words after the comma stand below its name instead of its harness.

const words = {asks: "needs you", reported: "done"};
export const read = text => {
  const [, state, done = 0, asked, note] = text.match(/^(\w+)(?: (\d))?( \?)?(?:, (.+))?$/);
  return {state, word: words[state] || state, share: Math.max(.1, done / 3).toFixed(2), sign: asked ? "question" : state, note};
};

// The whole breakdown, shown in the overview. The run has reached the third stage.
export const plan = [
  {stage: "Explore", why: "Parallel, read only", now: "done", tasks: {t1: "Audit customer data stores", t2: "Trace request to database routing"}},
  {stage: "Interface", why: "Blocks t4 to t8", now: "done", tasks: {t3: "Region resolver interface"}},
  {stage: "Implement", why: "Parallel, disjoint files", now: "working", tasks: {t4: ["Live tenant migration", "backfill, replay, cutover"], t5: "Regional object storage and presigned URLs", t6: "Per-region search index", t7: "Background jobs, webhooks, exports", t8: "Settings UI and audit log"}},
  {stage: "Verify", why: "Sequential, after the merge", now: "queued", tasks: {t9: "E2E migration under write load", t10: "Independent code review"}},
];

// In the order of the picture. Agents are numbered as they start, and until then a line shows the number of the task.
export const agents = {
  w3: {task: "t3", role: "Region resolver", harness: "Claude Code, own git worktree"},
  w4: {task: "t4", role: "Migration", harness: "Claude Code"},
  w9: {task: "t11", role: "Backfill", harness: "Codex", parent: "w4"},
  w10: {task: "t12", role: "Log replay", harness: "Antigravity", parent: "w4"},
  w5: {task: "t5", role: "Storage", harness: "Antigravity"},
  w6: {task: "t6", role: "Search index", harness: "Codex"},
  w12: {task: "t9", role: "E2E test", harness: "Codex"},
};

const start = [
  {title: "You send a prompt", text: "The daemon gets it over a Unix socket, persists it, then writes it to the Orchestrator’s stdin.",
    moves: [{who: "You", say: "Take #2318: EU data residency", go: "you daemon orch"}]},
  {title: "The Orchestrator picks model and effort", text: "By difficulty, model strengths, price, quota and recent failures. A model you name wins.",
    moves: [{who: "Orchestrator", say: "claude-opus-5-6, high effort", at: "orch"}]},
  {title: "The Orchestrator queues a task", tool: "task_queue", text: "It names `model` and `effort`. t4 to t8 depend on this interface, so t3 runs alone.",
    moves: [{who: "Orchestrator", say: "Region resolver interface", go: "orch daemon w3", drop: {w3: "queued"}}]},
  {title: "The daemon launches the agent", text: "It checks sign-in, quota and effort first. If it refuses, the Orchestrator picks again.",
    moves: [{who: "Daemon", say: "Signed in, quota left, effort OK", at: "daemon", then: [{w3: "working"}]}]},
  {title: "The app shows progress", tool: "milestones", text: "It arrives on `/stream` and does not interrupt the Orchestrator.",
    moves: [{first: {w3: "working 1"}, who: "w3 reports", say: "1 of 3 done", go: "w3 daemon you"}]},
  {title: "The result reaches the Orchestrator", text: "Results and questions are delivered immediately. Notes are batched for up to 30 seconds.",
    moves: [{first: {w3: "reported 3, not accepted yet"}, who: "w3 is done", say: "All 61 call sites ported", go: "w3 daemon orch"}]},
  {title: "The Orchestrator grades it", tool: "task_grade", text: "It checks each criterion against the work, here with tests and the diff. Every one has to pass.",
    moves: [{who: "Orchestrator", say: "t3 passes every criterion", go: "orch daemon", then: [{w3: "accepted"}]}]},
  {title: "The Orchestrator merges and replies", text: "Once t3 is accepted, it merges the branch from the agent’s `git worktree`.",
    moves: [{who: "Orchestrator", say: "Merged. t4 to t8 can start", go: "orch daemon you"}]},
];

const split = [
  {title: "t9 depends on t4 to t8", tool: "task_queue", text: "It lists them in `after` and is blocked until all five are accepted.",
    moves: [{who: "Orchestrator", say: "Migrate, then verify E2E", go: "orch daemon w4 w12", drop: {w4: "queued", w12: "queued, blocked on t4 to t8"}}]},
  {title: "t4 starts immediately", text: "No open dependency. Up to 8 concurrent agents, maximum depth 3.",
    moves: [{then: [{w4: "working"}, {w4: "working 1"}]}]},
  {title: "The agent fans out", tool: "task_queue", text: "It picks the models of two child tasks. Disjoint files, so they run in parallel.",
    moves: [{who: "w4 queues", say: "Backfill, change log replay", go: "w4 daemon w9 w10", drop: {w9: "queued", w10: "queued"}, then: [{w9: "working", w10: "working"}]}]},
  {title: "The parent process exits", text: "The session is kept. Its slot is free for another task.",
    moves: [{then: [{w4: "waiting 1, process exited, session kept"}, {w9: "working 1"}, {w10: "working 1"}]}]},
  {title: "Results go to the parent", text: "The daemon buffers them until no child can progress. A failure is delivered immediately.",
    moves: [{first: {w9: "done"}, who: "w9 is done", say: "Checksums match", go: "w9 daemon"},
      {first: {w10: "done"}, who: "w10 is done", say: "Replay is idempotent", go: "w10 daemon"}]},
  {title: "The parent resumes with both results", text: "New process, same session ID. Next is the cutover.",
    moves: [{who: "2 results", say: "Backfill and replay done", go: "daemon w4", then: [{w4: "working 2"}, {w4: "working 3"}]}]},
  {title: "The Orchestrator gets one result", text: "t4 is done, but not accepted yet, so t9 stays blocked.",
    moves: [{first: {w4: "reported 3, not accepted yet"}, who: "w4 is done", say: "Live migration and rollback work", go: "w4 daemon orch"}]},
  {title: "The Orchestrator grades t4 to t8", tool: "task_grade", text: "All five are accepted. t9 is now held until their branches are merged.",
    moves: [{who: "Orchestrator", say: "t4 to t8 pass every criterion", go: "orch daemon", then: [{w4: "accepted", w12: "queued, held until all five are merged"}]}]},
  {title: "It merges, then releases t9", tool: "task_release", text: "All five branches are merged. The new worktree starts at that commit.",
    moves: [{who: "Orchestrator", say: "E2E migration under write load", go: "orch daemon w12", drop: {w12: "queued"}, then: [{w12: "working"}]}]},
];

// The same path with w4 in Claude Code or w6 in Codex. `on` names the choice that shows a step.
// The Orchestrator answers what the plan already says. Only a decision that is yours reaches you.
const GONE = "process exited, session kept";
const asked = {
  w4: {open: "2 ?", orch: ["Do I migrate object storage?", "No, t5 owns that"], you: ["Can I block writes for up to 1 s?", "Yes, up to 1 s"]},
  w6: {open: "1 ?, " + GONE, orch: ["Do I index the audit log?", "No, t8 owns that"], you: ["Is 1 min of index lag OK?", "Yes, during migration"]},
};
const ask = id => {
  const {open, orch, you} = asked[id], question = {orch: orch[0], you: you[0]}, answer = {orch: orch[1], you: you[1]};
  const reply = [{who: "Orchestrator", say: answer, go: `orch daemon ${id}`, then: [{[id]: "working 3"}]}];
  return [
    {title: "The agent asks", tool: "tell_parent", text: "Persisted as #812, then delivered to the Orchestrator immediately.",
      moves: [{first: {[id]: "waiting 1 ?"}, who: `${id} asks`, say: question, go: `${id} daemon orch`, saved: "persisted as #812"}]},
    {on: "claude", title: "The turn stays open", text: "Claude Code reads messages mid-turn. The process keeps running.",
      moves: [{who: `${id} waits`, say: "Turn still open", at: id, then: [{[id]: "waiting " + open}]}]},
    {on: "queue", title: "The process exits", text: "Codex and Antigravity read messages at turn boundaries. The session is kept.",
      moves: [{who: `${id} waits`, say: "Blocked on #812", at: id, then: [{[id]: "waiting " + open}]}]},
    {on: "you", title: "The Orchestrator asks you", tool: "refer_to_user", text: "The issue does not cover this. It appears above the message box.",
      moves: [{who: "Orchestrator", say: you[0], go: "orch daemon you", then: [{[id]: "asks " + open}]}]},
    {on: "you", title: "You answer in chat", text: "Your reply quotes question #812.",
      moves: [{who: "You", say: you[1], go: "you daemon orch", then: [{[id]: "waiting " + open}]}]},
    {on: "claude", title: "The answer closes #812", tool: "worker_send", text: "Sent with `re: 812`, delivered mid-turn.", moves: reply},
    {on: "queue", title: "The session resumes", tool: "worker_send", text: "Sent with `re: 812`, delivered to a new process.", moves: reply},
  ];
};

const order = "Backfill before or after cutover?";
const peer = [
  {title: "One agent asks another", tool: "tell_worker", text: "w4 runs Claude Code and reads it mid-turn.",
    moves: [{first: {w6: "waiting 1 ?"}, who: "w6 asks", say: order, go: "w6 daemon w4", then: [{w6: "waiting 1 ?, " + GONE}]}]},
  {title: "The Orchestrator is copied", text: "It gets a `note`. Parent and child exchange messages without a copy.",
    moves: [{who: "w6 to w4", say: order, go: "daemon orch"}]},
  {title: "The other agent answers", tool: "tell_worker", text: "w6 runs Codex, so the answer resumes its session.",
    moves: [{who: "w4 answers", say: "Before. Counts must match first", go: "w4 daemon w6", then: [{w6: "working 1"}]}]},
  {title: "No answer after 2 minutes?", text: "The question escalates to the Orchestrator.",
    moves: [{first: {w6: "waiting 1 ?, " + GONE}, who: "From w6", say: order, go: "daemon orch"}]},
];

export const flows = {start, split, "ask/claude": ask("w4"), "ask/queue": ask("w6"), peer};

// Who is there before the first step.
export const before = {
  overview: {w4: "working 2", w5: "working 1", w6: "working 3", w12: "queued, blocked on t4 to t8"},
  start: {}, split: {}, ask: {w4: "working 1", w6: "working 1"}, peer: {w4: "working 2", w6: "working 1"},
};

// How many lines the picture has in a flow, with those that join on the way. The first three are always there.
export const rows = Object.fromEntries(Object.entries(before).map(([flow, there]) => {
  const moves = (flows[flow] || flows[flow + "/claude"] || []).flatMap(step => step.moves);
  return [flow, 3 + new Set([there, ...moves.flatMap(({first, drop, then = []}) => [first, drop, ...then])].flatMap(some => Object.keys(some || {}))).size];
}));
