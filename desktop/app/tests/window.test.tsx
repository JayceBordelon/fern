// @vitest-environment happy-dom
import { renders } from "./renders"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { Message } from "../src/state/conversation"
import { Window } from "../src/window/Window"
import { openPage, type PageOptions } from "./page"

let root: Root | undefined
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  root?.unmount()
  root = undefined
  vi.useRealTimers()
})

async function show(scene: string, options?: PageOptions) {
  document.body.innerHTML = "<div id=root></div>"
  const page = await openPage(scene, options)
  root = createRoot(document.getElementById("root")!)
  flushSync(() => root!.render(<Window app={page.app} />))
  await page.wait(100)
  const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
  const button = (name: string | RegExp) => {
    const found = all("button").find(({ textContent }) => (typeof name === "string" ? textContent === name : name.test(textContent)))
    if (!found) throw new Error("No button " + name + " in " + all("button").map(({ textContent }) => textContent).join(" | "))
    return found
  }
  return {
    ...page, all, button, text: () => document.body.textContent,
    async click(name: string | RegExp) {
      button(name).click()
      await page.wait(50)
    },
    async press(key: string, target: Element = document.querySelector("textarea")!) {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
      await page.wait(50)
    },
  }
}

test("While a long answer streams into 200 messages, only its own components render", async () => {
  // The old messages are short, because drawing them is most of the work here and none may render again.
  const { daemon, session, wait, entries, all } = await show("first", { before(daemon) {
    for (let n = 0; n < 100; n++) daemon.past([
      { type: "turn", id: "m" + n, text: "Question " + n },
      { type: "item", item: { id: "x" + n, role: "activity", kind: "commandExecution", text: "cargo test", status: "completed", durationMs: 840 } },
      { type: "item", item: { id: "s" + n, role: "assistant", text: "Answer " + n } },
      { type: "done", status: "completed", ms: 9000 },
    ])
  } })
  for (let page = 0; session.conversation.older.get().more && page < 10; page++) {
    await session.conversation.askOlder()
    entries()
  }
  await wait()
  expect(entries().filter((entry) => entry instanceof Message)).toHaveLength(200)
  expect(all("article")).toHaveLength(200)
  daemon.begin({ id: "live", text: "Explain it" })
  daemon.delta("answer", "Let me")
  await wait(400)
  const answer = entries().findLast((entry) => entry instanceof Message)!, before = answer.state.get().version
  renders.clear()
  let sent = ""
  // Forty paragraphs with a list and code, as a model writes them.
  for (let n = 0; n < 40; n++) {
    const part = "\n\nPart " + n + " has **bold** text and `code`.\n\n- one\n- two\n\n```ts\nconst n = " + n + "\n```"
    sent += part
    daemon.delta("answer", part)
    await wait(50)
  }
  await wait(400)
  const paints = answer.state.get().version - before
  console.info(paints + " paints, renders by component: " + JSON.stringify(Object.fromEntries(renders)))
  expect(answer.state.get().shown).toBe("Let me" + sent)
  expect(all("article").at(-1)!.querySelectorAll("li")).toHaveLength(80)
  // One render of the message for each paint, and never one of the list or of another entry.
  expect(renders.get("MessageView")).toBeLessThanOrEqual(paints)
  expect([...renders.keys()].filter((name) => !["MessageView", "Markdown", "Element", "Plain", "Code", "Lines", "Spans", "Status"].includes(name))).toEqual([])
  // What has been drawn stays as it is, so the work for a paint does not grow with the answer.
  const drawn = [...renders.values()].reduce((sum, count) => sum + count, 0)
  expect(drawn / paints).toBeLessThan(14)
})

