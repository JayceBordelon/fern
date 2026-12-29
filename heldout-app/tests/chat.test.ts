import { expect, test } from "vitest"
import { Agent } from "../src/state/agents"
import { open } from "./page"

test("The oldest question stands above the message box, and what the user picks or writes answers it", () => {
  const { job, act, texts, one, all, click, write, press, pass } = open(), agents = [new Agent("a", "Alpha"), new Agent("b", "Beta")], heard: string[] = []
  act(() => {
    job.add(...agents)
    for (const agent of agents) job.stage.play(job.ask(agent, { why: "It matters.", text: `Should ${agent.title} go on?`, options: ["Yes", "No"] }, (text) => {
      heard.push(agent.title + ": " + text)
      return { says: "Passed on." }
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

test("New chat comes back to the one that was not sent, and only a sent one makes room for the next", () => {
  const { app, other, act, one, texts, write, press, click } = open()
  const leave = () => act(() => app.open(other.chat)), shows = () => [one("textarea").textContent, ...texts(".project, .files li")]
  click("New chat")
  write("Half a thought")
  act(() => app.current.get().draft.patch({ files: ["plan.md"] }))
  leave()
  click("New chat")
  expect(shows()).toEqual(["Half a thought", "payments-api", "plan.md"])
  press("Enter")
  click("New chat")
  expect(shows()).toEqual(["", "payments-api"])
  // Nothing is written here yet, so it goes with the project of the chat before.
  leave()
  click("New chat")
  expect(shows()).toEqual(["", "web-dashboard"])
})

test("Messages sent during a reply are answered in their order, also after a stop, and before the results that wait", () => {
  const { job, act, texts, write, press, pass, click } = open()
  job.heard = (text) => () => job.say(`About ${text}.`)
  act(() => {
    job.hear("Tell me", () => job.say("A long story. ".repeat(40)))
    job.think({ from: "agent", cause: [{ from: "a", kind: "done" }] }, () => job.say("A result."))
  })
  pass(500)
  for (const text of ["this", "that"]) {
    write(text)
    press("Enter")
  }
  press("Escape")
  click("Continue")
  pass(20_000)
  expect(texts(".reply").map((text) => text.slice(0, 11))).toEqual(["A long stor", "A long stor", "About this.", "About that.", "About Go on", "A result."])
})

test("A reply is busy until it is complete, also while the user answers and writes below it", () => {
  const { job, act, all, texts, write, press, pass } = open(), busy = () => all(".reply").map((reply) => reply.getAttribute("aria-busy"))
  act(() => {
    job.chat.questions.set([{ text: "Go on?", options: [], answer: (text) => job.hear(text) }])
    job.hear("Tell me", () => job.say("A long story. ".repeat(40)))
  })
  pass(500)
  for (const text of ["Yes", "And then?"]) {
    write(text)
    press("Enter")
  }
  expect(texts("[role=log] > :is(.bubble, .reply)").slice(2)).toEqual(["Go on?", "Yes", "And then?"])
  expect(busy()).toEqual(["true", "false"])
  pass(20_000)
  expect(busy()).toEqual(["false", "false", "false", "false"])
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

test("Each step of a plan says in words how far it is", () => {
  const { job, act, texts } = open()
  act(() => job.hear("Plan it", function* () {
    job.plan(["Read", "Write", "Check"], 1)
    yield 1000
  }))
  expect(texts(".step")).toEqual(["Read, finished", "Write, in progress", "Check, not started"])
})
