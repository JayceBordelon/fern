import { expect, test } from "vitest"
import type { Item, Row } from "../src/bridge/data"
import { Conversation, Message, Plan, ToolGroup, type Entry } from "../src/state/conversation"
import { handClock } from "./clock"

const instant = { now: () => 0, requestFrame: () => 0, cancelFrame: () => {}, reducedMotion: () => true }
const turn = (id = "t", more = {}): Row => ({ type: "turn", id, from: "user", text: "test", images: 0, model: "gpt-6.3-astra", effort: "high", ...more })
const tool = (id: string, status?: string, more: Partial<Item> = {}): Row => ({ type: "item", item: { id, role: "activity", text: "Bash", status, ...more } })
const say = (id: string, text: string): Row => ({ type: "delta", id, text })
const done = (status: "completed" | "failed" | "interrupted" = "completed", ms = 1000): Row => ({ type: "done", status, ms })

function setup(rows: Row[] = [turn()]) {
  const { timers, pass } = handClock(), conversation = new Conversation({ clock: instant, timers })
  conversation.setPhase("turn", { driver: "Claude Code" })
  for (const row of rows) conversation.draw(row)
  const status = () => conversation.status.get(), live = () => conversation.live.get()
  const groups = () => live().filter((entry) => entry instanceof ToolGroup)
  const calls = () => groups().flatMap((group) => group.state.get().calls).map((call) => call.state.get())
  return { conversation, pass, status, live, groups, calls, draw: (row: Row) => conversation.draw(row) }
}
const texts = (entries: readonly Entry[]) => entries.flatMap((entry) => (entry instanceof Message ? entry.state.get().shown : []))

test("The label names the phase, survives tools and a decision, and the plan closes when it is done", () => {
  const { conversation, status, calls, draw, live } = setup()
  draw({ type: "progress", phase: "thinking" })
  draw(tool("1", "inProgress"))
  draw(tool("2", "inProgress", { text: "Read" }))
  expect(status().label).toBe("Running command +1…")
  conversation.setPhase("turn", { waiting: true })
  expect(status().label).toBe("Waiting for your answer…")
  expect(calls()[0]!.result).toBe("Awaiting decision…")
  conversation.setPhase("turn")
  draw(tool("1", "completed"))
  expect(status().label).toBe("Reading file…")
  draw(tool("2", "completed"))
  expect(status().label).toBe("Thinking…")
  draw({ type: "progress", phase: "planning" })
  draw(say("x", "Here"))
  expect((live().at(-1) as Message).label).toBe("Astra 6.3")
  expect(status().label).toBe("Planning…")
  draw({ type: "plan", steps: [{ step: "Test", status: "inProgress" }] })
  expect(status().metrics).toBe("0/1 steps")
  draw({ type: "usage", input: 11, output: 0 })
  draw(done())
  expect(live().at(-1)).toMatchObject({ type: "ending", usage: "↑ 11  ↓ 0", copy: "Here" })
  const plan = live().find((entry) => entry instanceof Plan)!
  // It stays open because it is not finished, and its step no longer runs.
  expect(plan.state.get()).toMatchObject({ open: true, steps: [{ status: "pending" }] })
  expect(conversation.live.get().filter((entry) => entry instanceof ToolGroup).map((group) => group.state.get().open)).toEqual([false])
})

test("Compaction is named before and during a turn, and Stop waits for it", () => {
  const { conversation, status, draw } = setup([])
  expect(status().label).toBe("Working…")
  draw({ type: "progress", phase: "compacting" })
  expect(status()).toMatchObject({ label: "Compacting context…", metrics: "This can take a minute or two." })
  conversation.setPhase("stop")
  expect(status()).toMatchObject({ label: "Stopping…", metrics: "", canStop: false })
  conversation.setPhase("stop", { later: true })
  expect(status()).toMatchObject({ label: "Stopping once the context is compacted…", canStop: true })
  expect(status().metrics).toMatch(/Stop again to interrupt now/)
  conversation.setPhase("")
  conversation.setPhase("turn")
  expect(status().label).toBe("Working…")
})

