// @vitest-environment happy-dom
import { expect, test } from "vitest"
import type { AgentMessage, Criterion, FileRow, LiveStatus, RosterRow, TaskRow } from "../src/bridge/data"
import { criterionResult, grade, orderCriteria, revisions } from "../src/lib/rubric"
import { lasting } from "../src/lib/words"
import type { Turn } from "../src/lib/work"
import { Agents } from "../src/state/agents"
import { Questions } from "../src/state/questions"
import { handClock } from "./clock"
import { FakeBridge } from "./page"
import { agent, event, mail, run, task } from "./roster"

async function setup() {
  const { timers, due, pass } = handClock(), bridge = new FakeBridge(), notes: string[] = [], files: [string, boolean][] = []
  const ui = { hidden: false, calm: false, writing: false, reconnected: 0 }, frames: (() => void)[] = []
  const clock = { now: timers.now, requestFrame: (act: () => void) => frames.push(act), cancelFrame: () => {}, reducedMotion: () => ui.calm } as never
  const questions = new Questions((text) => notes.push(text), () => ui.writing)
  const agents = new Agents({
    bridge, questions, timers, clock, hidden: () => ui.hidden, reconnected: () => ui.reconnected++,
    file: ({ path }, live) => files.push([path, live]),
  })
  await agents.start()
  await agents.follow(run)
  const frame = () => frames.splice(0).forEach((act) => act())
  const connect = (status: LiveStatus) => bridge.emit("live-connection", { run, status })
  const rows = (...list: RosterRow[]) => list.forEach((row) => bridge.emit("live-row", row))
  return {
    agents, questions, notes, files, ui, bridge, due, pass, frame, connect, rows, frames,
    say: (msg: AgentMessage, replay = false) => bridge.emit("live-msg", { run, replay, msg }),
    keys: () => agents.running.get().map(({ key }) => key),
    member: (key: string) => agents.running.get().find((member) => member.key === key)!,
    live(...list: RosterRow[]) {
      rows(...list)
      connect("live")
      frame()
    },
  }
}

test("An event changes only the members it touches, once per frame", async () => {
  const { agents, live, rows, member, frame, frames, pass } = await setup()
  live(task(1), agent(1), event("w1", "agent_start"), task(2, { after: ["t1"], parent_task_id: "t1", created_by: "w1" }), agent(2))
  expect(member("t2")).toMatchObject({ parent: "t1", after: ["t1"], title: "Task 2" })
  const other = member("t2"), names = agents.names.get()
  let draws = 0
  agents.running.subscribe(() => draws++)
  rows({ speech: { run_id: run, agent_id: "w1", text: "Reading" } }, { speech: { run_id: run, agent_id: "w1", text: "Testing" } })
  expect(frames).toHaveLength(1)
  frame()
  expect([draws, member("t1").now, member("t2") === other, agents.names.get() === names]).toEqual([1, "Testing", true, true])
  const drawn = agents.running.get()
  // The same row again, and a row of another run.
  rows({ speech: { run_id: run, agent_id: "w1", text: "Testing" } }, task(3, { run_id: "r8" }))
  frame()
  expect(agents.running.get() === drawn).toBe(true)
  pass(1000)
  rows({ milestone: { run_id: run, agent_id: "w1", done: 3, total: 4, label: "Run the tests" } })
  frame()
  expect(member("t1")).toMatchObject({ now: "Run the tests", share: 0.75 })
})

const speech = (n: number, text: string): RosterRow => ({ speech: { run_id: run, agent_id: "w" + n, text } })
const waits = (n: number, state: string, reason = ""): RosterRow => ({ worker_state: { run_id: run, agent_id: "w" + n, state, reason } })
const step = (n: number, done: number, label: string): RosterRow => ({ milestone: { run_id: run, agent_id: "w" + n, done, total: 4, label } })

