import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "vitest"
import type { AgentMessage, RosterRow } from "../src/bridge/data"
import { Crew, type Exchange } from "../src/lib/crew"
import { family, modelName } from "../src/lib/models"
import { outline } from "../src/lib/outline"

const fixture: { run: string; stream: string[] } = JSON.parse(
  readFileSync(new URL("../../tests/live-fixture.json", import.meta.url), "utf8"),
)
const run: string = fixture.run

// The webview receives what live.rs forwards: one row or one v1 message of this run per line.
function feed(crew: Crew, lines: string[] = fixture.stream) {
  const pulses: Exchange[] = []
  let live = false
  for (const raw of lines) {
    let row
    try {
      row = JSON.parse(raw)
    } catch {
      continue
    }
    if (row.snapshot === "end") {
      live = true
      continue
    }
    if (Object.keys(row).length !== 1 || row.snapshot) continue
    if (!row.msg) {
      crew.row(row, { replay: !live })
      continue
    }
    if (row.msg.v === 1 && row.msg.run === run) pulses.push(...crew.message(row.msg, { replay: !live }))
  }
  return pulses
}
const ids = (list: { id: string }[]) => list.map((w) => w.id)
const msg = (
  seq: number,
  from: string,
  to: string,
  kind: string,
  text?: string,
  extra: Partial<AgentMessage> = {},
): AgentMessage => ({ seq, run, from, to, kind, text, re: null, ts_ms: 1797886900000 + seq, ...extra })

test("Peer traffic travels once, in order, without making the person answer", () => {
  const crew = new Crew(run)
  for (const id of ["w1", "w2"]) crew.row({ event: { run_id: run, agent_id: id, kind: "agent_start" } })
  const messages = [
    msg(1, "w2", "w1", "question", "Ready?"),
    msg(3, "w1", "w2", "answer", "Yes", { re: 1 }),
    msg(5, "w2", "w1", "note", "Thanks"),
  ]
  for (const m of messages) {
    const { from, to, kind, seq } = m
    assert.deepEqual(
      crew.message(m).map(({ from, to, kind }) => ({ from, to, kind })),
      [{ from, to, kind }],
    )
    assert.deepEqual(crew.message(msg(seq + 1, from, "lead", "note", m.text, { copy_of: seq })), [])
    assert.deepEqual(crew.view().questions, [])
  }
  for (const w of crew.view().workers) {
    assert.deepEqual(
      w.history.map((m) => m.seq),
      [1, 3, 5],
    )
    assert.ok(w.history[0].answered)
    assert.equal(w.note, null)
  }
  const replay = new Crew(run)
  for (const m of messages) assert.deepEqual(replay.message(m, { replay: true }), [])
  assert.deepEqual(replay.message(messages[2]), [])
  assert.equal(replay.worker("w1").history.length, 3)
})

test("Only the escalation asks the Orchestrator, even if the copy arrives alone", () => {
  const crew = new Crew(run)
  const copy = msg(8, "w1", "lead", "note", "[question to w2, #7] Ready?", { copy_of: 7 })
  assert.deepEqual(crew.message(copy), [])
  assert.deepEqual(crew.view().workers, [])
  const question = msg(9, "w1", "lead", "question", "No answer from w2", { escalated_from: 7, ts_ms: copy.ts_ms! + 120000 })
  assert.equal(crew.message(question)[0].seq, 9)
  assert.equal(crew.view().questions[0].question!.seq, 9)
  assert.equal(crew.message(msg(10, "w1", "lead", "note", copy.text)).length, 1)
})

