// @vitest-environment happy-dom
// The agents beside the chat, and the one line for them in a narrow window.
import { renders } from "./renders"
import { readFileSync } from "node:fs"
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
  // In the document the lines are sorted by key, and `--above` says where each one stands. This goes from the top to the bottom.
  const above = (node: HTMLElement) => Number(node.style.getPropertyValue("--above"))
  const lines = (part?: string) => page.all(".agent").toSorted((a, b) => above(a) - above(b)).flatMap((node) => (part ? [...node.querySelectorAll(part)] : [node])).map(({ textContent }) => textContent)
  await wait(50)
  return { ...page, change, lines, settle: () => wait(1000) }
}

test("Every agent has a row with its state in words, below whoever started it", async () => {
  const { change, settle, texts, lines, all } = await open()
  change("Alpha", "working", { now: "Writing claim.ts" })
  change("Beta", "queued", { after: ["alpha"] })
  change("Helper", "queued", { parent: "Alpha" })
  await settle()
  expect(lines()).toEqual(["AlphaWriting claim.ts", "Helperqueued", "Betaqueued"])
  // A screen reader hears all changes of a moment in one sentence each.
  expect(texts("main > [role=status]")).toEqual(["Alpha: Working. Helper, Beta: Queued"])
  expect(all(".agents .arrow")).toHaveLength(1)
  change("Alpha", "asks")
  change("Beta", "returned", { now: "Reading what is missing" })
  await settle()
  expect(lines()).toEqual(["Alphaneeds you", "Helperqueued", "Betasent backReading what is missing"])
  // It gets a sentence for each row too, and none of the drawing.
  expect(texts(".agents li > .unseen")).toEqual(["Alpha: Needs you", "Helper: Queued", "Beta: Sent back, Reading what is missing"])
  expect(all(".agent, .agents-checks, .agents svg, .letters").filter((node) => node.getAttribute("aria-hidden") !== "true")).toEqual([])
  expect(all(".agents ul").map((list) => ["role", "aria-label"].map((name) => list.getAttribute(name)))).toEqual([["list", "Agents"], ["list", "Agents of Alpha"]])
})

test("The title and the word have the first line, the model begins the second one, and a screen reader hears all of it", async () => {
  const { change, settle, texts, lines, daemon } = await open()
  change("Alpha", "working", { now: "Writing claim.ts", model: "gpt-6.3-astra" })
  change("Beta", "queued", { model: "agy:claude-opus-5-5", after: ["alpha"] })
  // A subagent of Claude Code has no task. One says which model it runs on, and the other does not.
  for (const [id, model] of [["a1", "claude-haiku-5-5"], ["a2", undefined]]) {
    daemon.row("agent", { agent_id: id, parent_id: "w1", title: "Helper " + id, model })
    daemon.row("event", { agent_id: id, kind: "agent_start", seq: ++daemon.seq, ts_ms: Date.now() })
  }
  await settle()
  expect(texts(".agents-lead")).toEqual(["Orchestrator, Opus 5.6"])
  expect(lines()).toEqual(["AlphaAstra 6.3 · Writing claim.ts", "Helper a1Haiku 5.5", "Helper a2", "BetaqueuedOpus 5.5"])
  expect(texts(".agents li > .unseen")).toEqual([
    "Alpha, Astra 6.3: Working, Writing claim.ts", "Helper a1, Haiku 5.5: Working", "Helper a2: Working", "Beta, Opus 5.5: Queued, waits for Alpha",
  ])
  // In a narrow panel only the title and what an agent does give way.
  expect(lines(".cut")).toEqual(["Alpha", "Writing claim.ts", "Helper a1", "Helper a2", "Beta"])
  daemon.emit("session-event", { type: "route", model: "gpt-6-luna", effort: "high", driver: "codex", workspace: daemon.workspace })
  await settle()
  expect(texts(".agents-lead")).toEqual(["Orchestrator, Luna 6"])
})

test("A sign moves only while its agent works, and in a narrow window one sign moves for all of them", async () => {
  const { change, settle, texts, all, daemon } = await open(), moves = () => all(".agent[data-works] > .agent-name").map(({ textContent }) => textContent)
  change("Alpha", "working", { now: "Writing claim.ts" })
  change("Beta", "returned", { now: "Reading what is missing" })
  change("Gamma", "working")
  change("Delta", "queued", { after: ["alpha"] })
  change("Eta", "failed")
  await settle()
  expect([moves(), all(".tally > .sign")].map(({ length }) => length)).toEqual([3, 1])
  // The circle fills up with what the agent has said, and is empty where nobody knows it.
  expect(all(".agent[data-works] > .sign").map((sign) => [sign.style.getPropertyValue("--share"), sign.parentElement!.dataset.share])).toEqual([["0.25", undefined], ["0.25", undefined], ["", "unknown"]])
  for (const id of ["w1", "w3"]) daemon.row("worker_state", { agent_id: id, state: "waiting", reason: "Beta" })
  change("Beta", "asks")
  await settle()
  expect([moves(), all(".tally > .sign"), texts(".agent .printed")]).toEqual([[], [], ["Waiting on Beta", "Waiting on Beta"]])
})

