// @vitest-environment happy-dom
// The agents beside the chat, and the one line for them in a narrow window.
import { expect, test } from "vitest"
import type { AgentState } from "../src/lib/words"
import { show } from "./show"

interface More {
  parent?: string
  after?: string[]
  now?: string
  model?: string
}

const states: Partial<Record<AgentState, string>> = { queued: "queued", failed: "failed", reported: "done", finished: "done" }

// A chat in which the test says what each agent does.
async function open() {
  const page = await show("first"), { daemon, bridge, wait } = page, made: string[] = []
  daemon.begin({ id: "t", text: "Do it" })
  const change = (title: string, state: AgentState, { parent, after = [], now, model }: More = {}) => {
    const key = title.toLowerCase(), known = made.includes(key), by = parent ? "w" + (made.indexOf(parent.toLowerCase()) + 1) : "lead"
    if (!known) made.push(key)
    const id = state === "queued" ? null : "w" + (made.indexOf(key) + 1)
    daemon.row("task", {
      task_id: key, title, state: states[state] ?? "in_progress", position: made.indexOf(key), claimed_by: id, after, created_by: by, parent_task_id: parent?.toLowerCase() ?? null, model,
      ...state === "returned" && { rubric: { state: "open", passed: 0, total: 1, criteria: [{ id: "c1", text: "It works", result: "fail" }], returns: [{ agent: id, failed: [{ id: "c1" }] }], changes: [] } },
      ...state === "reported" && { rubric: { state: "open", passed: 0, total: 1, criteria: [], returns: [], changes: [] } },
    })
    if (!id) return
    daemon.row("agent", { agent_id: id, task_id: key, parent_id: by, role: "implementer", title, model })
    daemon.row("event", { agent_id: id, kind: "agent_start", seq: ++daemon.seq, ts_ms: Date.now() })
    if (now) daemon.row("milestone", { agent_id: id, done: 1, total: 4, label: now })
    if (state === "asks") bridge.emit("live-msg", { run: daemon.run, replay: false, msg: { seq: ++daemon.seq, run: daemon.run, from: id, to: "lead", kind: "question", text: "Go on?", re: null, referred: true, ts_ms: Date.now() } })
  }
  await wait(50)
  return { ...page, change, settle: () => wait(1000) }
}

test("Every agent has a row with its state in words, below whoever started it", async () => {
  const { change, settle, texts, all } = await open()
  change("Alpha", "working", { now: "Writing claim.ts" })
  change("Beta", "queued", { after: ["alpha"] })
  change("Helper", "queued", { parent: "Alpha" })
  await settle()
  expect(texts(".agent")).toEqual(["AlphaWriting claim.ts", "Helperqueued", "Betaqueued"])
  // A screen reader hears all changes of a moment in one sentence each.
  expect(texts("main > [role=status]")).toEqual(["Alpha: Working. Helper, Beta: Queued"])
  expect(all(".agents .arrow")).toHaveLength(1)
  change("Alpha", "asks")
  change("Beta", "returned", { now: "Reading what is missing" })
  await settle()
  expect(texts(".agent")).toEqual(["Alphaneeds you", "Helperqueued", "Betasent backReading what is missing"])
  // It gets a sentence for each row too, and none of the drawing.
  expect(texts(".agents li > .unseen")).toEqual(["Alpha: Needs you", "Helper: Queued", "Beta: Sent back, Reading what is missing"])
  expect(all(".agent, .agents svg, .letters").filter((node) => node.getAttribute("aria-hidden") !== "true")).toEqual([])
  expect(all(".agents ul").map((list) => ["role", "aria-label"].map((name) => list.getAttribute(name)))).toEqual([["list", "Agents"], ["list", "Agents of Alpha"]])
})