test("Only whoever is at work counts as working, not who waits, asks or cannot be reached", async () => {
  const { agents, live, rows, say, frame, connect } = await setup(), works = () => agents.running.get().flatMap(({ key, works: at }) => (at ? [key] : [])).toSorted().join(" ")
  const sent = { state: "open", passed: 0, total: 1, criteria: [], returns: [{ agent: "w5", failed: [] }], changes: [] }
  live(task(1), agent(1), task(2), agent(2), task(3), agent(3), task(4, { state: "queued", claimed_by: null }), task(5, { rubric: sent }), agent(5), task(6, { state: "failed", finished_ms: 9 }), agent(6))
  // Work that was sent back is work, and so is a start.
  expect(works()).toBe("t1 t2 t3 t5")
  rows(event("w1", "agent_start"), event("w2", "agent_start"), waits(1, "waiting", "Task 3"))
  say(mail(20, "w2", "w3", "question", "Which port?"))
  frame()
  expect([works(), agents.running.get().map(({ state }) => state)]).toEqual(["t3 t5", ["failed", "working", "working", "working", "returned", "queued"]])
  rows(waits(1, "working"))
  say(mail(21, "w3", "w2", "answer", "8080", { re: 20 }))
  frame()
  expect(works()).toBe("t1 t2 t3 t5")
  connect("disconnected")
  frame()
  expect(works()).toBe("")
})

test("How long an agent has been at the same step counts from what said so, and nobody makes that up", async () => {
  const { agents, live, rows, frame, member, pass, ui } = await setup(), ago = (minutes: number) => ({ ts_ms: Date.now() - minutes * 60_000 })
  const at = (n: number) => { const { since } = member("t" + n); return since === undefined ? "unknown" : lasting(agents.time.get() - since) }
  // Before the window looked, the first one began, and then reported a step, which comes without its time.
  live(task(1), agent(1), event("w1", "agent_start", ago(9)), step(1, 1, "Read the code"), task(2), agent(2), event("w2", "agent_start", ago(65)))
  expect([at(1), at(2)]).toEqual(["unknown", "1h 5m"])
  rows(step(1, 2, "Run the tests"))
  frame()
  pass(59_000)
  expect(at(1)).toBe("")
  pass(1000)
  expect([at(1), at(2)]).toEqual(["1m", "1h 6m"])
  // The same again is nothing new, and more of the same step is.
  rows(step(1, 2, "Run the tests"))
  frame()
  expect(at(1)).toBe("1m")
  rows(step(1, 3, "Run the tests"))
  frame()
  expect(at(1)).toBe("")
  // A window in the background draws nothing, but the time goes on.
  ui.hidden = true
  agents.setShown()
  rows(step(1, 3, "Fix the tests"))
  const seen = agents.time.get()
  pass(180_000)
  expect(agents.time.get()).toBe(seen)
  ui.hidden = false
  agents.setShown()
  frame()
  expect([member("t1").now, at(1)]).toEqual(["Fix the tests", "3m"])
  // Nobody works, so there is nothing to count.
  rows(waits(1, "waiting"), waits(2, "waiting"))
  frame()
  const rested = agents.time.get()
  pass(60_000)
  expect([at(1), at(2), agents.time.get()]).toEqual(["unknown", "unknown", rested])
})

test("A quick series of texts can be read: each one stays for a second, and then the newest one comes", async () => {
  const { live, rows, frame, member, due, pass } = await setup(), says = (...list: RosterRow[]) => { rows(...list); frame(); return member("t1").now }
  live(task(1), agent(1), event("w1", "agent_start"), task(2), agent(2), event("w2", "agent_start"))
  expect([says(speech(1, "Read a.ts")), says(speech(1, "Read b.ts")), says(speech(1, "Read c.ts"))]).toEqual(["Read a.ts", "Read a.ts", "Read a.ts"])
  pass(999)
  expect(member("t1").now).toBe("Read a.ts")
  pass(1)
  expect(member("t1").now).toBe("Read c.ts")
  // Its sign shows at once that it waits, and so does the text.
  expect(says(waits(1, "waiting", "Task 2"))).toBe("Waiting on Task 2")
  expect(says(waits(1, "working"), speech(1, "Read d.ts"))).toBe("Read d.ts")
  // That one has a second of its own again.
  pass(999)
  expect(says(speech(1, "Read e.ts"))).toBe("Read d.ts")
  pass(1)
  expect(member("t1").now).toBe("Read e.ts")
  // However many texts wait, there is one timer for them beside the clock, and each one comes in its own time.
  const both = () => ["t1", "t2"].map((key) => member(key).now)
  pass(300)
  says(speech(2, "Build a"))
  says(speech(1, "Read f.ts"), speech(2, "Build b"))
  expect([both(), due.size]).toEqual([["Read e.ts", "Build a"], 2])
  pass(700)
  expect(both()).toEqual(["Read f.ts", "Build a"])
  pass(300)
  expect([both(), due.size]).toEqual([["Read f.ts", "Build b"], 1])
})

