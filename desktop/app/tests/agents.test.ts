// @vitest-environment happy-dom
import { expect, test } from "vitest"
import type { AgentMessage, Criterion, FileRow, RosterRow, TaskRow } from "../src/bridge/data"
import { criterionResult, grade, orderCriteria, revisions } from "../src/lib/rubric"
import type { Turn } from "../src/lib/work"
import { Agents } from "../src/state/agents"
import { Questions } from "../src/state/questions"
import { handClock } from "./clock"
import { FakeBridge } from "./page"
import { agent, event, mail, run, task } from "./roster"

async function setup() {
  const { timers, pass } = handClock(), bridge = new FakeBridge(), notes: string[] = [], files: [string, boolean][] = []
  const ui = { hidden: false, writing: false, reconnected: 0 }, frames: (() => void)[] = []
  const clock = { requestFrame: (act: () => void) => frames.push(act), cancelFrame: () => {}, reducedMotion: () => false } as never
  const questions = new Questions((text) => notes.push(text), () => ui.writing)
  const agents = new Agents({
    bridge, questions, timers, clock, hidden: () => ui.hidden, reconnected: () => ui.reconnected++,
    file: ({ path }, live) => files.push([path, live]),
  })
  await agents.start()
  await agents.follow(run)
  const frame = () => frames.splice(0).forEach((act) => act())
  const connect = (status: "live" | "connecting") => bridge.emit("live-connection", { run, status })
  const rows = (...list: RosterRow[]) => list.forEach((row) => bridge.emit("live-row", row))
  return {
    agents, questions, notes, files, ui, bridge, pass, frame, connect, rows, frames,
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
  const { agents, live, rows, member, frame, frames } = await setup()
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
  rows({ milestone: { run_id: run, agent_id: "w1", done: 3, total: 4, label: "Run the tests" } })
  frame()
  expect(member("t1")).toMatchObject({ now: "Run the tests", share: 0.75 })
})

test("Agents stay beside the chat until the Orchestrator has taken the last result, and then stand below that reply", async () => {
  const { agents, live, rows, keys, frame } = await setup(), turn = (from: number, until: number | null, ending: string, own = false): Turn => ({ own, from, until, ending })
  live(task(1, { created_ms: 100 }), agent(1), task(2, { created_ms: 110 }), agent(2))
  agents.setTurns([turn(50, 120, "e1", true)], true)
  rows(task(1, { created_ms: 100, state: "done", finished_ms: 200 }))
  frame()
  expect([keys(), agents.announcement.get()]).toEqual([["t1", "t2"], "Task 1: Finished"])
  rows(task(2, { created_ms: 110, state: "done", finished_ms: 300 }))
  frame()
  agents.setTurns([turn(50, 120, "e1", true), turn(210, 220, "e2"), turn(310, null, "")], true)
  expect(keys()).toEqual(["t1", "t2"])
  agents.setTurns([turn(50, 120, "e1", true), turn(210, 220, "e2"), turn(310, 330, "e3")], true)
  expect(keys()).toEqual([])
  expect([...agents.settled.get()].map(([ending, members]) => [ending, members.map(({ key }) => key)])).toEqual([["e3", ["t1", "t2"]]])
  // The replies on the way were no end of the work.
  expect([...agents.took.get()]).toEqual([["e3", 280]])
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
