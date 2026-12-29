import { expect, test } from "vitest"
import { Agent } from "../src/state/agents"
import { open } from "./page"

const crew = () => ({ alpha: new Agent("alpha", "Alpha"), beta: new Agent("beta", "Beta"), helper: new Agent("helper", "Helper", "alpha") })

test("Every agent has a row with its state in words, below whoever started it", () => {
  const { job, act, texts, all } = open(), { alpha, beta, helper } = crew()
  act(() => job.add(alpha, beta, helper))
  expect(texts(".agent")).toEqual(["Alphaqueued", "Helperqueued", "Betaqueued"])
  act(() => {
    job.change(alpha, { state: "working", now: "Writing claim.ts" })
    job.change(beta, { state: "failed" })
  })
  expect(texts(".agent")).toEqual(["AlphaworkingWriting claim.ts", "Helperqueued", "Betafailed"])
  act(() => {
    job.change(alpha, { state: "asks" })
    job.change(beta, { state: "returned", now: "Reading what is missing" })
  })
  expect(texts(".agent")).toEqual(["Alphaneeds you", "Helperqueued", "Betasent backReading what is missing"])
  // A screen reader gets a sentence for each row, and none of the drawing.
  expect(all(".agents li > .unseen").map(({ childNodes }) => Array.from(childNodes, (node) => node.textContent))).toEqual([["Alpha: Needs you"], ["Helper: Queued"], ["Beta: Sent back, Reading what is missing"]])
  expect(all(".agent, .agents svg, .letters").filter((node) => node.getAttribute("aria-hidden") !== "true")).toEqual([])
  expect(all(".agents ul").map((list) => ["role", "aria-label"].map((name) => list.getAttribute(name)))).toEqual([["list", "Agents"], ["list", "Agents of Alpha"]])
})

test("An agent that waits says for whom, until those are finished", () => {
  const { job, act, texts, all } = open(), { alpha, beta } = crew(), last = new Agent("last", "Last", "lead", ["alpha", "beta"])
  const waits = () => [texts(".agents li > .unseen").at(-1), all(".agents .arrow").length]
  act(() => job.add(alpha, beta, last))
  expect(waits()).toEqual(["Last: Queued, waits for Alpha, Beta", 1])
  act(() => job.accept(alpha))
  expect(waits()).toEqual(["Last: Queued, waits for Beta", 1])
  act(() => job.accept(beta))
  expect(waits()).toEqual(["Last: Queued", 0])
})

test("Agents are there to be watched: nothing in the panel takes a click or the focus", () => {
  const { job, act, all } = open(), { alpha, beta, helper } = crew()
  act(() => {
    job.add(alpha, beta, helper)
    job.change(alpha, { state: "asks" })
    job.change(beta, { state: "working", now: "Running 9 tests" })
  })
  expect(all(".agent")).toHaveLength(3)
  expect(all(":is(.agents, .agents *, .tally *):is(a, button, input, select, textarea, summary, [tabindex='0'], [contenteditable], [title], [role=button], [role=link], [aria-expanded], [aria-haspopup])")).toEqual([])
})

test("A panel that is too low for all of them says who is out of sight, and only then the keys reach it", () => {
  const { job, act, texts, one } = open(), first = new Agent("first", "First"), last = new Agent("last", "Last")
  act(() => {
    job.add(first, ...Array.from({ length: 10 }, (_, n) => new Agent("a" + n, "Agent " + n)), last)
    job.change(first, { state: "asks" })
    job.change(last, { state: "failed" })
  })
  const panel = one(".agents"), show = (lines: number, scrolled = 0) => act(() => {
    Object.defineProperty(panel, "clientHeight", { value: lines * 18, configurable: true })
    panel.scrollTop = scrolled * 18
    panel.dispatchEvent(new Event("scroll"))
  })
  show(6)
  expect([texts(".more"), panel.tabIndex]).toEqual([["Lastfailed8 queued"], 0])
  show(6, 8)
  expect(texts(".more")).toEqual(["Firstneeds you7 queued"])
  act(() => panel.focus())
  show(14)
  expect([texts(".more"), panel.tabIndex, document.activeElement]).toEqual([[], -1, one("textarea")])
})

test("Without room for the panel, one line counts them all and names those who cannot go on alone", () => {
  const { job, act, texts } = open(), { alpha, beta, helper } = crew(), line = () => texts(".tally")
  act(() => {
    job.add(alpha, beta, helper)
    job.change(alpha, { state: "working" })
  })
  expect(line()).toEqual(["1 agent working, 2 queued"])
  act(() => job.change(beta, { state: "asks" }))
  expect(line()).toEqual(["Betaneeds you1 working, 1 queued"])
  act(() => {
    job.change(alpha, { state: "failed" })
    job.change(helper, { state: "asks" })
  })
  expect(line()).toEqual(["2 agents need youBeta, HelperAlphafailed"])
})

test("Once the last agent is done, the panel leaves and a line stands where that was", () => {
  const { job, act, texts, all, pass } = open(), { alpha, beta } = crew()
  act(() => {
    job.hear("Do it", () => job.say("Two agents start."))
    job.add(alpha, beta)
    job.accept(alpha)
  })
  pass(1000)
  expect(texts(".agent")).toEqual(["Alphafinished", "Betaqueued"])
  expect(all(".settled")).toEqual([])
  act(() => job.accept(beta))
  act(() => job.think({ from: "agent", cause: [{ from: "beta", kind: "done" }] }, () => job.say("All done.")))
  pass(1000)
  expect(all(".agents, .tally")).toEqual([])
  expect(texts("[role=log] > *")).toEqual(["You", "Do it", "Orchestrator", "Two agents start.", "2 agents finished Alpha, Beta", "Result from Beta", "All done.", "Worked for 1s"])
})

test("An agent that failed holds the panel until the user leaves it as it is, and then the record names it", () => {
  const { job, act, texts, all } = open(), { alpha, beta } = crew()
  act(() => {
    job.hear("Do it", () => job.say("Two agents start."))
    job.add(alpha, beta)
    job.accept(alpha)
    job.change(beta, { state: "failed" })
  })
  expect(texts(".agent")).toEqual(["Alphafinished", "Betafailed"])
  act(() => job.chat.agents.leave(beta))
  expect(all(".agents")).toEqual([])
  expect(texts(".settled")).toEqual(["1 agent finished Alpha", "1 agent failed Beta"])
})

test("A screen reader hears all changes of a moment in one sentence each", () => {
  const { job, act, texts, pass } = open(), { alpha, beta, helper } = crew()
  act(() => {
    job.add(alpha, beta, helper)
    job.change(alpha, { state: "working" })
    job.change(helper, { state: "working" })
  })
  expect(texts("main > [role=status]")).toEqual([""])
  pass(800)
  expect(texts("main > [role=status]")).toEqual(["Alpha, Helper: Working. Beta: Queued."])
})
