import { expect, test } from "vitest"
import { Agent } from "../src/state/agents"
import { open } from "./page"

const crew = () => ({ alpha: new Agent("alpha", "Alpha"), beta: new Agent("beta", "Beta"), helper: new Agent("helper", "Helper", "alpha") })

test("Every agent has a row with its state in words, below whoever started it", () => {
  const { job, act, texts, one, all } = open(), { alpha, beta, helper } = crew()
  act(() => job.add(alpha, beta, helper))
  expect(texts(".agent")).toEqual(["AlphaQueued", "HelperQueued", "BetaQueued"])
  act(() => {
    job.change(alpha, { state: "working", now: "Writing claim.ts" })
    job.change(beta, { state: "failed" })
  })
  expect(texts(".agent")).toEqual(["BetaFailed", "AlphaWorkingWriting claim.ts", "HelperQueued"])
  act(() => {
    job.change(alpha, { state: "asks" })
    job.change(beta, { state: "returned", now: "Reading what is missing" })
  })
  expect(texts(".agent")).toEqual(["AlphaNeeds you", "HelperQueued", "BetaSent backReading what is missing"])
  expect(all(".agents ul").map((list) => ["role", "aria-label"].map((name) => list.getAttribute(name)))).toEqual([["list", "Agents"], ["list", "Agents of Alpha"]])
  expect(one(".agents ul ul").textContent).toBe("HelperQueued")
})

test("Agents are there to be watched: nothing in their block takes a click or the focus", () => {
  const { job, act, all } = open(), { alpha, beta, helper } = crew()
  act(() => {
    job.add(alpha, beta, helper)
    job.change(alpha, { state: "asks" })
    job.change(beta, { state: "working", now: "Running 9 tests" })
  })
  expect(all(".agent")).toHaveLength(3)
  expect(all(".agents :is(a, button, input, select, textarea, summary, [tabindex], [contenteditable], [title], [role=button], [role=link], [aria-expanded], [aria-haspopup])")).toEqual([])
})

test("Whoever has no row is counted in one line, and in a low window that line is all", () => {
  const agents = Array.from({ length: 12 }, (_, n) => new Agent("a" + n, "Agent " + n))
  for (const [tall, last] of [[900, "3 working, 4 finished"], [240, "8 working, 4 finished"]] as const) {
    const { job, act, texts, all } = open({ tall })
    act(() => {
      job.add(...agents)
      agents.forEach((agent, n) => job.change(agent, { state: n < 4 ? "finished" : "working" }))
    })
    expect(all(".agent")).toHaveLength(tall === 900 ? 6 : 0)
    expect(texts(tall === 900 ? ".agent" : ".status .quiet").at(-1)).toBe(last)
  }
})

test("Once the last agent is done, the block becomes a line where that was", () => {
  const { job, act, texts, all, pass } = open(), { alpha, beta } = crew()
  act(() => {
    job.hear("Do it", () => job.say("Two agents start."))
    job.add(alpha, beta)
    job.accept(alpha)
  })
  pass(1000)
  expect(texts(".agent")).toEqual(["BetaQueued", "1 finished"])
  expect(all(".settled")).toEqual([])
  act(() => job.accept(beta))
  act(() => job.think({ from: "agent", cause: [{ from: "beta", kind: "done" }] }, () => job.say("All done.")))
  pass(1000)
  expect(all(".agents")).toEqual([])
  expect(texts("[role=log] > *")).toEqual(["You", "Do it", "Orchestrator", "Two agents start.", "2 agents finished Alpha, Beta", "Result from Beta", "All done.", "Worked for 1s"])
})

test("An agent that failed holds the block until the user leaves it as it is, and then the record names it", () => {
  const { job, act, texts, all } = open(), { alpha, beta } = crew()
  act(() => {
    job.hear("Do it", () => job.say("Two agents start."))
    job.add(alpha, beta)
    job.accept(alpha)
    job.change(beta, { state: "failed" })
  })
  expect(texts(".agent")).toEqual(["BetaFailed", "1 finished"])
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
  expect(texts(".work > [role=status]")).toEqual([""])
  pass(800)
  expect(texts(".work > [role=status]")).toEqual(["Alpha, Helper: Working. Beta: Queued."])
})