test("A line that goes away closes where it was, but not without motion or with nobody looking", async () => {
  const { agents, live, rows, frame, pass, ui } = await setup(), left = () => agents.leaving.get().map(({ key, above }) => [key, above])
  live(...[1, 2, 3, 4].flatMap((n) => [task(n), agent(n)]))
  expect(left()).toEqual([])
  // It has no line of its own while it waits for its check.
  const hand = (n: number) => { rows(task(n, { state: "done", finished_ms: 9, rubric: { state: "open", passed: 0, total: 1, criteria: [], returns: [], changes: [] } })); frame() }
  hand(2)
  expect(left()).toEqual([["t2", 2]])
  pass(239)
  expect(left()).toEqual([["t2", 2]])
  pass(1)
  expect(left()).toEqual([])
  ui.calm = true
  hand(1)
  expect(left()).toEqual([])
  ui.calm = false
  ui.hidden = true
  hand(3)
  ui.hidden = false
  frame()
  expect(left()).toEqual([])
})

const turn = (from: number, until: number | null, more: Partial<Turn> = {}): Turn => ({ own: false, from, until, ending: until === null ? "" : "e" + until, ...more })
const accepted = (graded_ms: number, state = "accepted") => ({ state, passed: 1, total: 1, criteria: [], returns: [], changes: [], graded_ms })
const log = (agents: Agents) => [...agents.settled.get()].map(([ending, members]) => ending + ": " + members.map(({ key, state }) => key + " " + state).join(", "))

test("Whoever is done leaves once the chat says so, also while others work, and comes back with new work", async () => {
  const { agents, live, rows, keys, frame } = await setup()
  live(task(1, { created_ms: 100 }), agent(1), task(2, { created_ms: 110 }), agent(2))
  agents.setTurns([turn(50, 120)], true)
  rows(task(1, { created_ms: 100, state: "done", finished_ms: 200 }))
  frame()
  expect([keys(), log(agents), agents.announcement.get()]).toEqual([["t2", "t1"], [], "Task 1: Finished"])
  agents.setTurns([turn(50, 120), turn(210, null)], true)
  expect(keys()).toEqual(["t2", "t1"])
  agents.setTurns([turn(50, 120), turn(210, 220)], true)
  expect([keys(), log(agents)]).toEqual([["t2"], ["e220: t1 finished"]])
  // That reply was no end of the work.
  expect([...agents.took.get()]).toEqual([])
  rows(task(1, { created_ms: 100 }))
  frame()
  expect([keys(), log(agents)]).toEqual([["t1", "t2"], []])
  rows(task(1, { created_ms: 100, state: "done", finished_ms: 300 }), task(2, { created_ms: 110, state: "cancelled", finished_ms: 305 }))
  frame()
  // Nobody is at work any more, so the panel is gone before the chat says so.
  expect(keys()).toEqual([])
  agents.setTurns([turn(50, 120), turn(210, 220), turn(310, 330)], true)
  expect([log(agents), [...agents.took.get()]]).toEqual([["e330: t1 finished, t2 stopped"], [["e330", 280]]])
})

test("A result is logged once, below the turn that accepted it, live and after a reload", async () => {
  const { agents, live, rows, keys, member, frame } = await setup(), result = { created_ms: 100, finished_ms: 150, state: "done" }
  live(task(1, { created_ms: 100 }), agent(1), task(2, { created_ms: 100 }), agent(2))
  rows(task(1, { ...result, rubric: accepted(0, "open") }))
  agents.setTurns([turn(50, 160)], true)
  frame()
  expect([member("t1").state, keys(), log(agents), agents.announcement.get()]).toEqual(["reported", ["t2", "t1"], [], "Task 1: To check"])
  const turns = [turn(50, 160), turn(170, 190), turn(200, 220)], graded = task(1, { ...result, rubric: accepted(180) })
  rows(graded)
  frame()
  agents.setTurns(turns, true)
  expect([keys(), log(agents)]).toEqual([["t2"], ["e190: t1 finished"]])
  const again = await setup()
  again.agents.setTurns(turns, true)
  again.live(graded, agent(1), task(2, { created_ms: 100 }), agent(2))
  expect([again.keys(), log(again.agents)]).toEqual([["t2"], ["e190: t1 finished"]])
  // Its turn is not on screen yet, so it does not stand below another one.
  again.agents.setTurns(turns.slice(2), false)
  expect([again.keys(), log(again.agents)]).toEqual([["t2"], []])
})

