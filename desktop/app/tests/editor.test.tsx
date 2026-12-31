// @vitest-environment happy-dom
import { expect, test } from "vitest"
import { changedLine, parseDiff } from "../src/lib/diff"
import { mac } from "../src/lib/keys"
import { fault } from "./page"
import { show } from "./show"

const folder = { author: "lead", path: null, line: null }
const begun = { ...folder, quiet: true }, asked = { ...folder, quiet: false }
const chord = { code: "Backslash", ctrlKey: !mac, metaKey: mac }

test("The first message of a new chat opens its folder once, without the focus", async () => {
  const { send, opened, session, state, wait, bridge } = await show("first", { before: (_, bridge) => {
    // Nobody hears of a failure here.
    bridge.answers.open_in_zed = () => Promise.reject("Could not open Zed.")
  } })
  expect(opened()).toEqual([])
  await send("Hello")
  await wait(2000)
  await send("Go on")
  await wait(2000)
  expect([opened(), state().error]).toEqual([[begun], ""])
  expect(bridge.calls.find(({ name }) => name === "open_in_zed")!.args.run).toBe(state().run)
  // The app starts again and shows the same chat.
  await session.connect()
  await send("And on")
  await wait(2000)
  expect(opened()).toHaveLength(1)
  // The next chat is a new one.
  void session.restart(true)
  await wait(2000)
  expect(opened()).toHaveLength(1)
  await send("!ls")
  await wait(2000)
  expect(opened()).toEqual([begun, begun])
})

test("A chat that goes on opens nothing by itself", async () => {
  const { send, opened, wait } = await show("finished")
  await send("Go on")
  await wait(2000)
  expect(opened()).toEqual([])
})

test("The button and its keys open the folder of the chat, and a failure is said", async () => {
  const { click, press, opened, bridge, text, app } = await show("finished")
  await click("Open in Zed")
  await press("\\", document.body, chord)
  expect(opened()).toEqual([asked, asked])
  // A held key opens it once, and the keys with Shift do nothing.
  await press("\\", document.body, { ...chord, repeat: true })
  await press("|", document.body, { ...chord, shiftKey: true })
  expect(opened()).toHaveLength(2)
  bridge.answers.open_in_zed = () => Promise.reject(fault("", "The folder of this chat is gone."))
  await click("Open in Zed")
  expect(text()).toContain("The folder of this chat is gone.")
  // An earlier chat has no button, and its keys do not open the folder of the open one.
  await app.chats.refresh()
  await app.chats.open(app.chats.list.get()![0]!)
  await press("\\", document.body, chord)
  expect(opened()).toHaveLength(3)
})

test("Without Zed, the button names the file manager, until Zed is there", async () => {
  let zed = false
  const { button, opened, click, wait } = await show("finished", { before: (_, bridge) => {
    bridge.answers.has_zed = () => zed
  } })
  const name = mac ? "Show in Finder" : "Show in files"
  await click(name)
  expect(opened()).toEqual([asked])
  zed = true
  dispatchEvent(new Event("focus"))
  await wait()
  expect(button("Open in Zed")).toBeTruthy()
  expect(() => button(name)).toThrow()
})

test("The report of an agent opens the folder of that agent", async () => {
  const { all, click, opened } = await show("working")
  await click("Trace request to database routing")
  all(".report button").find(({ textContent }) => textContent === "Open in Zed")!.click()
  expect(opened()).toEqual([{ ...asked, author: "w2" }])
})

test("A link to a file and the path at an edit open the file at its line", async () => {
  const { daemon, bridge, wait, click, opened, all } = await show("first")
  bridge.answers.code_diff = () => "@@ -3,2 +3,3 @@\n a\n+b\n c\n@@ -40,2 +41,1 @@\n a\n-b\n"
  daemon.begin({ id: "t", text: "Look" })
  daemon.store({ type: "item", item: { id: "e", role: "activity", kind: "fileChange", text: "Edited src/a b.rs", status: "completed", durationMs: 9 } })
  daemon.store({ type: "item", item: { id: "s", role: "assistant", text: "See [main.rs](src/main.rs#L12-L14) and [-n](./-n)." } })
  await wait(400)
  const before = opened().length
  await click(/^main\.rs/)
  await click(/^-n/)
  if (!all(".change").length) await click(/a b\.rs/)
  await wait(400)
  await click("src/a b.rs")
  const file = { ...asked, author: "lead" }
  expect(opened().slice(before)).toEqual([
    { ...file, path: "src/main.rs", line: 12 }, { ...file, path: "./-n" }, { ...file, path: "src/a b.rs", line: 4 },
  ])
})

test("A hunk leads to its first new line, or to the line after what is gone", () => {
  const line = (patch: string) => changedLine(parseDiff(patch)[0]!)
  expect([
    line("@@ -3,3 +3,3 @@\n a\n-b\n+c\n d\n"), line("@@ -3,3 +3,2 @@\n a\n-b\n d\n"), line("@@ -1,2 +0,0 @@\n-a\n-b\n"),
  ]).toEqual([4, 4, undefined])
})
