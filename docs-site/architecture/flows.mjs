// The job, the cast and the steps of every flow. They all show one run: issue #2318 asks an established document
// workspace to keep the data of a workspace in the EU. The live demo on the home page tells the same story.
//
// go     The stops of the message. "daemon" is where the sender's stem meets the root, "daemon@w4" starts there,
//        and "bed9" is where the seed of w9 lies.
// first  What changes before the message leaves. drop: as it passes a stop. then: after it lands, one by one.
// glow   No message. Each named plant pulses in turn.
//
// A plant is "seed", "work", "rest" or "done". "ask" adds the question mark, a number opens that many leaves.
// "tag9" is the label above the seed of w9.

// The whole breakdown, shown in the overview. The run has reached the third stage.
export const plan = [
  {stage: "Explore", why: "Parallel, read only", now: "done", tasks: {t1: "Audit customer data stores", t2: "Trace request to database routing"}},
  {stage: "Interface", why: "Blocks t4 to t8", now: "done", tasks: {t3: "Region resolver interface"}},
  {stage: "Implement", why: "Parallel, disjoint files", now: "work", tasks: {t4: ["Live tenant migration", "backfill, replay, cutover"], t5: "Regional object storage and presigned URLs", t6: "Per-region search index", t7: "Background jobs, webhooks, exports", t8: "Settings UI and audit log"}},
  {stage: "Verify", why: "Sequential, after the merge", now: "seed", tasks: {t9: "E2E migration under write load", t10: "Independent code review"}},
];

// Agents are numbered as they start. A child stands on the stem of its parent.
export const agents = {
  w3: {hue: "opus", role: "Region resolver", harness: "Claude Code"},
  w4: {hue: "opus", role: "Migration", harness: "Claude Code"},
  w5: {hue: "gemini", role: "Storage", harness: "Antigravity"},
  w6: {hue: "gpt", role: "Search index", harness: "Codex"},
  w9: {hue: "gpt", role: "Backfill", harness: "Codex", parent: "w4"},
  w10: {hue: "gemini", role: "Log replay", harness: "Antigravity", parent: "w4"},
  w12: {hue: "gpt", role: "E2E test", harness: "Codex"},
};

const start = [
  {title: "You send a prompt", text: "The daemon gets it over a Unix socket, persists it, then writes it to the Orchestrator’s stdin.",
    moves: [{hue: "cream", who: "You", say: "Take #2318: EU data residency", go: "you daemon orch"}]},
  {title: "The Orchestrator picks model and effort", text: "By difficulty, model strengths, price, quota and recent failures. A model you name wins.",
    moves: [{hue: "frond", who: "Orchestrator", say: "claude-opus-5-6, high effort", at: "orch", glow: "orch orch orch"}]},
  {title: "The Orchestrator queues a task", tool: "task_queue", text: "It names `model` and `effort`. t4 to t8 depend on this interface, so t3 runs alone.",
    moves: [{hue: "frond", who: "Orchestrator", say: "Region resolver interface", go: "orch daemon bed3", drop: {bed3: {w3: "seed", tag3: "t3 queued"}}}]},
  {title: "The daemon launches the agent", text: "It checks sign-in, quota and effort first. If it refuses, the Orchestrator picks again.",
    moves: [{hue: "frond", who: "Daemon", say: "Signed in, quota left, effort OK", at: "bed3", glow: "w3 w3"}, {hue: "opus", then: [{w3: "work"}, {plot: "on"}]}]},
  {title: "The app shows progress", tool: "milestones", text: "It arrives on `/stream` and does not interrupt the Orchestrator.",
    moves: [{hue: "opus", first: {w3: "work 1"}, who: "w3 reports", say: "1 of 3 done", go: "w3 daemon you"}]},
  {title: "The result reaches the Orchestrator", text: "Results and questions are delivered immediately. Notes are batched for up to 30 seconds.",
    moves: [{hue: "opus", first: {w3: "done 3"}, who: "w3 is done", say: "All 61 call sites ported", go: "w3 daemon orch"}]},
  {title: "The Orchestrator merges and replies", text: "It verifies tests and diff, then merges the branch from the agent’s `git worktree`.",
    moves: [{hue: "frond", who: "Orchestrator", say: "Merged. t4 to t8 can start", go: "orch daemon you"}]},
];

