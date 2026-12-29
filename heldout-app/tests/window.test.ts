import { renders } from "../../desktop/app/tests/renders"
import { expect, test, vi } from "vitest"
import { Agent } from "../src/state/agents"
import { open } from "./page"

test("While a reply streams, only the reply and the line with the time render", () => {
  const { job, act, pass } = open()
  act(() => {
    job.add(new Agent("a", "Alpha"))
    job.hear("Tell me", () => job.say("A long story. ".repeat(80)))
  })
  pass(1000)
  renders.clear()
  for (let n = 0; n < 100; n++) pass(30)
  expect(renders.get("Reply")).toBeGreaterThan(40)
  expect([...renders.keys()].filter((name) => !["Reply", "Markdown", "Element", "Plain", "Status"].includes(name))).toEqual([])
  expect(renders.get("Status")).toBeLessThan(5)
})

test("An error in one entry leaves the rest of the chat, and one outside of them offers to load the page again", () => {
  const { job, act, texts, all } = open(), told = vi.spyOn(console, "error").mockImplementation(() => {})
  act(() => {
    job.chat.conversation.add({ type: "note", key: "good", text: "Good" })
    // @ts-expect-error React cannot draw an object, so this entry breaks.
    job.chat.conversation.add({ type: "note", key: "bad", text: {} })
  })
  expect(texts("[role=log] > *")).toEqual(["Good", "An error hides this part of the conversation."])
  expect(all("textarea")).toHaveLength(1)
  // @ts-expect-error The same for the bar at the top.
  act(() => job.chat.head.patch({ title: {} }))
  expect(texts("[role=alert], button")).toEqual(["An error stopped this window.", "Reload"])
  expect(told).toHaveBeenCalled()
  told.mockRestore()
})
