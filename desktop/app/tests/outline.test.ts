import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "vitest"
import { Crew } from "../src/lib/crew"
import { outline, route } from "../src/lib/outline"
import { agent, event, run, task } from "./roster"

const lead = { state: "working", model: "claude-opus-5-6" }
const view = (crew: Crew) => ({ ...crew.view(), lead })
const list = (rows: { key: string }[]) => rows.map((row) => row.key)

test("Rows join in either order, with assigned, waiting and inherited identities counted once", () => {
  const input = [
    task(1),
    task(3, { parent_task_id: "t1", created_by: "w1" }),
    task(2, { position: 0, state: "queued", claimed_by: null, after: ["t1"] }),
    agent(1),
    agent(3, { model: "agy:claude-opus-5-5" }),
    agent(0, { agent_id: "a01", parent_id: "w3", task_id: undefined, role: undefined, model: undefined }),
    { queue: { run_id: run, paused: null, running: 7 } },
  ]
  for (const rows of [input, [...input].reverse()]) {
    const crew = new Crew(run)
    for (const row of rows) crew.row(row, { replay: true })
    crew.row({ event: { run_id: run, agent_id: "w1", kind: "agent_start" } })
    crew.row({ event: { run_id: run, agent_id: "a01", kind: "agent_start" } })
    crew.row({ worker_state: { run_id: run, agent_id: "w1", state: "waiting", reason: "CI" } })
    assert.equal(crew.row(task(4, { run_id: "r8" })), null)
    const data = outline(view(crew))
    assert.deepEqual(list(data.all), ["t2", "t1", "t3", "a01"])
    assert.equal(data.nodes.get("t2")!.reason, "After t1")
    assert.equal(data.nodes.get("t1")!.status, "Waiting on CI")
    const sub = data.nodes.get("a01")!
    assert.equal(sub.id, "s1")
    assert.equal(sub.depth, 3)
    assert.equal(sub.model, "Opus 5.5")
    assert.ok(sub.via)
  }
})

test("An agent of a daemon that is gone is offline", () => {
  const crew = new Crew(run)
  for (const row of [task(1), agent(1), event("w1", "agent_start")]) crew.row(row)
  for (const [connection, status] of [["live", "In progress"], ["connecting", "Starting"], ["disconnected", "Offline"]] as const)
    assert.equal(outline({ ...crew.view(connection), lead }).nodes.get("t1")!.status, status, connection)
})

test("An Orchestrator without agents says so", () => {
  assert.equal(outline(view(new Crew(run))).nodes.get("lead")!.status, "No tasks yet")
})

test("A subagent that never reports a start stays out of the tree", () => {
  const crew = new Crew(run)
  const rows = () => list(outline(view(crew)).all)
  for (const row of [
    task(1),
    agent(1),
    { agent: { run_id: run, agent_id: "a01", model: "claude-haiku-5-5" } },
    { event: { run_id: run, agent_id: "a01", kind: "usage", estimated_usd: 0.001 } },
  ])
    crew.row(row)
  assert.deepEqual(rows(), ["t1"])
  crew.row({ event: { run_id: run, agent_id: "a01", kind: "agent_start" } })
  assert.deepEqual(rows(), ["t1", "a01"])
})

test("Helpers cut off with their worker stop, even through a follow-up, and a late end corrects them", () => {
  const crew = new Crew(run)
  const helper = { agent: { run_id: run, agent_id: "a01", parent_id: "w1" } }
  const nested = { agent: { run_id: run, agent_id: "a02", parent_id: "a01" } }
  let seq = 0
  const signal = (id: string, kind: string, ok?: number) => crew.row(event(id, kind, { seq: ++seq, ok }))
  const states = () => ["a01", "a02"].map((id) => outline(view(crew)).nodes.get(id)!.state)
  for (const row of [task(1), agent(1), helper, nested]) crew.row(row)
  for (const id of ["w1", "a01", "a02"]) signal(id, "agent_start")
  assert.deepEqual(states(), ["working", "working"])
  signal("w1", "agent_end", 0)
  assert.deepEqual(states(), ["stopped", "stopped"])
  signal("a01", "agent_end", 1)
  assert.deepEqual(states(), ["done", "stopped"])
  signal("w1", "agent_start")
  assert.deepEqual(states(), ["done", "stopped"])
  crew.row(agent(2, { parent_id: "w1" }))
  signal("w2", "agent_start")
  signal("w1", "agent_end", 1)
  assert.equal(crew.workers.get("w2")!.state, "working")
})

