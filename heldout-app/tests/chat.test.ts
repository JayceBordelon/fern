import { expect, test } from "vitest"
import { Agent } from "../src/state/agents"
import type { Chat } from "../src/state/chat"
import { open } from "./page"

test("The oldest question stands above the message box until the user gives one of its answers", () => {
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
  expect(document.activeElement).toBe(one("textarea"))
  // Other words decide nothing, whatever they seem to mean.
  for (const text of ["No, do not go on", "Yes"]) {
    expect(texts(".ask")).toEqual(["Should Beta go on?"])
    write(text)
    press("Enter")
  }
  expect(all(".ask, .answers")).toEqual([])
  expect(heard).toEqual(["Alpha: No", "Beta: Yes"])
  pass(5000)
  expect(texts(".agent")).toEqual(["AlphaWorkingReading your answer", "BetaWorkingReading your answer"])
  // Each question stays above its answer.
  expect(texts("[role=log] > :is(.bubble, .reply)")).toEqual([
    "It matters.", "It matters.", "Should Alpha go on?", "No", "No, do not go on", "Should Beta go on?", "Yes",
    "Passed on.", "This preview only knows the offered answers.", "Passed on.",
  ])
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
})

test("A new chat takes the project of the chat before until the user chooses one, also the same", async () => {
  const { app, job, other, act, one, texts, click, wait } = open()
  const from = (chat: Chat) => {
    act(() => app.open(chat))
    click("New chat")
    return texts(".project")
  }
  expect(from(job.chat)).toEqual(["payments-api"])
  expect(from(other.chat)).toEqual(["web-dashboard"])
  click("web-dashboard, project of the job")
  await wait()
  act(() => one("[role=menuitemradio][aria-checked=true]").click())
  expect(from(job.chat)).toEqual(["web-dashboard"])
})

test("An example goes below what the user wrote, and takes the place of another example", () => {
  const { one, texts, click, write } = open(), written = () => one("textarea").textContent
  click("New chat")
  const [first = "", second = ""] = texts(".start li")
  click(first)
  click(second)
  expect(written()).toBe(second)
  write("My own words")
  click(first)
  expect(written()).toBe("My own words\n\n" + first)
  click(second)
  expect(written()).toBe("My own words\n\n" + second)
  expect(document.activeElement).toBe(one("textarea"))
})

test("The buttons of the message box leave the focus to its field", () => {
  const { job, act, one, click } = open()
  act(() => job.chat.draft.patch({ text: "Hello", files: ["plan.md"] }))
  for (const name of ["Remove plan.md", "Send", "Stop"]) {
    click(name)
    expect(document.activeElement).toBe(one("textarea"))
  }
})

test("Messages are answered in their order, after a turn that was stopped and before the results that wait", () => {
  const { job, act, texts, write, press, pass } = open()
  job.heard = (text) => () => job.say(`About ${text}.`)
  act(() => {
    for (const result of ["A long result. ".repeat(40), "A result."]) job.think({ from: "agent", cause: [{ from: "a", kind: "done" }] }, () => job.say(result))
  })
  pass(500)
  for (const text of ["this", "that"]) {
    write(text)
    press("Enter")
    press("Escape")
  }
  write("more")
  press("Enter")
  pass(20_000)
  expect(texts(".reply").map((text) => text.slice(0, 11))).toEqual(["A long resu", "A long resu", "A long resu", "About this.", "About that.", "About more.", "A result."])
})

test("A reply is busy until it is complete, also while the user answers and writes below it", () => {
  const { job, act, all, texts, write, press, pass } = open(), busy = () => all(".reply").map((reply) => reply.getAttribute("aria-busy"))
  act(() => {
    const question = { text: "Go on?", options: [], answer: (text: string) => {
      job.chat.close(question)
      job.hear(text)
    } }
    job.chat.questions.set([question])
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

test("Escape stops a reply, and Continue brings back that one and nothing else", () => {
  const { texts, one, pass, press, write, click } = open()
  click("New chat")
  write("Hello")
  press("Enter")
  pass(900)
  expect(one(".reply").getAttribute("aria-busy")).toBe("true")
  press("Escape")
  expect(texts(".ending")).toEqual(["Stopped after <1sContinue"])
  expect(one(".reply").getAttribute("aria-busy")).toBe("false")
  click("Continue")
  expect(document.activeElement).toBe(one("textarea"))
  pass(20_000)
  expect(texts(".bubble, .ending")).toEqual(["Hello", "Stopped after <1s", "Worked for 2s"])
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