test("A retry says why before and during a turn, and the reason leaves with it", () => {
  const { status, draw } = setup([])
  for (const start of [null, turn()]) {
    if (start) draw(start)
    for (const n of [1, 2]) {
      draw({ type: "progress", phase: "retrying", detail: "Claude is overloaded. Attempt " + n + " of 10." })
      expect(status()).toMatchObject({ label: "Retrying…", metrics: "Claude is overloaded. Attempt " + n + " of 10." })
    }
    draw({ type: "progress", phase: "thinking" })
    expect(status().metrics).toBe("")
  }
})

test("Silence is named, except while a tool runs or the person decides", () => {
  const { conversation, status, draw, pass } = setup()
  draw({ type: "quiet", seconds: 60 })
  expect(status()).toMatchObject({ metrics: "No update from Claude Code for 1m 0s", silent: true })
  pass(5000)
  expect(status()).toMatchObject({ metrics: "No update from Claude Code for 1m 5s", elapsed: "5s" })
  conversation.setPhase("turn", { waiting: true })
  expect(status().silent).toBe(false)
  conversation.setPhase("turn")
  draw(tool("a", "inProgress"))
  expect(status().silent).toBe(false)
  draw(tool("a", "completed"))
  expect(status().silent).toBe(true)
  draw({ type: "quiet", seconds: null })
  expect(status().metrics).toBe("")
})

test("A thousand calls stay one group, and a failure keeps it open", () => {
  const { groups, draw } = setup()
  for (let i = 0; i < 1000; i++) {
    draw(tool("" + i, "inProgress"))
    draw(tool("" + i, i === 999 ? "failed" : "completed"))
  }
  draw(done())
  expect(groups()).toHaveLength(1)
  const { calls, bad, open } = groups()[0]!.state.get()
  expect([calls.length, groups()[0]!.done, bad, open]).toEqual([1000, 999, 1, true])
})

test("Parallel, repeated and late reports settle each call once, and stopping keeps its details", () => {
  const { calls, groups, status, draw } = setup()
  const call = (id: string, status: string, target: string) => draw(tool(id, status, { text: "Read", target, args: [["File path", target]] }))
  for (const [id, name] of [["1", "a.rs"], ["2", "b.rs"], ["3", "c.rs"]] as const) call(id, "inProgress", name)
  call("2", "failed", "b.rs")
  call("1", "completed", "a.rs")
  for (let i = 0; i < 2; i++) {
    call("1", "inProgress", "a.rs")
    call("2", "inProgress", "b.rs")
  }
  expect(calls().map((call) => call.status)).toEqual(["completed", "failed", "inProgress"])
  expect([groups()[0]!.done, groups()[0]!.state.get().bad, status().label]).toEqual([1, 1, "Reading file…"])
  // A retry gives an abandoned call its row back.
  call("3", "unknown", "c.rs")
  call("3", "inProgress", "c.rs")
  draw(done("interrupted"))
  expect(calls().map((call) => call.result)).toEqual(["Succeeded", "Failed", "Interrupted"])
  expect(calls()[2]!.details[0]).toMatchObject({ label: "File path", value: "c.rs" })
})

test("Progress belongs to its running call", () => {
  const { conversation, calls, draw } = setup([turn(), tool("read", "inProgress"), tool("test", "inProgress")])
  const progress: Row = { type: "progress", id: "read", detail: "Reading src/slug.py" }
  draw(progress)
  draw({ type: "progress", id: "test", detail: "3s" })
  expect(calls().map(({ result }) => result)).toEqual(["Reading src/slug.py", "3s"])
  conversation.setPhase("turn", { waiting: true })
  expect(calls()[0]!.result).toBe("Awaiting decision…")
  conversation.setPhase("turn")
  draw(tool("read", "completed"))
  draw(progress)
  expect(calls().map(({ result }) => result)).toEqual(["Succeeded", "3s"])
})