test("The fixture builds ten workers in launch order with their states, questions and results", () => {
  const crew = new Crew(run)
  const pulses = feed(crew)
  const { workers, questions } = crew.view()
  assert.deepEqual(ids(workers), ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10"])
  const states = Object.groupBy(workers, (w) => w.state!)
  assert.deepEqual(
    Object.entries(states)
      .map(([state, list]) => [state, list.length])
      .sort(),
    [
      ["done", 1],
      ["failed", 1],
      ["waiting", 1],
      ["working", 7],
    ],
  )
  const [w1, w2, w3] = workers
  assert.equal(w1.name, "Researcher")
  assert.equal(modelName(w1.model), "Haiku 5.5")
  assert.equal(family(w1.model), "haiku")
  assert.equal(w1.state, "done")
  assert.equal(w1.reply!.text, "Two helpers are unused: slug_old and to_slug.\nBoth are safe to delete.")
  assert.equal(w1.note!.text, "Found three helpers. Two look unused.")
  assert.deepEqual(w1.progress, [1, 3])
  // The lead answered w2's question, so it works again. Its full access stays visible.
  assert.equal(w2.state, "working")
  assert.equal(w2.question, null)
  assert.equal(w2.full, true)
  assert.ok(w2.history.find((row) => row.seq === 9)?.answered)
  assert.equal(w3.state, "failed")
  assert.equal(w3.reply!.text, "Tests could not start: the fixture folder is missing.")
  assert.deepEqual(ids(questions), ["w5"])
  assert.equal(questions[0].question!.text, "Which palette should the chart use?")
  assert.equal(workers[3].note!.text, "Empty state drafted   in two sizes.")
  // The broadcast reached everyone who was still working when it was sent.
  for (const w of [w1, w2, w3])
    assert.ok(
      w.history.some((row) => row.seq === 11 && row.dir === "out"),
      w.id,
    )
  assert.ok(!workers[4].history.some((row) => row.seq === 11))
  // Unknown kinds, senders and statuses, and other runs, never change anything.
  assert.ok(!crew.workers.has("../w1"))
  assert.equal(crew.workers.get("w2")!.history.filter((row) => row.dir === "in").length, 1)
  assert.deepEqual(
    pulses.map((p) => `${p.from}>${p.to} ${p.kind}`),
    [
      "w1>lead note",
      "w2>lead question",
      "lead>w2 answer",
      "lead>w1,w2,w3 note",
      "w3>lead done",
      "w1>lead done",
      "w5>lead question",
      "w4>lead note",
    ],
  )
  assert.equal(pulses[4].status, "failed")
  assert.equal(crew.describe("w2"), "w2 · Coder · Astra 6.3")
})

test("Replayed history changes state but never travels, and a final state holds", () => {
  const crew = new Crew(run)
  const lines = fixture.stream.filter((line: string) => !line.includes("snapshot"))
  // Without the end of the snapshot, everything is replay.
  assert.deepEqual(feed(crew, ['{"snapshot":"begin"}', ...lines]), [])
  assert.equal(crew.workers.get("w1")!.state, "done")
  // A late, older question cannot reopen a finished worker.
  assert.deepEqual(crew.message(msg(7, "w1", "lead", "question", "Still there?")), [])
  assert.equal(crew.workers.get("w1")!.state, "done")
  assert.equal(crew.view().questions.length, 1)
  // The same sequence number never counts twice.
  assert.deepEqual(crew.message(msg(23, "w5", "lead", "question", "Which palette should the chart use?")), [])
  const stopped = new Crew(run)
  stopped.row({ event: { run_id: run, agent_id: "w4", kind: "agent_start", seq: 1 } })
  stopped.message(msg(5, "w4", "lead", "done", "Stopped by the lead.", { status: "stopped" }))
  stopped.row({ event: { run_id: run, agent_id: "w4", kind: "agent_end", ok: true, seq: 6 } })
  assert.equal(stopped.workers.get("w4")!.state, "stopped")
  assert.equal(stopped.row({ event: { run_id: "other", agent_id: "w4", kind: "agent_start", seq: 9 } }), null)
})

test("Roster and mailbox replay agree when a worker resumes and asks again", () => {
  const start = (seq: number) => ({ event: { run_id: run, agent_id: "w1", kind: "agent_start", seq } })
  const mail = [
    msg(2, "w1", "lead", "done", "First result", { status: "idle" }),
    msg(5, "w1", "lead", "question", "Second task?"),
    msg(6, "w1", "lead", "note", "Waiting for input"),
  ]
  const roster: (RosterRow | AgentMessage)[] = [
    start(1),
    mail[0],
    { event: { ...start(3).event, kind: "agent_end" } },
    start(4),
    ...mail.slice(1),
  ]
  for (let split = 0; split <= roster.length; split++) {
    const crew = new Crew(run)
    for (const entry of [...roster.slice(0, split), ...mail, ...roster.slice(split)]) {
      if ("event" in entry) crew.row(entry)
      else assert.deepEqual(crew.message(entry as AgentMessage, { replay: true }), [])
    }
    const {
      workers: [w],
      questions,
    } = crew.view()
    assert.equal(w.state, "waiting", "mail after roster row " + split)
    assert.equal(questions[0].question!.seq, 5)
    assert.equal(w.note!.seq, 6)
    assert.deepEqual(
      w.history.map((entry) => entry.seq),
      [2, 5, 6],
    )
  }
})

test("A delayed waiting signal cannot replace a resumed worker's mailbox state", () => {
  const agent = { run_id: run, agent_id: "w1" }
  const start = { event: { ...agent, kind: "agent_start", seq: 1, ts_ms: 1001 } }
  const waiting = { worker_state: { ...agent, state: "waiting", reason: "First build", ts_ms: 1002 } }
  const end = { event: { ...agent, kind: "agent_end", seq: 2, ts_ms: 1003 } }
  const resume = { event: { ...start.event, seq: 4, ts_ms: 1005 } }
  const mail = [
    msg(3, "w1", "lead", "done", "Finished", { status: "idle", ts_ms: 1004 }),
    msg(5, "w1", "lead", "note", "Resumed", { ts_ms: 1006 }),
  ]
  const orders: (RosterRow | AgentMessage)[][] = [
    [start, waiting, end, mail[0], resume, mail[1]],
    [start, ...mail, waiting, end, resume],
  ]
  for (const order of orders) {
    const crew = new Crew(run)
    for (const row of order)
      if ("kind" in row) crew.message(row, { replay: true })
      else crew.row(row)
    const w = crew.workers.get("w1")!
    assert.equal(w.state, "working")
    assert.equal(w.reason, "")
    crew.row({ speech: { ...agent, text: "Old attempt", ts_ms: 1002 } })
    assert.equal(w.say, "")
    crew.row({ worker_state: { ...waiting.worker_state, ts_ms: 1007, reason: "Next build" } })
    assert.equal(w.reason, "Next build")
  }
})

test("Notes preserve waiting within an attempt and a queued restart clears it", () => {
  const agent = { run_id: run, agent_id: "w1" }
  const event = (seq: number, kind: string) => ({ event: { ...agent, kind, seq, ts_ms: 1000 + seq } })
  const waiting = { worker_state: { ...agent, state: "waiting", reason: "Build", ts_ms: 1002 } }
  const note = msg(5, "w1", "lead", "note", "Checking", { ts_ms: 1005 })
  for (const restart of [false, true]) {
    const roster: RosterRow[] = [event(1, "agent_start"), waiting]
    if (restart) roster.push(event(3, "agent_end"), event(4, "agent_start"))
    for (let split = 0; split <= roster.length; split++) {
      const crew = new Crew(run)
      for (const row of roster.slice(0, split)) crew.row(row)
      crew.message(note, { replay: true })
      for (const row of roster.slice(split)) crew.row(row)
      const w = crew.workers.get("w1")!
      assert.equal(w.state, restart ? "working" : "waiting", "Mailbox after row " + split)
      assert.equal(w.reason, restart ? "" : "Build")
    }
  }
})

test("A delayed answer marks history even when the mailbox already closed the question", () => {
  const crew = new Crew(run)
  crew.message(msg(1, "w1", "lead", "question", "Ship?"))
  crew.message(msg(3, "w1", "lead", "done", "Finished", { status: "idle" }))
  crew.message(msg(2, "lead", "w1", "answer", "Yes", { re: 1 }))
  const w = crew.workers.get("w1")!
  assert.equal(w.history[0].answered, true)
  assert.equal(w.state, "done")
})

test("A queued resume keeps questions until a result closes them, even when mail ran ahead", () => {
  for (const done of [true, false]) {
    const crew = new Crew(run)
    crew.message(msg(2, "w1", "lead", "question", "Choice?"), { replay: true })
    if (done) crew.message(msg(4, "w1", "lead", "done", "Finished", { status: "idle" }), { replay: true })
    crew.message(msg(6, "w1", "lead", "question", "Next?"), { replay: true })
    for (const [seq, kind] of [
      [1, "agent_start"],
      [3, "agent_end"],
      [5, "agent_start"],
    ] as const) {
      crew.row({ event: { run_id: run, agent_id: "w1", kind, seq } })
    }
    assert.deepEqual(
      crew.view().questions.map((w) => w.question!.seq),
      done ? [6] : [2, 6],
    )
    assert.equal(crew.worker("w1").state, "waiting")
  }
})

test("Broadcast history and traffic follow the recipients recorded at send time", () => {
  const broadcast = msg(5, "lead", "*", "note", "Update", { recipients: ["w1", "w3"] })
  for (const replay of [true, false]) {
    const crew = new Crew(run)
    // The roster snapshot includes even the agents created after this broadcast.
    for (const id of ["w1", "w2", "w3", "w4"]) crew.row({ agent: { agent_id: id, run_id: run } })
    for (const [index, id] of ["w1", "w2", "w3"].entries()) {
      crew.row({ event: { agent_id: id, run_id: run, kind: "agent_start", seq: index + 1 } })
    }
    crew.row({ event: { agent_id: "w3", run_id: run, kind: "agent_end", seq: 4 } })
    const pulses = crew.message(broadcast, { replay })
    crew.row({ event: { agent_id: "w4", run_id: run, kind: "agent_start", seq: 6 } })
    assert.deepEqual(ids(crew.view().workers.filter((w) => w.history.length)), ["w1", "w3"])
    assert.deepEqual(
      pulses.map((p) => p.to),
      replay ? [] : [["w1", "w3"]],
    )
    assert.deepEqual(crew.message(broadcast), [])
  }
})

test("Long runs bound message history and keep replay idempotent across both directions", () => {
  const crew = new Crew(run)
  const first = msg(1, "w1", "lead", "note", "first")
  crew.message(first)
  for (let seq = 2; seq <= 1000; seq++) {
    crew.message(msg(seq * 2, "w1", "lead", "note", "Progress " + seq))
  }
  assert.equal(crew.workers.get("w1")!.history.length, 60)
  for (const collection of Object.values(crew)) {
    if (collection instanceof Map || collection instanceof Set) assert.ok(collection.size <= 60)
  }
  assert.deepEqual(crew.message(first), [])
  // The mailbox can pass a lead send that only the roster stream sees.
  assert.equal(crew.message(msg(801, "lead", "w1", "note", "From lead")).length, 1)
  assert.deepEqual(crew.message(msg(801, "lead", "w1", "note", "From lead")), [])
})

test("Escalating a peer question clears its peer status and preserves a completed attempt", () => {
  const crew = new Crew(run)
  const agent = { agent_id: "w1", run_id: run }
  crew.row({ event: { ...agent, kind: "agent_start", seq: 1 } })
  const ask = (seq: number) => crew.message(msg(seq, "w1", "w2", "question", "Ready?"))
  const escalate = (seq: number) => crew.message(msg(seq + 1, "w1", "lead", "question", "Ready?", { escalated_from: seq }))
  ask(2)
  const worker = crew.worker("w1")
  assert.equal(worker.question!.peer, "w2")
  escalate(2)
  assert.equal(worker.question!.peer, undefined)
  assert.equal(worker.question!.seq, 3)
  ask(4)
  crew.message(msg(5, "w1", "lead", "done", "Done", { status: "idle" }))
  const end = worker.end
  crew.message(msg(6, "w1", "lead", "question", "Ready?", { escalated_from: 4 }))
  assert.equal(worker.end, end)
  assert.equal(worker.state, "done")
  assert.equal(worker.reply!.text, "Done")
  assert.equal(worker.question, null)
})

test("Reading an alias never adds a worker, and s1 and s2 hold as agents join", () => {
  const crew = new Crew(run)
  const join = (id: string, seq: number) => {
    crew.row({ agent: { agent_id: id, run_id: run, specialist: "general-purpose" } })
    crew.row({ event: { agent_id: id, run_id: run, kind: "agent_start", seq } })
  }
  join("afdd8e1eb5321a4c", 1)
  assert.equal(crew.alias("afdd8e1eb5321a4c"), "s1")
  const before = [...crew.workers.keys()]
  assert.equal(crew.alias("b07e2d9f4a6c81e3"), "b07e2d9f4a6c81e3")
  assert.equal(crew.alias("w9"), "w9")
  assert.deepEqual([...crew.workers.keys()], before)
  assert.equal(crew.workers.has("b07e2d9f4a6c81e3"), false)
  join("b07e2d9f4a6c81e3", 2)
  assert.equal(crew.alias("b07e2d9f4a6c81e3"), "s2")
  assert.equal(crew.alias("afdd8e1eb5321a4c"), "s1")
  join("c4e91f07d2a8b56d", 3)
  assert.equal(crew.alias("c4e91f07d2a8b56d"), "s3")
  assert.equal(crew.alias("b07e2d9f4a6c81e3"), "s2")
  assert.equal(crew.alias("afdd8e1eb5321a4c"), "s1")
})

test("A restart keeps all unanswered questions, including a second peer question", () => {
  const crew = new Crew(run)
  const start = (seq: number) => crew.row({ event: { run_id: run, agent_id: "w1", kind: "agent_start", seq } })
  start(1)
  crew.message(msg(2, "w1", "lead", "question", "Color?", { referred: true }))
  crew.message(msg(3, "w1", "w2", "question", "Width?"))
  crew.message(msg(4, "w1", "w3", "question", "Height?"))
  start(5)
  const w = crew.worker("w1")
  assert.equal(w.state, "waiting")
  assert.equal(w.question!.referred, true)
  assert.deepEqual([...w.questions.keys()], [2, 3, 4])
  crew.message(msg(6, "lead", "w1", "answer", "Green", { re: 2 }))
  crew.message(msg(7, "w3", "w1", "answer", "Ten", { re: 4 }))
  assert.equal(w.question!.peer, "w2")
  assert.equal(w.state, "waiting")
  crew.message(msg(9, "w1", "lead", "question", "Contrast?"))
  start(8)
  assert.deepEqual([...w.questions.keys()], [3, 9])
})

test("A referral comes and goes on the original question and cannot reopen it after an answer", () => {
  // A question to the Orchestrator is open either way. One to a peer is only while it is referred.
  for (const [to, open, status] of [
    ["lead", [1], "Waiting · Asked Orchestrator"],
    ["w2", [], "Waiting · Asked w2"],
  ] as const) {
    const crew = new Crew(run)
    const question = msg(1, "w1", to, "question", "Miles?")
    const shown = () => crew.view().questions.map(({ question: q }) => q.seq)
    crew.row({ agent: { run_id: run, agent_id: "w1" } })
    crew.message(question)
    crew.message(msg(2, "w1", "lead", "note", "Working"))
    assert.deepEqual(shown(), open, to)
    assert.equal(outline({ ...crew.view(), lead: { state: "working" } }).nodes.get("w1")!.status, status)
    for (const referred of [true, false, true]) {
      assert.deepEqual(crew.message({ ...question, referred }), [])
      assert.equal(crew.worker("w1").question!.referred, referred)
      assert.deepEqual(shown(), referred ? [1] : open, to)
      assert.equal(crew.traffic.length, 2)
    }
    crew.message(msg(3, to, "w1", "answer", "Yes", { re: 1 }))
    crew.message({ ...question, referred: true })
    assert.deepEqual(shown(), [], to)
  }
})

test("Answering either number settles the peer question and its escalation only", () => {
  for (const [from, re] of [
    ["w2", 1],
    ["lead", 3],
  ] as const) {
    const crew = new Crew(run)
    crew.message(msg(1, "w1", "w2", "question", "Color?"))
    crew.message(msg(2, "w1", "lead", "question", "Width?", { referred: true }))
    const escalated = msg(3, "w1", "lead", "question", "Color?", { escalated_from: 1, referred: true })
    crew.message(escalated)
    crew.message(msg(4, from, "w1", "answer", "Green", { re }))
    crew.message(escalated)
    assert.deepEqual(
      crew.view().questions.map((q) => q.question!.seq),
      [2],
    )
    assert.deepEqual(
      crew
        .worker("w1")
        .history.filter((m) => m.answered)
        .map((m) => m.seq),
      [1, 3],
    )
    assert.ok(crew.worker("w2").history[0].answered)
    assert.equal(crew.worker("w1").state, "waiting")
  }
})

test("An undelivered answer leaves the user referral and question open, including on replay", () => {
  for (const replay of [true, false]) {
    const delivered: string[] = []
    const crew = new Crew(run, (m) => delivered.push(m.kind))
    crew.message(msg(1, "w1", "lead", "question", "Color?", { referred: true }), { replay })
    const answer = msg(2, "lead", "w1", "answer", "Green", { re: 1, by: "user", rejected: ["w1"] })
    assert.deepEqual(crew.message(answer, { replay }), [])
    assert.equal(crew.view().questions[0].question!.referred, true)
    assert.equal(crew.worker("w1").history[0].answered, undefined)
    assert.deepEqual(delivered, replay ? [] : ["question"])
    assert.equal(crew.traffic.length, 1)
    crew.message(msg(3, "lead", "w1", "answer", "Blue", { re: 1 }))
    assert.deepEqual(crew.view().questions, [])
  }
})

test("task_done closes questions before the end of the turn without marking them answered", () => {
  const crew = new Crew(run)
  crew.row({ event: { run_id: run, agent_id: "w1", kind: "agent_start", seq: 1 } })
  const q = msg(2, "w1", "lead", "question", "Go?", { referred: true })
  const peer = msg(3, "w1", "w2", "question", "When?")
  for (const question of [q, peer]) crew.message(question)
  for (const question of [q, peer]) crew.message({ ...question, closed: true })
  const w = crew.worker("w1")
  assert.equal(w.end, null)
  assert.equal(w.state, "working")
  assert.equal(w.question, null)
  assert.equal(
    w.history.some((m) => m.answered),
    false,
  )
  assert.deepEqual(crew.view().questions, [])
  const reopened = new Crew(run)
  reopened.message({ ...q, closed: true }, { replay: true })
  assert.deepEqual(reopened.view().questions, [])
})

test("A first result confirms one task delivery and later replies keep their own message numbers", () => {
  const sent: Exchange[] = []
  const crew = new Crew(run, (m) => sent.push(m))
  crew.row({ task: { run_id: run, task_id: "t1", state: "done", claimed_by: "w1", created_by: "lead" } })
  crew.message(msg(2, "w1", "lead", "done", "Done", { status: "idle", task: "t1", replies_to: [] }))
  crew.message(msg(3, "lead", "w1", "note", "One change"))
  crew.message(msg(4, "w1", "lead", "done", "Changed", { status: "idle", replies_to: [3] }))
  assert.deepEqual(
    sent.map((m) => m.seq),
    [2, 3, 4],
  )
  assert.equal(crew.traffic[0].task, "t1")
  assert.equal(crew.traffic[2].task, undefined)
  assert.deepEqual(crew.worker("w1").reply!.replies_to, [3])
})

test("A task travels to its agent once, again after a retry, and not when a message wakes the agent", () => {
  const crew = new Crew(run)
  const steps: [state: string, agent: string | null, briefs: number][] = [
    ["queued", null, 0],
    ["in_progress", "w1", 1],
    ["done", "w1", 1],
    ["in_progress", "w1", 1],
    ["failed", "w1", 1],
    ["queued", "w1", 1],
    ["in_progress", "w1", 2],
    ["queued", null, 2],
    ["in_progress", "w2", 3],
  ]
  for (const [state, claimed_by, briefs] of steps) {
    crew.row({ task: { run_id: run, task_id: "t1", state, claimed_by, created_by: "lead", brief: "Fix it" } })
    assert.equal(crew.traffic.filter((m) => m.kind === "brief").length, briefs, `${state} ${claimed_by}`)
  }
})

test("A live rejection restores the question and referral after the answer cleared both copies", () => {
  for (const [from, re] of [
    ["w2", 1],
    ["lead", 2],
  ] as const) {
    const crew = new Crew(run)
    const original = msg(1, "w1", "w2", "question", "Color?")
    const passed = msg(2, "w1", "lead", "question", "Color?", { escalated_from: 1 })
    const answer = msg(3, from, "w1", "answer", "Green", { re, ...(re === 2 ? { asked: 1 } : {}) })
    for (const q of [original, passed]) crew.message({ ...q, referred: true })
    crew.message(answer)
    for (const q of [original, passed]) crew.message(q)
    assert.deepEqual(crew.view().questions, [])
    crew.message({ ...answer, rejected: ["w1"] })
    for (const q of [original, passed]) crew.message({ ...q, referred: true })
    assert.deepEqual(
      crew.view().questions.map(({ question: q }) => [q.seq, q.referred]),
      [[2, true]],
    )
    assert.deepEqual(
      crew.traffic.map((m) => m.seq),
      [1, 2],
    )
    for (const id of ["w1", "w2"]) assert.ok(crew.worker(id).history.every((m) => !m.answered && m.seq !== 3))
    crew.message(msg(4, "w2", "w1", "answer", "Blue", { re: 1 }))
    crew.message({ ...answer, rejected: ["w1"] })
    assert.equal(crew.worker("w1").question, null)
  }
})

test("A rejected answer alone can reopen a question after history rolls over, until closure", () => {
  const crew = new Crew(run)
  const question = msg(1, "w1", "w2", "question", "Units?")
  const answer = msg(2, "w2", "w1", "answer", "Meters", { re: 1 })
  crew.message(question)
  crew.message(answer)
  for (let seq = 3; seq < 70; seq++) crew.message(msg(seq, "w2", "w1", "note", "Update"))
  crew.message({ ...answer, rejected: ["w1"] })
  assert.equal(crew.worker("w1").question?.text, "Units?")
  assert.equal(crew.worker("w1").state, "waiting")
  crew.message({ ...answer, seq: 70 })
  crew.message({ ...question, closed: true })
  crew.message({ ...answer, seq: 70, rejected: ["w1"] })
  assert.equal(crew.worker("w1").question, null)
})

test("Closed questions keep their answer, and rejected questions and broadcasts lose only failed deliveries", () => {
  const crew = new Crew(run)
  const question = msg(1, "w1", "w2", "question", "Units?")
  crew.message(question)
  crew.message(msg(2, "w2", "w1", "answer", "Meters", { re: 1 }))
  crew.message({ ...question, closed: true })
  assert.equal(crew.worker("w1").history[0].answered, true)
  const failed = { ...question, seq: 3 }
  crew.message(failed)
  crew.message({ ...failed, rejected: ["w2"] })
  assert.equal(crew.worker("w1").question, null)
  const note = msg(4, "lead", "*", "note", "Ready", { recipients: ["w1", "w2", "w3"] })
  crew.message(note)
  for (const rejected of [["w2"], ["w2", "w3"]]) crew.message({ ...note, rejected })
  assert.deepEqual(
    crew.traffic.map((m) => m.seq),
    [1, 2, 4],
  )
  assert.deepEqual(crew.traffic.at(-1)!.to, ["w1"])
  assert.deepEqual(
    crew.worker("w2").history.map((m) => m.seq),
    [1, 2],
  )
  assert.deepEqual(crew.worker("w3").history, [])
  crew.message({ ...note, rejected: note.recipients })
  assert.deepEqual(
    crew.traffic.map((m) => m.seq),
    [1, 2],
  )
})