test("The title and the word have the first line, the model begins the second one, and a screen reader hears all of it", async () => {
  const { change, settle, texts, daemon } = await open()
  change("Alpha", "working", { now: "Writing claim.ts", model: "gpt-6.3-astra" })
  change("Beta", "queued", { model: "agy:claude-opus-5-5", after: ["alpha"] })
  // A subagent of Claude Code has no task. One says which model it runs on, and the other does not.
  for (const [id, model] of [["a1", "claude-haiku-5-5"], ["a2", undefined]]) {
    daemon.row("agent", { agent_id: id, parent_id: "w1", title: "Helper " + id, model })
    daemon.row("event", { agent_id: id, kind: "agent_start", seq: ++daemon.seq, ts_ms: Date.now() })
  }
  await settle()
  expect(texts(".agents-lead")).toEqual(["Orchestrator, Opus 5.6"])
  expect(texts(".agent")).toEqual(["AlphaAstra 6.3 · Writing claim.ts", "Helper a1Haiku 5.5", "Helper a2", "BetaqueuedOpus 5.5"])
  expect(texts(".agents li > .unseen")).toEqual([
    "Alpha, Astra 6.3: Working, Writing claim.ts", "Helper a1, Haiku 5.5: Working", "Helper a2: Working", "Beta, Opus 5.5: Queued, waits for Alpha",
  ])
  // In a narrow panel only the title and what an agent does give way.
  expect(texts(".agent .cut")).toEqual(["Alpha", "Writing claim.ts", "Helper a1", "Helper a2", "Beta"])
  daemon.emit("session-event", { type: "route", model: "gpt-6-luna", effort: "high", driver: "codex", workspace: daemon.workspace })
  await settle()
  expect(texts(".agents-lead")).toEqual(["Orchestrator, Luna 6"])
})

test("All who wait for their check are one quiet line, which stays with the Orchestrator until nothing is left", async () => {
  const { change, settle, texts, all } = await open()
  change("Alpha", "working", { now: "Writing claim.ts" })
  for (const title of ["Beta", "Gamma", "Delta"]) change(title, "reported")
  await settle()
  expect([texts(".agent"), texts(".branches > li:last-child > *")]).toEqual([["AlphaWriting claim.ts"], ["3 to check: Beta, Gamma, Delta", "3 to check"]])
  expect(texts(".tally")).toEqual(["1 agent working, 3 to check"])
  change("Alpha", "finished")
  await settle()
  expect([texts(".agents-lead").length, all(".agent, .agents .printed, .agents .sign"), texts(".branches > li > .unseen")]).toEqual([1, [], ["3 to check: Beta, Gamma, Delta"]])
  for (const title of ["Beta", "Gamma", "Delta"]) change(title, "finished")
  await settle()
  expect(all(".agents, .tally")).toEqual([])
})

test("Agents are there to be watched: nothing in the panel takes a click or the focus", async () => {
  const { change, settle, all } = await open()
  change("Alpha", "asks")
  change("Beta", "working", { now: "Running 9 tests" })
  await settle()
  expect(all(".agent")).toHaveLength(2)
  expect(all(":is(.agents, .agents *, .tally *):is(a, button, input, select, textarea, summary, [tabindex='0'], [contenteditable], [title], [role=button], [role=link], [aria-expanded], [aria-haspopup])")).toEqual([])
})

test("A panel that is too low for all of them says who is out of sight, and only then the keys reach it", async () => {
  const { change, settle, texts, all, wait } = await open()
  change("First", "asks")
  for (let n = 0; n < 10; n++) change("Agent " + n, "queued", { model: "gpt-6-luna" })
  change("Last", "failed")
  await settle()
  const [panel] = all(".agents"), look = async (lines: number, scrolled = 0) => {
    Object.defineProperty(panel, "clientHeight", { value: lines * 18, configurable: true })
    panel!.scrollTop = scrolled * 18
    panel!.dispatchEvent(new Event("scroll"))
    await wait(50)
  }
  await look(6)
  expect([texts(".more"), panel!.tabIndex]).toEqual([["9 queued"], 0])
  await look(6, 8)
  expect(texts(".more")).toEqual(["Firstneeds youLastfailed3 queued", "5 queued"])
  panel!.focus()
  await look(24)
  expect([texts(".more"), panel!.tabIndex, document.activeElement]).toEqual([[], -1, document.querySelector("textarea")])
})

test("Without room for the panel, one line counts them all and names those who cannot go on alone", async () => {
  const { change, settle, texts } = await open(), line = async (...changes: [string, AgentState][]) => {
    for (const one of changes) change(...one)
    await settle()
    return texts(".tally")
  }
  expect(await line(["Alpha", "working"], ["Beta", "queued"], ["Gamma", "queued"])).toEqual(["1 agent working, 2 queued"])
  expect(await line(["Beta", "asks"])).toEqual(["Betaneeds you1 working, 1 queued"])
  expect(await line(["Alpha", "failed"], ["Gamma", "asks"])).toEqual(["2 agents need youBeta, GammaAlphafailed"])
})