test("A failure stays first until the user has a reply, or until whoever queued it is done", async () => {
  const failed = (n: number, more = {}) => task(n, { created_ms: 100, finished_ms: 200, state: "failed", ...more }), child = { created_by: "w1", parent_task_id: "t1" }
  const { agents, live, rows, keys, frame } = await setup(), begun = turn(50, 120, { own: true })
  live(task(1, { created_ms: 100 }), agent(1), failed(2), agent(2), failed(3, child), agent(3, { parent_id: "w1" }))
  agents.setTurns([begun, turn(210, 220)], true)
  expect([keys(), log(agents)]).toEqual([["t2", "t3", "t1"], []])
  // The user has written, and there is no reply yet.
  agents.setTurns([begun, turn(210, 220), turn(230, null, { own: true })], true)
  expect(keys()).toEqual(["t2", "t3", "t1"])
  agents.setTurns([begun, turn(210, 220), turn(230, 240, { own: true })], true)
  expect([keys(), log(agents)]).toEqual([["t1"], ["e240: t3 failed, t2 failed"]])
  // It runs again, and fails again.
  rows(task(2, { created_ms: 100 }), failed(3, { ...child, finished_ms: 250 }))
  frame()
  expect([keys(), log(agents)]).toEqual([["t3", "t1", "t2"], []])
  rows(task(1, { created_ms: 100, finished_ms: 260, state: "done", rubric: accepted(0, "open") }))
  frame()
  expect([keys(), log(agents)]).toEqual([["t2", "t1"], []])
  agents.setTurns([begun, turn(210, 220), turn(230, 240, { own: true }), turn(265, 270)], true)
  expect([keys(), log(agents)]).toEqual([["t2", "t1"], ["e270: t3 failed"]])
  rows(task(2, { created_ms: 100, finished_ms: 280, state: "cancelled" }))
  frame()
  expect(keys()).toEqual(["t1"])
})

test("An agent of which only the end is known is nowhere, and one cut off ends with its worker", async () => {
  const { agents, live, rows, keys, frame } = await setup(), end = (id: string, seq: number, ts_ms: number) => event(id, "agent_end", { ok: true, seq, ts_ms })
  live(task(1, { created_ms: 100 }), agent(1), event("w1", "agent_start", { seq: 1, ts_ms: 100 }))
  agents.setTurns([turn(50, 120)], true)
  rows(end("a1", 2, 110), { agent: { run_id: run, agent_id: "a2", parent_id: "w1", model: "claude-haiku-5-5" } }, end("a2", 3, 115))
  rows({ agent: { run_id: run, agent_id: "a3", parent_id: "w1", title: "Helper" } }, event("a3", "agent_start", { seq: 4, ts_ms: 118 }))
  frame()
  expect([keys(), log(agents), agents.announcement.get(), Object.keys(agents.names.get())]).toEqual([["t1", "a3"], [], "Helper: Working", ["lead", "w1", "a3"]])
  rows(end("w1", 5, 150), task(1, { created_ms: 100, finished_ms: 150, state: "done" }))
  agents.setTurns([turn(50, 120), turn(155, 160)], true)
  frame()
  expect([keys(), log(agents)]).toEqual([[], ["e160: t1 finished, a3 stopped"]])
})

test("The most urgent one stands first, and only another state moves anybody", async () => {
  const { live, rows, keys, frame, say, member } = await setup(), sent = { state: "open", passed: 0, total: 1, criteria: [], returns: [{ agent: "w4", failed: [] }], changes: [] }
  live(task(1, { state: "queued", claimed_by: null }), task(2), agent(2), task(3), agent(3), task(4), agent(4), task(5), agent(5), task(6, { state: "failed", finished_ms: 9 }), agent(6))
  expect(keys()).toEqual(["t6", "t2", "t3", "t4", "t5", "t1"])
  rows(task(4, { rubric: sent }), { speech: { run_id: run, agent_id: "w5", text: "Reading" } })
  frame()
  expect([keys(), member("t4").state]).toEqual([["t6", "t2", "t3", "t4", "t5", "t1"], "returned"])
  say(mail(20, "w5", "lead", "question", "Which port?", { referred: true }))
  frame()
  expect(keys()).toEqual(["t5", "t6", "t2", "t3", "t4", "t1"])
})