test("Whoever changes place keeps its line, so nothing in it starts anew, and a line that goes away closes first", async () => {
  const { change, settle, wait, lines, all, texts } = await open(), leaving = () => all(".agent[data-leaves] > .agent-name").map(({ textContent }) => textContent)
  for (const title of ["Alpha", "Beta", "Gamma"]) change(title, "working", { now: "Writing " + title })
  await settle()
  const before = all(".agent"), moved: Node[] = [], observer = new MutationObserver((records) => moved.push(...records.flatMap(({ addedNodes, removedNodes }) => [...addedNodes, ...removedNodes])))
  observer.observe(document.querySelector(".agents-tree")!, { childList: true })
  change("Gamma", "asks")
  await settle()
  expect(lines(".agent-name")).toEqual(["Gamma", "Alpha", "Beta"])
  expect([all(".agent").every((node, i) => node === before[i]), moved]).toEqual([true, []])
  change("Alpha", "reported")
  await wait(100)
  // For a screen reader it is gone at once.
  expect([leaving(), texts(".branches > li > .unseen")]).toEqual([["Alpha"], ["Gamma: Needs you", "Beta: Working, Writing Beta", "1 to check: Alpha"]])
  await settle()
  expect(lines(".agent-name")).toEqual(["Gamma", "Beta"])
  // The panel stays until the last line has closed.
  for (const title of ["Alpha", "Beta", "Gamma"]) change(title, "finished")
  await wait(100)
  expect([leaving(), all(".tally")]).toEqual([["Beta", "Gamma"], []])
  await settle()
  expect(all(".agents")).toEqual([])
})

test("What happens to one agent renders its line alone, and never the chat", async () => {
  const { change, wait } = await open(), rendered = async (...what: Parameters<typeof change>) => {
    renders.clear()
    change(...what)
    await wait(2000)
    return ["Line", "ChatView"].map((name) => renders.get(name) ?? 0)
  }
  for (const title of ["Alpha", "Beta", "Gamma"]) change(title, "working", { now: "Writing " + title })
  await wait(2000)
  expect(await rendered("Beta", "working", { now: "Running 9 tests" })).toEqual([1, 0])
  // Its line closes, for which it is drawn once more.
  expect(await rendered("Gamma", "reported")).toEqual([1, 0])
})

test("After a minute at the same step a line says for how long, and a screen reader hears nothing of it", async () => {
  const { change, texts, all, wait } = await open(), heard = () => [texts(".agents .unseen"), texts("main > [role=status]")]
  change("Alpha", "working", { now: "Writing claim.ts" })
  await wait(59_000)
  const before = heard()
  expect(all(".agent-lasting")).toEqual([])
  await wait(2000)
  expect(texts(".agent-lasting")).toEqual(["1m"])
  await wait(3_600_000)
  expect(texts(".agent-lasting")).toEqual(["1h 1m"])
  expect([heard(), all(".agent-lasting").every((node) => !!node.closest("[aria-hidden=true]"))]).toEqual([before, true])
  change("Alpha", "working", { now: "Running 9 tests" })
  await wait(100)
  expect([texts(".agent-lasting"), texts(".agents li > .unseen")]).toEqual([[], ["Alpha: Working, Running 9 tests"]])
})

test("With reduced motion nothing in the panel moves, and whatever does costs no layout", () => {
  const styles = readFileSync("src/window/agents.css", "utf8"), frames = /^@keyframes [\w-]+ \{.*\}$/gm, motion = "@media (prefers-reduced-motion: no-preference) {"
  const [still = "", rest = ""] = styles.replace(frames, "").split(motion), [moves = "", after = ""] = rest.split("\n}\n")
  expect([/animation|transition/.exec(still + after), moves.includes("infinite")]).toEqual([null, true])
  expect(new Set([...styles.matchAll(frames)].flatMap(([line]) => [...line.matchAll(/([\w-]+):/g)].map(([, name]) => name)))).toEqual(new Set(["clip-path", "opacity", "transform", "offset-distance"]))
  // The pace is 0 in a pause, which ends all of it at once.
  expect([...moves.matchAll(/[\d.]+m?s\b[^;,]*/g)].filter(([time]) => !time.includes("var(--pace)"))).toEqual([])
})

test("All who wait for their check are one quiet line, which stays with the Orchestrator until nothing is left", async () => {
  const { change, settle, texts, all } = await open()
  change("Alpha", "working", { now: "Writing claim.ts" })
  for (const title of ["Beta", "Gamma", "Delta"]) change(title, "reported")
  await settle()
  expect([texts(".agent"), texts(".branches > li:last-child > *"), texts(".agents-checks")]).toEqual([["AlphaWriting claim.ts"], ["3 to check: Beta, Gamma, Delta"], ["3 to check"]])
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
