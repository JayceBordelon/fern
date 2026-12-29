import { expect, test } from "vitest"
import { Agent } from "../src/state/agents"
import { open } from "./page"

test("The oldest question stands above the message box, and what the user picks or writes answers it", () => {
  const { job, act, texts, one, all, click, write, press, pass } = open(), agents = [new Agent("a", "Alpha"), new Agent("b", "Beta")], heard: string[] = []
  act(() => {
    job.add(...agents)
    for (const agent of agents) job.stage.play(job.ask(agent, { why: "It matters.", text: `Should ${agent.title} go on?`, options: ["Yes", "No"] }, (text) => {
      heard.push(agent.title + ": " + text)
      return "Passed on."
    }))
  })
  pass(5000)
  expect(texts(".ask")).toEqual(["Should Alpha go on?1 of 2"])
  expect(texts(".agent")).toEqual(["AlphaNeeds you", "BetaNeeds you"])
  expect(one("[role=group]").getAttribute("aria-labelledby")).toBe(one(".ask [id]").id)
  click("No")
  expect(texts(".ask")).toEqual(["Should Beta go on?"])
  expect(document.activeElement).toBe(one("textarea"))
  write("Only on Monday")
  press("Enter")
  expect(all(".ask, .answers")).toEqual([])
  expect(heard).toEqual(["Alpha: No", "Beta: Only on Monday"])
  // Each question stays above its answer.
  expect(texts("[role=log] > :is(.bubble, .reply)")).toEqual(["It matters.", "It matters.", "Should Alpha go on?", "No", "Should Beta go on?", "Only on Monday"])
  pass(5000)
  expect(texts(".agent")).toEqual(["AlphaWorkingReading your answer", "BetaWorkingReading your answer"])
})

test("Enter sends, unless it makes a new line or ends a word of an input method", () => {
  const { job, texts, one, write, press } = open()
  job.heard = () => () => job.say("Noted.")
  write("Go")
  press("Enter", { shiftKey: true })
  press("Enter", { isComposing: true })
  // WebKit sends this one after the word has ended.
  press("Enter", { keyCode: 229 })
  expect(texts(".bubble")).toEqual([])
  press("Enter")
  expect(texts(".bubble")).toEqual(["Go"])
  expect(one("textarea")).toHaveProperty("value", "")
})

test("Text and files that are not sent yet stay with their chat", () => {
  const { app, job, other, act, all, one, write, click } = open()
  write("Half a thought")
  act(() => job.chat.draft.patch({ files: ["plan.md", "log.txt"] }))
  click("Remove log.txt")
  act(() => app.open(other.chat))
  expect([one("textarea"), all(".files li")]).toEqual([expect.objectContaining({ value: "" }), []])
  act(() => app.open(job.chat))
  expect(one("textarea")).toHaveProperty("value", "Half a thought")
  expect(all(".files li").map(({ textContent }) => textContent)).toEqual(["plan.md"])
})

test("Escape stops a reply, and it goes on when the user says so", () => {
  const { job, act, texts, one, pass, press, click } = open()
  act(() => job.hear("Tell me", () => job.say("A long story. ".repeat(80))))
  pass(500)
  expect(one(".reply").getAttribute("aria-busy")).toBe("true")
  press("Escape")
  expect(texts(".ending")).toEqual(["Stopped after <1sContinue"])
  expect(one(".reply").getAttribute("aria-busy")).toBe("false")
  click("Continue")
  expect(texts(".ending")).toEqual(["Stopped after <1s"])
  expect(document.activeElement).toBe(one("textarea"))
})

test("Tool calls stay folded until one fails, and from then on the reader decides", () => {
  const { job, act, texts, one, pass, click } = open()
  act(() => job.hear("Look", function* () {
    yield* job.call({ kind: "read", target: "a.ts" }, 0.1)
    yield* job.call({ kind: "read", target: "b.ts" }, 0.1)
    yield 1000
    yield* job.call({ kind: "commandExecution", text: "npm test" }, 0.1, "1 test fails.", true)
    yield 1000
    yield* job.call({ kind: "read", target: "c.ts" }, 0.1)
  }))
  pass(500)
  expect(texts(".tools")).toEqual(["2 tool calls"])
  pass(1500)
  expect(texts(".tools > *")).toEqual(["3 tool calls1 failed", "Read filea.tsRead fileb.tsRun commandnpm testFailed"])
  click("Run commandnpm testFailed")
  expect(one(".output")).toMatchObject({ textContent: "1 test fails.", tabIndex: 0 })
  click("3 tool calls1 failed")
  pass(2500)
  expect(texts(".tools")).toEqual(["4 tool calls1 failed"])
})
