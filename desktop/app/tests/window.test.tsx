// @vitest-environment happy-dom
import { renders } from "./renders"
import { expect, test, vi } from "vitest"
import { Message } from "../src/state/conversation"
import { fault } from "./page"
import { show } from "./show"

// The window loads the screens on demand. The first test that opens one would wait for all of their code.
await import("../src/screens/Stage")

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
    // Nothing stays over the window.
    expect(all(".veil")).toEqual([])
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
    "Audit customer data stores, Sonnet 5.6: Finished", "Trace request to database routing, Luna 6: Finished", "Region resolver interface, Opus 5.6: Finished",
    "Live tenant migration, Opus 5.6: Needs you", "Regional object storage and presigned URLs, Sonnet 5.6: Working, Replay the change log",
    "Background jobs, webhooks, exports, Luna 6: Working, Replay the change log", "Settings UI and audit log, Sonnet 5.6: Queued, waits for Live tenant migration",
  ])
  // They are only watched.
  expect(all(".agents button")).toEqual([])
  await click("Trace request to database routing")
  expect(document.querySelector(".report")!.textContent).toContain("Every request resolves its workspace first, in one function.")
  daemon.drop()
  await wait()
  expect(text()).toContain("Lost the connection to the daemon. Reconnecting…")
})

test("The menu with the models says what a client does on its own", async () => {
  const { app, daemon, wait, texts } = await show("first")
  await app.session.setModel("gpt-6.3-astra")
  daemon.send({ type: "tools", computer: true })
  app.session.composer.type("/model")
  app.session.composer.select()
  await wait(100)
  expect(texts(".popup-label")).toEqual(["Claude Code", "Codex · Computer use available", "Antigravity · Approvals in its own client", "Effort"])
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

test("Search finds chats and actions by their words, and the focus is back where it was once it closes", async () => {
  const { app, wait, press, texts, all, text } = await show("finished"), field = () => document.querySelector<HTMLInputElement>(".palette input")!
  const write = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value)
    field().dispatchEvent(new Event("input", { bubbles: true }))
    await wait()
  }
  await press("k", document.body, { ctrlKey: true })
  await wait(100)
  expect(document.activeElement).toBe(field())
  await write("light")
  expect(texts(".palette-row")).toEqual(["Use light appearance"])
  // These end a word of an input method.
  for (const more of [{ isComposing: true }, { keyCode: 229 }]) await press("Enter", field(), more)
  expect(app.appearance.get()).toBe("dark")
  await write("xyz")
  expect([texts("[role=dialog] [role=status]"), all("[role=option]")]).toEqual([["Nothing found for “xyz”."], []])
  await press("Escape", field())
  await wait(400)
  expect([all("[role=dialog]"), document.activeElement, text().includes("Everything is merged.")]).toEqual([[], document.querySelector("textarea"), true])
})

test("Enter sends, unless it makes a new line or ends a word of an input method", async () => {
  const { type, wait, press, sent } = await show("first"), field = () => document.querySelector("textarea")!
  type("Go")
  await wait()
  // WebKit sends the last one after the word has ended.
  for (const more of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) await press("Enter", field(), more)
  expect(sent("send")).toEqual([])
  await press("Enter")
  expect([sent("send").map(({ text }) => text), field().value]).toEqual([["Go"], ""])
})

test("An example goes below what the user wrote, and takes the place of another example", async () => {
  const { texts, click, type, text: _, session, wait } = await show("first"), written = session.composer.text.get, [first = "", second = ""] = texts(".start li")
  await click(first)
  await click(second)
  expect(written()).toBe(second)
  type("My own words")
  await wait()
  await click(first)
  expect(written()).toBe("My own words\n\n" + first)
  await click(second)
  expect([written(), document.activeElement]).toEqual(["My own words\n\n" + second, document.querySelector("textarea")])
})