test("An agent says who chose its model, and what set its effort only when that is known", () => {
  for (const [chosen_by, source, expected] of [
    ["lead", "explicit", ["Model chosen by the Orchestrator", "high effort"]],
    ["w2", "default", ["Model chosen by w2", "high effort (the model's default)"]],
    [null, "climbed", ["high effort (raised after a failure)"]],
    [undefined, undefined, ["high effort"]],
  ] as const) {
    const crew = new Crew(run)
    crew.row(task(1, { chosen_by }))
    crew.row(agent(1, { effort: "high", effort_source: source }))
    assert.deepEqual(outline(view(crew)).nodes.get("t1")!.choice, expected)
  }
})

test("Parent and Orchestrator claims retain the task id without adding agents", () => {
  const crew = new Crew(run)
  for (const row of [
    task(1),
    agent(1),
    task(2, { claimed_by: "lead" }),
    task(3, { claimed_by: "w1", parent_task_id: "t1", created_by: "w1" }),
  ])
    crew.row(row)
  const { agents, nodes } = outline(view(crew))
  assert.equal(agents.get("w1")!.key, "t1")
  assert.equal(nodes.get("t2")!.role, "Orchestrator")
  assert.equal(nodes.get("t3")!.role, "Coder")
  assert.equal(nodes.get("t3")!.parent!.key, "t1")
})

test("The queue explains its pause, and a restart ends a task that nobody cancelled", () => {
  const crew = new Crew(run)
  for (const row of [
    task(1, { state: "cancelled", reason: "Interrupted by a restart" }),
    task(2, { state: "queued", claimed_by: null }),
    { queue: { run_id: run, running: 0, paused: "Start limit" } },
  ])
    crew.row(row)
  const { paused, nodes } = outline(view(crew))
  assert.deepEqual([paused, nodes.get("t2")!.reason, nodes.get("t1")!.status], ["Start limit", "Paused", "Ended"])
})

test("Trace both directions through the actual fork and light a hidden endpoint's visible ancestor", () => {
  const crew = new Crew(run)
  for (const row of [
    task(1),
    task(2),
    task(3, { parent_task_id: "t1" }),
    task(4, { parent_task_id: "t1" }),
    task(5, { parent_task_id: "t3" }),
  ])
    crew.row(row)
  const { agents, nodes } = outline(view(crew))
  function path(from: string, to: string | string[]) {
    return route({ from, to }, agents, nodes)!
  }
  assert.deepEqual(path("w1", "w5").paths[0]!.keys, ["t1", "t3", "t5"])
  assert.deepEqual(path("w5", "w1").paths[0]!.keys, ["t5", "t3", "t1"])
  const peer = path("w4", "w5")
  assert.deepEqual(peer.paths, [{ keys: ["t4", "t1", "t3", "t5"], peer: true }])
  assert.deepEqual([...peer.ends], ["t4", "t5"])
  const broadcast = path("lead", ["w1", "w3", "w4", "w5"])
  assert.deepEqual(
    broadcast.paths.map((p) => p.keys),
    [
      ["lead", "t1"],
      ["t1", "t3"],
      ["t1", "t4"],
      ["t3", "t5"],
    ],
  )
  assert.deepEqual(path("lead", ["w5", "w3", "w4", "w1"]).paths, broadcast.paths)
  nodes.delete("t5")
  assert.deepEqual([...path("w4", "w5").ends], ["t4", "t3"])
})

test("Engine stream joins pickup, repeated referral and relay with no extra exchanges", () => {
  // The task and referral fixtures from the engine's queue integration tests,
  // with the timestamps, brief and event key normalized for this run.
  const rows = readFileSync(new URL("../../tests/tree-stream.jsonl", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((text) => JSON.parse(text))
  const crew = new Crew("r")
  const states = new Set(),
    referrals = []
  for (const row of rows) {
    if (row.msg) {
      crew.message(row.msg)
      referrals.push(crew.view().questions.some(({ question }) => question.referred))
    } else crew.row(row)
    const data = outline(view(crew))
    assert.deepEqual(list(data.all), ["t1"])
    states.add(data.all[0].state)
  }
  assert.deepEqual([...states], ["queued", "working", "waiting"])
  assert.deepEqual(referrals, [false, true, false, false])
  assert.deepEqual(
    crew.traffic.map((m) => m.kind),
    ["brief", "question", "answer"],
  )
})