test("What the reader opened stays open, and one key opens or closes everything", () => {
  const { conversation, live, groups, draw } = setup([turn(), tool("1", "completed")])
  const [group] = groups()
  conversation.toggle(group!, false)
  conversation.toggle(group!, true)
  expect(group!.state.get().calls[0]!.state.get().open).toBe(true)
  draw(done())
  expect(group!.state.get().open).toBe(true)
  draw(turn("u"))
  draw({ type: "plan", steps: [{ step: "Check", status: "completed" }] })
  const states = () => live().flatMap((entry) => {
    if (entry instanceof ToolGroup) return [entry.state.get().open, ...entry.state.get().calls.map(({ state }) => state.get().open)]
    return entry instanceof Plan ? [entry.state.get().open] : []
  })
  conversation.expand()
  expect(states()).toEqual([true, true, true])
  conversation.expand()
  expect(states()).toEqual([false, false, false])
})

test("A partial reply survives a failure, and the same id on the next turn is another message", () => {
  const { live, draw } = setup()
  draw(say("1", "🧭"))
  draw(done("failed"))
  expect(live().at(-1)).toMatchObject({ text: "Failed after 1s", prompt: "test" })
  draw(turn("again", { model: "claude-opus-5-6" }))
  draw(say("1", "next"))
  draw(done("interrupted"))
  expect(texts(live())).toEqual(["test", "🧭", "test", "next"])
})

test("A turn belongs to the user if they started it or wrote in it", () => {
  const { conversation, draw } = setup([turn("a", { from: "agents", at_ms: 10 }), done(), turn("b", { from: "agents", at_ms: 2000 })])
  expect(conversation.turns.map(({ own, from, until }) => [own, from, until])).toEqual([[false, 10, 1010], [false, 2000, null]])
  draw({ type: "said", id: "s", from: "user", text: "Go on", images: 0 })
  expect(conversation.turns.map(({ own }) => own)).toEqual([false, true])
})

test("Stored turns arrive newest first and whole, and a late output finds a command that is not on screen yet", () => {
  const { conversation } = setup([])
  const rows: Row[] = ["a", "b", "c"].flatMap((id): Row[] => [turn(id, { text: id }), { type: "item", item: { id, role: "assistant", text: "re " + id } }, done()])
  rows.splice(3, 0, { type: "command", id: "k", command: "ls", status: "running", output: "" })
  conversation.open([...rows, turn("d", { text: "d" })], true)
  expect(conversation.running).toBe(true)
  expect(texts(conversation.live.get())).toEqual(["d"])
  let budget = 2
  conversation.reveal(() => budget-- > 0)
  expect(conversation.past.get()).toEqual([])
  budget = 2
  conversation.reveal(() => budget-- > 0)
  expect(texts(conversation.past.get())).toEqual(["c", "re c"])
  conversation.draw({ type: "output", id: "k", text: "a.rs\n" })
  conversation.reveal()
  expect(texts(conversation.past.get())).toEqual(["a", "re a", "b", "re b", "c", "re c"])
  expect(conversation.past.get().find(({ type }) => type === "command")).toMatchObject({ state: { value: { row: { output: "a.rs\n" } } } })
})

test("Older rows are asked for once, again after a failure, and never land in another conversation", async () => {
  const answers: { resolve: (page: { rows: Row[]; more: boolean }) => void; reject: () => void }[] = []
  const conversation = new Conversation({ clock: instant, older: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) })
  conversation.open([], true)
  const first = conversation.askOlder()
  void conversation.askOlder()
  expect(answers).toHaveLength(1)
  answers[0]!.reject()
  await first
  const second = conversation.askOlder()
  conversation.open([], true)
  answers[1]!.resolve({ rows: [turn("old"), done()], more: false })
  await second
  expect(conversation.older.get()).toEqual({ waiting: 0, more: true, asked: false })
})

test("Only the store of the message changes while its text streams", () => {
  const { conversation, live, draw } = setup([turn(), say("a", "One")])
  let changes = 0
  for (const store of [conversation.live, conversation.past, conversation.older]) store.subscribe(() => changes++)
  const message = live().at(-1) as Message
  let drawn = 0
  message.state.subscribe(() => drawn++)
  for (let i = 0; i < 50; i++) draw(say("a", " more"))
  expect([changes, drawn]).toEqual([0, 50])
})