const split = [
  {title: "t9 depends on t4 to t8", tool: "task_queue", text: "It lists them in `after` and is blocked until all five are done.",
    moves: [{hue: "frond", who: "Orchestrator", say: "Migrate, then verify E2E", go: "orch daemon bed4 bed12", drop: {bed4: {w4: "seed", tag4: "t4 queued"}, bed12: {w12: "seed", tag12: "t9 blocked on t4 to t8"}}}]},
  {title: "t4 starts immediately", text: "No open dependency. Up to 8 concurrent agents, maximum depth 3.",
    moves: [{hue: "opus", then: [{w4: "work"}, {w4: "work 1"}]}]},
  {title: "The agent fans out", tool: "task_queue", text: "It picks the models of two child tasks. Disjoint files, so they run in parallel.",
    moves: [{hue: "opus", who: "w4 queues", say: "Backfill, change log replay", go: "w4 daemon bed9 bed10", drop: {bed9: {w9: "seed", tag9: "t11"}, bed10: {w10: "seed", tag10: "t12"}}, then: [{w9: "work", w10: "work"}]}]},
  {title: "The parent process exits", text: "The session is kept. Its slot is free for another task.",
    moves: [{hue: "opus", then: [{w4: "rest 1"}, {w9: "work 1"}, {w10: "work 1"}]}]},
  {title: "Results go to the parent", text: "The daemon buffers them until no child can progress. A failure is delivered immediately.",
    moves: [{hue: "gpt", first: {w9: "done 3"}, who: "w9 is done", say: "Checksums match", go: "w9 daemon"},
      {hue: "gemini", first: {w10: "done 3"}, who: "w10 is done", say: "Replay is idempotent", go: "w10 daemon"}]},
  {title: "The parent resumes with both results", text: "New process, same session ID. Next is the cutover.",
    moves: [{hue: "frond", who: "2 results", say: "Backfill and replay done", at: "w4", go: "daemon@w4 w4", then: [{w4: "work 2"}, {w4: "work 3"}]}]},
  {title: "The Orchestrator gets one result", text: "t9 is held until all five branches are merged.",
    moves: [{hue: "opus", first: {w4: "done 3", tag12: "t9 held"}, who: "w4 is done", say: "Live migration and rollback work", go: "w4 daemon orch"}]},
  {title: "It merges, then releases t9", tool: "task_release", text: "All five branches are merged. The new worktree starts at that commit.",
    moves: [{hue: "frond", who: "Orchestrator", say: "E2E migration under write load", go: "orch daemon bed12", then: [{w12: "work"}]}]},
];

// The same path with w4 in Claude Code or w6 in Codex. `on` names the choice that shows a step.
// The Orchestrator answers what the plan already says. Only a decision that is yours reaches you.
const asked = {
  w4: {orch: ["Do I migrate object storage?", "No, t5 owns that"], you: ["Can I block writes for up to 1 s?", "Yes, up to 1 s"]},
  w6: {orch: ["Do I index the audit log?", "No, t8 owns that"], you: ["Is 1 min of index lag OK?", "Yes, during migration"]},
};
const ask = id => {
  const {orch, you} = asked[id], question = {orch: orch[0], you: you[0]}, answer = {orch: orch[1], you: you[1]};
  const reply = [{hue: "frond", who: "Orchestrator", say: answer, go: `orch daemon ${id}`, then: [{[id]: "work 3"}]}];
  return [
    {title: "The agent asks", tool: "tell_parent", text: "Persisted as #812, then delivered to the Orchestrator immediately.",
      moves: [{hue: agents[id].hue, first: {[id]: "work ask 1"}, who: `${id} asks`, say: question, go: `${id} daemon orch`, saved: "persisted as #812"}]},
    {on: "claude", title: "The turn stays open", text: "Claude Code reads messages mid-turn. The process keeps running.",
      moves: [{hue: agents[id].hue, who: `${id} waits`, say: "Turn still open", at: id, glow: id, then: [{[id]: "work ask 2"}]}]},
    {on: "queue", title: "The process exits", text: "Codex and Antigravity read messages at turn boundaries. The session is kept.",
      moves: [{hue: agents[id].hue, who: `${id} waits`, say: "Blocked on #812", at: id, glow: id, then: [{[id]: "rest ask 1"}]}]},
    {on: "you", title: "The Orchestrator asks you", tool: "refer_to_user", text: "The issue does not cover this. It appears above the message box.",
      moves: [{hue: "frond", who: "Orchestrator", say: you[0], go: "orch daemon you"}]},
    {on: "you", title: "You answer in chat", text: "Your reply quotes question #812.",
      moves: [{hue: "cream", who: "You", say: you[1], go: "you daemon orch"}]},
    {on: "claude", title: "The answer closes #812", tool: "worker_send", text: "Sent with `re: 812`, delivered mid-turn.", moves: reply},
    {on: "queue", title: "The session resumes", tool: "worker_send", text: "Sent with `re: 812`, delivered to a new process.", moves: reply},
  ];
};

const order = "Backfill before or after cutover?";
const peer = [
  {title: "One agent asks another", tool: "tell_worker", text: "w4 runs Claude Code and reads it mid-turn.",
    moves: [{hue: "gpt", first: {w6: "work ask 1"}, who: "w6 asks", say: order, go: "w6 daemon w4", then: [{w6: "rest ask 1"}]}]},
  {title: "The Orchestrator is copied", text: "It gets a `note`. Parent and child exchange messages without a copy.",
    moves: [{hue: "gpt", who: "Copy, w6 to w4", say: order, go: "daemon@w6 orch"}]},
  {title: "The other agent answers", tool: "tell_worker", text: "w6 runs Codex, so the answer resumes its session.",
    moves: [{hue: "opus", who: "w4 answers", say: "Before. Counts must match first", go: "w4 daemon w6", then: [{w6: "work 1"}]}]},
  {title: "No answer after 2 minutes?", text: "The question escalates to the Orchestrator.",
    moves: [{hue: "gpt", first: {w6: "rest ask 1"}, who: "Escalated from w6", say: order, go: "daemon@w6 orch"}]},
];

export const flows = {start, split, "ask/claude": ask("w4"), "ask/queue": ask("w6"), peer};

// What grows before the first step.
export const before = {
  overview: {w4: "work 2", w5: "work 1", w6: "work 3", w12: "seed", tag12: "t9 blocked on t4 to t8"},
  start: {}, split: {}, ask: {w4: "work 1", w6: "work 1"}, peer: {w4: "work 2", w6: "work 1"},
};
