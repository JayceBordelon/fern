// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { Message } from "../src/state/conversation"
import { fault, openPage } from "./page"

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

test("Starting over closes the open chat, which can then be read until the daemon deletes it", async () => {
  const { app, wait, sent, state, said } = await openPage("finished"), { chats } = app, [open] = chats.list.get()!
  expect(open).toMatchObject({ title: "Take issue #2318 and get it ready to merge.", closed_ms: null })
  app.startOver()
  await wait()
  expect([app.confirmation.get(), sent("restart"), state().empty]).toEqual([null, [{ op: "restart", cancel: false }], true])
  // An empty chat is new already, and nothing is stored of it.
  app.startOver()
  await wait()
  expect([sent("restart").length, chats.list.get()!.map(({ run, closed_ms }) => [run, !!closed_ms])]).toEqual([1, [[open!.run, true]]])
  await chats.open(chats.list.get()![0]!)
  const { conversation } = chats.reading.get()!
  conversation.reveal()
  expect(conversation.past.get().flatMap((entry) => (entry instanceof Message ? entry.state.get().text : []))[0]).toBe(open!.title)
  expect(said()).toEqual([])
  chats.close()
  expect(chats.reading.get()).toBeNull()
})

test("A chat that cannot be read says why", async () => {
  const { app, daemon } = await openPage("finished"), { chats } = app, [chat] = chats.list.get()!
  await chats.open({ ...chat!, run: "gone" })
  expect(chats.reading.get()).toMatchObject({ chat: { run: "gone" }, problem: "Nothing is stored of this chat." })
  daemon.refuse.page = fault("offline", "The daemon did not answer.")
  await chats.open(chat!)
  expect(chats.reading.get()!.problem).toBe("The daemon did not answer.")
})

test("Starting over stops what still runs only after the user has said so", async () => {
  const { app, wait, sent, state, daemon } = await openPage("queued"), { confirmation } = app
  app.startOver()
  await wait()
  expect(confirmation.get()).toMatchObject({ title: "Stop the work and start over?", act: "Stop and start over",
    text: "This ends the reply of the Orchestrator, 4 unfinished agents, and 2 waiting messages. What agents have changed on disk is kept." })
  expect(sent("restart")).toEqual([])
  confirmation.get()!.run()
  await wait(1000)
  expect(sent("remove").map(({ id }) => id)).toEqual(["f1", "f2"])
  expect([sent("stop").length, sent("restart"), state().empty, state().blocked]).toEqual([1, [{ op: "restart", cancel: true }], true, null])
  expect([...daemon.tasks]).toEqual([])
})
