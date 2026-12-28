// @vitest-environment happy-dom
import { beforeEach, expect, test } from "vitest"
import type { AgentMessage, Criterion, FileRow, RosterRow, TaskRow } from "../src/bridge/data"
import { criterionResult, grade, orderCriteria, revisions } from "../src/lib/rubric"
import { Agents, describeCause, type AgentRow } from "../src/state/agents"
import { Questions } from "../src/state/questions"
import { handClock } from "./clock"
import { FakeBridge } from "./page"
import { agent, event, mail, run, task } from "./roster"

beforeEach(() => localStorage.clear())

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
  const keys = () => agents.rows.get().map(({ key }) => key)
  return {
    agents, questions, notes, files, ui, bridge, pass, frame, connect, rows, keys, frames,
    say: (msg: AgentMessage, replay = false) => bridge.emit("live-msg", { run, replay, msg }),
    row: (key: string) => agents.rows.get().find((row) => row.key === key) as AgentRow,
    live(...list: RosterRow[]) {
      rows(...list)
      connect("live")
      frame()
    },
  }
}

test("An event changes only the rows it touches, once per frame", async () => {
  const { agents, live, rows, row, frame, frames } = await setup()
  live(task(1), agent(1), event("w1", "agent_start"), task(2), agent(2))
  const list = agents.rows.get(), other = row("t2"), totals = agents.totals.get()
  let draws = 0
  agents.rows.subscribe(() => draws++)
  rows({ speech: { run_id: run, agent_id: "w1", text: "Reading" } }, { speech: { run_id: run, agent_id: "w1", text: "Testing" } })
  expect(frames).toHaveLength(1)
  frame()
  expect([draws, row("t1").say, row("t2") === other, agents.totals.get() === totals]).toEqual([1, "Testing", true, true])
  const drawn = agents.rows.get()
  // The same row again, and a row of another run.
  rows({ speech: { run_id: run, agent_id: "w1", text: "Testing" } }, task(3, { run_id: "r8" }))
  frame()
  expect([agents.rows.get() === drawn, drawn === list]).toEqual([true, false])
  expect(totals).toMatchObject({ agents: 2, models: [{ model: "Sonnet 5.6", family: "sonnet", count: 2 }] })
})

test("Work that ends keeps its place for a moment, and longer while the reader is there", async () => {
  const { agents, live, rows, keys, frame, pass, row } = await setup()
  live(task(1), agent(1), task(2), agent(2))
  rows(task(1, { state: "done" }))
  frame()
  expect([keys().includes("t1"), row("t1").sign]).toEqual([true, "ok"])
  expect(agents.announcement.get()).toMatch(/^Task 1 · /)
  agents.locked = (key) => key === "t1"
  pass(1200)
  expect(keys()).toContain("t1")
  agents.locked = () => false
  agents.show("w1")
  pass(250)
  expect([keys().includes("t1"), agents.details.get()!.row.title]).toEqual([true, "Task 1"])
  agents.close()
  pass(250)
  // The message with the result still leaves at its side.
  expect(keys()).toContain("t1")
  pass(500)
  expect(keys()).not.toContain("t1")
  agents.toggleHistory()
  expect(keys()).toContain("t1")
})

test("What was finished before the window looked is no news", async () => {
  const { agents, live, rows, keys, frame, ui, connect } = await setup()
  live(task(1, { state: "done" }), agent(1), task(2), agent(2))
  expect([keys().includes("t1"), agents.announcement.get()]).toEqual([false, ""])
  // The window was in the background meanwhile.
  ui.hidden = true
  rows(task(2, { state: "done" }))
  ui.hidden = false
  frame()
  expect([keys().includes("t2"), agents.announcement.get()]).toEqual([false, ""])
  // The daemon restarts, and what happened until then arrives as history.
  connect("connecting")
  rows(task(3), agent(3), task(3, { state: "failed" }))
  expect(ui.reconnected).toBe(0)
  connect("live")
  frame()
  expect([ui.reconnected, agents.announcement.get()]).toEqual([1, ""])
})

test("Branches stay folded over a restart, and a folded one says what it hides", async () => {
  const first = await setup(), family = [task(1), agent(1), task(2, { parent_task_id: "t1", created_by: "w1" }), agent(2)]
  first.live(...family)
  first.agents.toggle(first.row("t1"))
  expect([first.keys().includes("t2"), first.row("t1")]).toEqual([false, expect.objectContaining({ folded: true, rollup: "1 task · 1 working" })])
  const { agents, live, keys, row, say, frame } = await setup()
  live(...family)
  expect(keys()).not.toContain("t2")
  // A question for the user opens the branches above it, once.
  say(mail(5, "w2", "lead", "question", "Which port?", { referred: true }))
  frame()
  expect([row("t2").sign, agents.announcement.get()]).toEqual(["ask", expect.stringMatching(/w2 asks · Which port\?$/)])
  agents.toggle(row("t1"))
  frame()
  expect([keys().includes("t2"), row("t1").sign]).toEqual([false, "ask"])
  agents.toggleAll()
  expect(keys()).toContain("t2")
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
  agents.show("w2")
  expect(agents.details.get()!.messages.map(({ text }) => text)).toEqual(["Old", "Hidden", "Hello"])
})

test("An answer quotes the question, and a faster answer says so", async () => {
  const { questions, live, say, frame, notes, ui } = await setup(), state = questions.state.get
  live(task(1), agent(1), task(2), agent(2))
  say(mail(5, "w1", "lead", "question", "Which port?\nOr none?", { referred: true }))
  frame()
  expect(state().open).toMatchObject({ row: { id: "w1" }, question: { seq: 5 } })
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
  // Somebody answers while the user still writes.
  say(mail(8, "w2", "lead", "question", "Which name?", { referred: true }))
  frame()
  questions.reply()
  ui.writing = true
  say(mail(9, "w1", "w2", "answer", "Any", { re: 8 }))
  expect(state().context!.late).toBe("w1 answered first")
  questions.quote("Fern")!.accept()
  expect(notes).toHaveLength(1)
})

test("A file goes on with whether it is news, and only for this run", async () => {
  const { live, rows, files, agents, bridge } = await setup(), file = (path: string, run_id = run) => ({ file: { path, run_id, agent_id: "w1", seq: 1 } as FileRow })
  rows(file("a"))
  live()
  rows(file("b"), file("c", "r8"))
  expect(files).toEqual([["a", false], ["b", true]])
  bridge.answers.code_files = () => [{ author: "w2", files: {} }, { author: "w1", files: { a: "M" } }]
  expect(await agents.changes("w1")).toMatchObject({ files: { a: "M" } })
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

test.each([
  [[], null], [[{ from: "fern", kind: "note" }], "Fern’s note"], [[{ from: "w1", kind: "question" }], "Coder’s question"],
  [[{ from: "w1", kind: "done", status: "failed" }], "Coder failed"], [[{ from: "w9", kind: "done" }], "w9 finished"],
  [[{ from: "w1", kind: "note" }, { from: "w2", kind: "done" }], "2 agent messages"],
])("A turn says why it started: %o", (cause, text) =>
  expect(describeCause(cause as never, { w1: { name: "Coder", family: "sonnet" } })?.text ?? null).toBe(text))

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