test("A message goes out with Enter, streams in, and Escape stops it", async () => {
  const { type, press, all, daemon, wait, text, button } = await show("first")
  daemon.replies = () => daemon.write("One **two** three <b>four</b>")
  type("Hello <script>")
  await wait()
  await press("Enter")
  await wait(600)
  expect(all("article").map(({ innerHTML }) => innerHTML)).toEqual(['<p class="plain">Hello &lt;script&gt;</p>', "<p>One <strong>two</strong> three &lt;b&gt;four&lt;/b&gt;</p>"])
  await wait(200)
  expect(text()).toContain("Worked for")
  daemon.replies = () => {}
  type("Again")
  await wait()
  await press("Enter")
  expect(button("Stop")).toBeTruthy()
  await press("Escape", document.body)
  expect(daemon.calls.at(-1)).toMatchObject({ op: "stop" })
})

test("A command shows its output and stops, and its links ask first", async () => {
  const { all, click, daemon, app, bridge, wait } = await show("commanded"), last = () => all('[data-role="command"]').at(-1)!
  expect(last().textContent).toContain("Create your account")
  await click(/^https:\/\/www\.example\.org/)
  expect(app.reference.get()).toBe("https://www.example.org/login?next=/cli/8f3a")
  await click("Cancel")
  expect([app.reference.get(), bridge.calls.some(({ name }) => name === "open_reference")]).toEqual([null, false])
  daemon.print("k6", "\nDone")
  await wait()
  expect(last().textContent).toContain("\nDone")
  await click("Stop command")
  expect(daemon.calls.at(-1)).toMatchObject({ op: "stop_command", id: "k6" })
})

test("An approval and questions take their answers", async () => {
  const { click, daemon, all, wait, chat, text } = await show("working")
  daemon.request({ type: "approval", kind: "command", request: 7, command: "rm -rf <build>", reason: "Clean up", fields: [], session: "rm" })
  await wait()
  expect(document.querySelector("#approval")!.textContent).toContain("rm -rf <build>")
  await wait(400)
  await click("Allow once")
  expect(daemon.calls.at(-1)).toMatchObject({ op: "answer", request: 7, allow: true, choice: "once" })
  expect(document.querySelector("#approval")).toBeNull()
  chat("questions", { claude: true, request: 8, questions: [{ id: "0", question: "Which branch?", options: [{ label: "Main" }, { label: "Next" }] }] })
  daemon.open.set(8, {})
  await wait()
  await click("Reply")
  const form = document.querySelector<HTMLElement>('form[aria-label="Questions"]')!
  form.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!.click()
  await wait()
  ;[...form.querySelectorAll("button")].at(-1)!.click()
  await wait()
  expect(daemon.calls.at(-1)).toMatchObject({ op: "answer", request: 8, answers: { 0: "Next" } })
  expect(text()).toContain("Which branch? Next")
  expect(all("form[aria-label=Questions]")).toHaveLength(0)
})

test("Agents show their nesting, their messages and their files", async () => {
  const { all, click, daemon, bridge, wait, session, text } = await show("working")
  expect(all("#agents li").map(({ dataset }) => dataset.key)).toEqual(expect.arrayContaining(["lead", "t4", "t5", "t6", "t8"]))
  expect(document.querySelector("#connection")!.textContent).toMatch(/^Connected · agents live/)
  bridge.emit("live-msg", { run: session.state.get().run!, replay: false, msg: { seq: 999, from: "w4", to: "w5", kind: "note", text: "Ready" } })
  await wait()
  expect(all("#messages li").map(({ textContent }) => textContent)).toEqual(["w4 → w5 · note moving"])
  await wait(2500)
  expect(all("#messages li")).toHaveLength(0)
  Object.assign(bridge.answers, {
    code_files: () => [{ author: "w4", files: { "a.ts": "M" } }],
    view_load: () => ({ kind: "diff", path: "a.ts", agent: "w4", text: "@@ -1 +1 @@\n-const a = 1\n+const a = <b>\n" }),
  })
  await click("Live tenant migration")
  await click("Changes")
  expect(all("#file tr").map(({ textContent }) => textContent)).toEqual(["1-const a = 1", "1+const a = <b>"])
  daemon.drop()
  await wait()
  expect([document.querySelector("#connection")!.textContent, text().includes("Offline")]).toEqual([expect.stringMatching(/^Offline/), true])
})