test("Below an agent that has left, its agents stand below the nearest one that is there, and so do its messages", async () => {
  const { agents, live, rows, member, say, frame } = await setup(), below = (n: number, more = {}) => task(n, { created_ms: 100, created_by: "w" + (n - 1), parent_task_id: "t" + (n - 1), ...more })
  const paths = () => agents.flights.get().flatMap(({ route }) => route?.paths.map(({ keys }) => keys.join(" ")) ?? ["nowhere"])
  live(task(1, { created_ms: 100 }), agent(1), below(2), agent(2), below(3), agent(3), task(4, { created_ms: 100 }), agent(4))
  say(mail(3, "w2", "w4", "note", "Hello"))
  frame()
  expect([member("t3").parent, paths()]).toEqual(["t2", ["t2 t1 lead t4"]])
  rows(below(2, { state: "done", finished_ms: 200 }))
  frame()
  agents.setTurns([turn(210, 220)], true)
  expect([member("t3").parent, paths()]).toEqual(["t1", ["t1 lead t4"]])
  // The line of the checks belongs to the Orchestrator.
  rows(task(1, { created_ms: 100, state: "done", finished_ms: 230, rubric: accepted(0, "open") }))
  frame()
  expect([member("t3").parent, member("t1").parent, paths()]).toEqual(["lead", "lead", ["lead t4"]])
})

test.each([["Working"], ["working…"], ["In progress"], ["Waiting on 2 child tasks"]])("An activity that says nothing is not printed: %s", async (text) => {
  const { live, member } = await setup(), waits = text.startsWith("Waiting")
  live(task(1), agent(1), event("w1", "agent_start"), waits ? { worker_state: { run_id: run, agent_id: "w1", state: "waiting", reason: text } } : { speech: { run_id: run, agent_id: "w1", text } })
  expect(member("t1")).toMatchObject({ state: "working", now: "" })
})

test("What was finished before the window looked is no news", async () => {
  const { agents, live, rows, frame, ui, connect } = await setup()
  live(task(1, { state: "done" }), agent(1), task(2), agent(2))
  expect(agents.announcement.get()).toBe("")
  // The window was in the background meanwhile.
  ui.hidden = true
  rows(task(2, { state: "done" }))
  ui.hidden = false
  frame()
  expect(agents.announcement.get()).toBe("")
  // The daemon restarts, and what happened until then arrives as history.
  connect("connecting")
  rows(task(3), agent(3), task(3, { state: "failed" }))
  expect(ui.reconnected).toBe(0)
  connect("live")
  frame()
  expect([ui.reconnected, agents.announcement.get()]).toEqual([1, ""])
})

test("Messages travel between agents only while someone can see them", async () => {
  const { agents, live, say, frame, pass, ui } = await setup()
  live(task(1), agent(1), task(2), agent(2))
  say(mail(3, "w1", "w2", "note", "Hello"))
  frame()
  expect(agents.flights.get()).toHaveLength(1)
  pass(5000)
  expect(agents.flights.get()).toHaveLength(0)
  ui.hidden = true
  say(mail(4, "w1", "w2", "note", "Hidden"))
  ui.hidden = false
  frame()
  say(mail(5, "w1", "w2", "note", "Old"), true)
  frame()
  expect(agents.flights.get()).toHaveLength(0)
  expect(agents.letters("w2").map(({ from, text }) => from + ": " + text)).toEqual(["Task 1: Old", "Task 1: Hidden", "Task 1: Hello"])
})

test("An answer quotes the question, and a faster answer says so", async () => {
  const { agents, questions, live, say, frame, notes, ui, member } = await setup(), state = questions.state.get
  live(task(1), agent(1), task(2), agent(2))
  say(mail(5, "w1", "lead", "question", "Which port?\nOr none?", { referred: true }))
  frame()
  expect([member("t1").state, agents.announcement.get()]).toEqual(["asks", "Task 1 asks: Which port?\nOr none?"])
  // The next message answers it right away.
  expect(state().context).toMatchObject({ row: { id: "w1", title: "Task 1" }, question: { seq: 5 } })
  questions.clear()
  expect(questions.quote("8080")).toBeNull()
  questions.reply()
  const answer = questions.quote("8080")!
  expect(answer.text).toBe("> Coder w1 asks (#5)\n> Which port?\n> Or none?\n\n8080")
  answer.accept()
  answer.settle("sent")
  expect(state().context).toBeNull()
  say(mail(6, "lead", "w1", "answer", "8080", { re: 5, rejected: ["w1"] }))
  expect(notes).toEqual([])
  say(mail(7, "lead", "w1", "answer", "8080", { re: 5 }))
  frame()
  expect([notes, state().open]).toEqual([["Orchestrator relayed your answer to w1"], null])
  // A question that comes while the user writes something else waits. Then somebody answers while the user still writes.
  ui.writing = true
  say(mail(8, "w2", "lead", "question", "Which name?", { referred: true }))
  frame()
  expect(state()).toMatchObject({ open: { question: { seq: 8 } }, context: null })
  questions.reply()
  say(mail(9, "w1", "w2", "answer", "Any", { re: 8 }))
  expect(state().context!.late).toBe("w1 answered first")
  questions.quote("Heldout")!.accept()
  expect(notes).toHaveLength(1)
})

