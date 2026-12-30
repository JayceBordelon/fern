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
  const named = (node: HTMLElement) => node.getAttribute("aria-label") ?? node.textContent.trim()
  const button = (name: string | RegExp) => {
    const found = all("button").find((node) => (typeof name === "string" ? named(node) === name : name.test(named(node))))
    if (!found) throw new Error("No button " + name + " in " + all("button").map(named).join(" | "))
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
  expect(all(".said, .reply")).toHaveLength(200)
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
  expect(all(".reply").at(-1)!.querySelectorAll("li")).toHaveLength(80)
  // One render of the message for each paint, and never one of the list or of another entry.
  expect(renders.get("Reply")).toBeLessThanOrEqual(paints)
  expect([...renders.keys()].filter((name) => !["Reply", "Markdown", "Element", "Plain", "Code", "Lines", "Spans", "Status"].includes(name))).toEqual([])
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
  expect(all(".said, .reply > *").map(({ innerHTML }) => innerHTML)).toEqual(['<span class="prompt"></span>Hello &lt;script&gt;', "One <strong>two</strong> three &lt;b&gt;four&lt;/b&gt;"])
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
  const { all, click, daemon, bridge, wait } = await show("commanded"), last = () => all(".command").at(-1)!, opened = () => bridge.calls.filter(({ name }) => name === "open_reference")
  expect(last().textContent).toContain("Create your account")
  for (const answer of ["Cancel", "Open"]) {
    expect(opened()).toEqual([])
    await click(/^https:\/\/www\.example\.org/)
    expect(document.querySelector("[role=alertdialog]")!.textContent).toContain("https://www.example.org/login?next=/cli/8f3a")
    await click(answer)
  }
  expect(opened()).toEqual([{ name: "open_reference", args: { href: "https://www.example.org/login?next=/cli/8f3a" } }])
  daemon.print("k6", "\nDone")
  await wait()
  expect(last().textContent).toContain("\nDone")
  await click("Stop command")
  expect(daemon.calls.at(-1)).toMatchObject({ op: "stop_command", id: "k6" })
})

test("Right above the message box, a permission takes a click and a question a click or a text", async () => {
  const { click, daemon, all, wait, chat, text, type, press } = await show("finished")
  daemon.request({ type: "approval", kind: "command", request: 7, command: "rm -rf <build>", reason: "Clean up", fields: [], session: "rm" })
  await wait()
  expect(document.querySelector("#approval")!.textContent).toContain("rm -rf <build>")
  await wait(400)
  await click("Allow once")
  expect(daemon.calls.at(-1)).toMatchObject({ op: "answer", request: 7, allow: true, choice: "once" })
  expect(document.querySelector("#approval")).toBeNull()
  chat("questions", { claude: true, request: 8, questions: [
    { id: "0", question: "Which branch?", options: [{ label: "Main" }, { label: "Next" }] }, { id: "1", question: "Which name?" },
  ] })
  daemon.open.set(8, {})
  await wait()
  expect(text()).toContain("1 of 2")
  await click("Next")
  type("heldout")
  await wait()
  await press("Enter")
  expect(daemon.calls.filter(({ op }) => op === "answer").at(-1)).toMatchObject({ request: 8, answers: { 0: "Next", 1: "heldout" } })
  expect(all(".waiting [role=group]")).toHaveLength(0)
  expect(all("[role=log]").at(-1)!.textContent).toMatch(/Which branch\?.*Next.*Which name\?.*heldout/)
})

test("The agents stand beside the chat, and the names in the chat open what is known about their tasks", async () => {
  const { all, click, daemon, wait, text } = await show("working")
  expect(all(".agents li > .unseen").map(({ textContent }) => textContent)).toEqual([
    "Audit customer data stores: Finished", "Trace request to database routing: Finished", "Region resolver interface: Finished",
    "Live tenant migration: Needs you", "Regional object storage and presigned URLs: Working, Replay the change log",
    "Background jobs, webhooks, exports: Working, Replay the change log", "Settings UI and audit log: Queued, waits for Live tenant migration",
  ])
  // They are only watched.
  expect(all(".agents button")).toEqual([])
  await click("Trace request to database routing")
  expect(document.querySelector(".report")!.textContent).toContain("Every request resolves its workspace first, in one function.")
  daemon.drop()
  await wait()
  expect(text()).toContain("Lost the connection to the daemon. Reconnecting…")
})

test("Search lists only the chats that the daemon has, and an earlier one opens to be read", async () => {
  const { all, click, press, app, wait, text } = await show("finished"), options = () => all("[role=option]").map(({ textContent }) => textContent)
  app.newChat()
  await wait()
  await click("Search")
  expect(options().filter((option) => option.includes("#2318"))).toHaveLength(1)
  await press("Enter", document.querySelector("[role=combobox]")!)
  await wait(400)
  expect([text().includes("Everything is merged."), document.querySelector("textarea")]).toEqual([true, null])
  await click("Back to the open chat")
  expect(text()).toContain("New job in")
})