test("Tool calls stay folded until one fails, and from then on the reader decides", async () => {
  const { daemon, wait, texts, click } = await show("first"), call = async (id: string, kind: string, words: string, failed = false) => {
    daemon.store({ type: "item", item: { id, role: "activity", kind, text: words, status: failed ? "failed" : "completed", report: failed ? "1 test fails." : "", durationMs: 100 } })
    await wait(50)
  }
  daemon.begin({ id: "t", text: "Look" })
  await call("a", "commandExecution", "ls")
  await call("b", "commandExecution", "pwd")
  expect(texts(".tools")).toEqual(["2 tool calls"])
  await call("c", "commandExecution", "npm test", true)
  expect(texts(".tools > *")).toEqual(["3 tool calls1 failed", expect.stringMatching(/ls.*pwd.*npm test.*failed/)])
  await click(/npm test/)
  expect(texts(".output")).toEqual(["1 test fails."])
  await click(/^3 tool calls/)
  await call("d", "commandExecution", "date")
  expect(texts(".tools")).toEqual(["4 tool calls1 failed"])
})

test("Each step of a plan says in words how far it is", async () => {
  const { daemon, wait, texts } = await show("first")
  daemon.begin({ id: "t", text: "Plan it" })
  daemon.store({ type: "plan", steps: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }, { step: "Check", status: "pending" }] })
  await wait(50)
  expect(texts(".step")).toEqual(["Read, finished", "Write, in progress", "Check, not started"])
})

test("An error in one entry leaves the rest of the chat, and one outside of them offers to load the page again", async () => {
  const { app, session, texts, all, wait } = await show("finished"), told = vi.spyOn(console, "error").mockImplementation(() => {}), before = all("[role=log] > *").length
  // React cannot draw an object, so this entry breaks.
  session.conversation.live.set([...session.conversation.live.get(), { type: "note", key: "bad", text: {} as string }])
  await wait(50)
  expect(texts("[role=log] > *").slice(before)).toEqual(["An error hides this part of the conversation."])
  expect(all("textarea")).toHaveLength(1)
  // The same for the bar at the top.
  session.state.patch({ workspace: {} as never })
  app.chats.close()
  await wait(50)
  expect(texts("[role=alert], button")).toEqual(["An error stopped this window. The daemon and the agents keep working.", "Reload"])
  expect(told).toHaveBeenCalled()
  told.mockRestore()
})

test("On a Mac with Apple silicon, the app for Intel offers the other one", async () => {
  const { click, bridge, text } = await show("first", { before: (_, bridge) => Object.assign(bridge.answers, { translated: () => true }) })
  expect(text()).toContain("This is the Intel version of Heldout.")
  await click("Get the one for Apple silicon")
  expect(bridge.calls.map(({ name }) => name)).toContain("download_native")
})

test("While nobody is signed in, the sign-in has the place of the message box, and a message stays unsent", async () => {
  const { all, daemon, press, said, send, state, text, wait } = await show("finished"), field = () => all("textarea").length > 0, before = said()
  const look = async () => {
    window.dispatchEvent(new Event("focus"))
    await wait()
  }
  daemon.refuse.send = fault("signed_out", "Sign in with Google first.")
  daemon.signedOut = true
  await send("Ship it")
  // The chat stays to be read.
  expect([field(), all(".sign-in").length, state().error, said()]).toEqual([false, 1, "", before])
  expect(text()).toContain("Everything is merged.")
  daemon.refuse = {}
  daemon.signedOut = false
  await look()
  expect(document.activeElement).toBe(document.querySelector("textarea"))
  await press("Enter")
  expect(said().at(-1)).toBe("Ship it")
})

test("Without a sign-in and without chats, the first start fills the window", async () => {
  const { all } = await show("outside")
  await vi.waitFor(() => expect(all(".welcome")).toHaveLength(1))
  expect(all("textarea")).toEqual([])
})

test("The gear in the top bar opens Settings, and Escape goes back to the draft", async () => {
  const { all, app, click, press, type } = await show("finished")
  type("Not sent yet")
  await click("Settings")
  await vi.waitFor(() => expect(all(".sheet h1").map(({ textContent }) => textContent)).toEqual(["Settings"]))
  await press("Escape", document.activeElement!)
  expect([app.screens.page.get(), document.querySelector("textarea")!.value]).toEqual([null, "Not sent yet"])
})

test("After a sign-out, a waiting message says why it waits", async () => {
  const { app, click, daemon, texts, all, wait } = await show("queued")
  daemon.refuse.resume = fault("signed_out", "Sign in with Google first.")
  daemon.waiting("signed_out")
  await wait(50)
  expect(texts(".queue [role=status]")).toEqual(["Paused because nobody is signed in"])
  await click("Resume")
  expect([app.account.state.get().email, all(".sign-in").length]).toEqual([null, 1])
})