test("A file goes on with whether it is news, and only for this run", async () => {
  const { live, rows, files } = await setup(), file = (path: string, run_id = run) => ({ file: { path, run_id, agent_id: "w1", seq: 1 } as FileRow })
  rows(file("a"))
  live()
  rows(file("b"), file("c", "r8"))
  expect(files).toEqual([["a", false], ["b", true]])
})

test("A run that cannot be followed says so, unless another one replaced it", async () => {
  const { agents, bridge } = await setup()
  bridge.answers.follow = ({ run }) => (run === "slow" ? new Promise((_, reject) => setTimeout(reject)) : run === "bad" ? Promise.reject("gone") : null)
  const slow = agents.follow("slow")
  await agents.follow("next")
  await slow
  expect(agents.connection.get()).toBe("connecting")
  await agents.follow("bad")
  expect(agents.connection.get()).toBe("disconnected")
})

const criterion = (id: string, more: Partial<Criterion> = {}) => ({ id, area: "tests", pass: id + " passes.", check: "Run it.", result: null, ...more }) as Criterion
const graded = (state: string, criteria: Criterion[], rubric = {}, more: Partial<TaskRow> = {}) =>
  ({ ...task(1).task!, state: "done", attempt: 1, rubric: { state, passed: 0, total: criteria.length, criteria, returns: [], changes: [], ...rubric }, ...more }) as TaskRow
const failed = criterion("C1", { result: "fail" }), confirmed = { ...failed, confirmed: { by: "w2", evidence: "1.3 s" } } as Criterion

test.each<[TaskRow, string, string | undefined, boolean]>([
  [graded("open", [criterion("C1")], {}, { state: "in_progress" }), "Not graded", undefined, false],
  [graded("grading", [criterion("C1")]), "Grading", undefined, true],
  [graded("accepted", [criterion("C1", { result: "pass" })]), "Accepted", "pass", true],
  [graded("accepted", [failed]), "Accepted", "recheck", true],
  [graded("grading", [failed]), "Unconfirmed fail", "attention", true],
  [graded("grading", [criterion("C1", { result: "unknown" })]), "Unknown", "attention", true],
  [graded("open", [criterion("C1", { result: "pass", stale: true })]), "Outdated", "attention", true],
  [graded("failed", [confirmed]), "Not accepted", "fail", true],
  [graded("failed", [confirmed], {}, { reason: "Not accepted, attempts used up" }), "Limit reached", "fail", true],
  [graded("open", [confirmed], { returns: [{ agent: "w1", failed: [] }] }, { state: "in_progress" }), "Returned", "return", true],
])("The daemon's grade gets its words: %#", (row, label, tone, showScore) =>
  expect(grade(row, 3)).toMatchObject({ label, showScore, count: "0 of 1", words: "0 of 1 criterion passes", attempt: "Attempt 1 of 3", ...(tone && { tone }) }))

test("Criteria put failures first, and edits show the text before and after", () => {
  expect([failed, confirmed, { ...failed, stale: true }].map((one) => criterionResult(one as Criterion).text)).toEqual(["Unconfirmed fail", "Fail", "Outdated · Fail"])
  const order = new Set<string>(), list = [criterion("A", { result: "pass" }), criterion("B"), { ...confirmed, id: "C" }]
  expect(orderCriteria(list, order).map(({ id }) => id)).toEqual(["C", "B", "A"])
  expect(orderCriteria([criterion("D"), ...list], order).map(({ id }) => id)).toEqual(["C", "B", "A", "D"])
  const basis = (text: string) => ({ kind: "task", text }), old = (pass: string, text: string) => ({ pass, check: "Run it.", basis: basis(text) })
  const { rubric } = graded("open", [criterion("C1", { basis: basis("two") } as never)], { changes: [
    { id: "C1", action: "changed", old: old("First", "one") }, { id: "C1", action: "changed", old: old("Second", "two") }, { id: "P", action: "dropped", old: old("Gone", "x") },
  ] })
  expect(revisions(rubric!).map(({ next, basisChanged }) => [next?.pass, basisChanged])).toEqual([["Second", true], ["C1 passes.", false], [undefined, true]])
})
