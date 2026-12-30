// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import sends from "../../../cli/src/session/offered.json"
import { Command, ToolGroup } from "../src/state/conversation"
import { fault, openPage, type Page } from "./page"

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const tidying = "Compacting the context between turns, so your next message does not wait."
test.each<[string, (page: Page) => unknown, unknown]>([
  ["first", ({ state }) => [state().start, state().phase, state().blocked], [true, "", null]],
  ["working", ({ session }) => [session.conversation.status.get().label, session.composer.text.get()], ["Writing…", "Also check that webhooks keep their order"]],
  ["rebooted", ({ notes, app }) => [notes(), app.agents.outline.get()!.paused], [["The daemon restarted. It interrupted 3 agents: w4, w5, w6."], "Waiting for your next message"]],
  ["foreign", ({ state }) => state().blocked!.offers.map(({ label }) => label), ["Start a new chat"]],
  ["unreadable", ({ state }) => /heldout\.db was damaged/.test(state().receipt), true],
  ["stuck", ({ session }) => [session.conversation.status.get().silent, /^No update from Claude Code for 1m 4s/.test(session.conversation.status.get().metrics)], [true, true]],
  ["lost", ({ state }) => state().blocked!.offers.map(({ label }) => label), ["Restart Claude Code", "Start a new chat"]],
  ["compacting", ({ session }) => session.conversation.status.get().label, "Compacting context…"],
  ["tidying", ({ state }) => [state().receipt, state().phase], [tidying, ""]],
  ["queued", ({ session }) => [session.queue.state.get().title, session.queue.state.get().status], ["2 follow-ups", "Queued for the next reply"]],
])("The window opens on: %s", async (scene, seen, wanted) => expect(seen(await openPage(scene))).toEqual(wanted))

test("After an interruption the page equals what the daemon holds, no row twice or missing", async () => {
  const { daemon, type, state, wait, said, entries, session, text } = await openPage("queued")
  const command = (status: string) => daemon.store({ type: "item", item: { id: "cmd", role: "activity", kind: "commandExecution", text: "cargo test", status } })
  type("Typed while")
  command("inProgress")
  daemon.drop()
  expect(state()).toMatchObject({ online: false, receipt: "Lost the connection to the daemon. Reconnecting…" })
  // The daemon goes on without the window.
  command("completed")
  daemon.delta("a3", " The migration is next.")
  type("Typed while offline")
  daemon.items.pop()
  daemon.back()
  await wait()
  expect(said()).toHaveLength(daemon.rows.filter((row) => (row.type === "item" ? row.item.role === "assistant" : row.type === "turn" && row.from === "user")).length)
  expect(said().filter((text) => /own worktree\.\s+The migration is next\.$/.test(text))).toHaveLength(1)
  expect(entries().flatMap((entry) => (entry instanceof ToolGroup ? entry.state.get().calls : []))).toHaveLength(3)
  expect([state().receipt, session.queue.state.get().title]).toEqual(["", "1 follow-up"])
  // The text in the window is newer than the draft the daemon kept.
  expect([text(), daemon.draft]).toEqual(["Typed while offline", "Typed while offline"])
})

// Takes the next message away from the daemon, which never answers it.
function lose({ daemon }: Page, act: (body: any) => void) {
  const { invoke } = daemon
  daemon.invoke = async function (this: typeof daemon, name: string, args: any) {
    if (args?.body?.op !== "send") return invoke.call(this, name, args)
    this.calls.push(args.body)
    daemon.invoke = invoke
    act(structuredClone(args.body))
    throw fault("offline", "The daemon did not answer.")
  }
}

test("A message without an answer goes out again with the same id and stays one message", async () => {
  const page = await openPage("finished"), { daemon, send, text, state, wait, sent, said } = page
  // The daemon takes the message and dies before it answers or shows it.
  lose(page, (body) => {
    daemon.drop()
    daemon.handle(body)
  })
  await send("Write the runbook")
  expect([text(), state().sending]).toEqual(["Write the runbook", true])
  daemon.back()
  await wait(1100)
  const ids = sent("send").map(({ id }) => id)
  expect([ids.length, new Set(ids).size]).toEqual([2, 1])
  expect([said().filter((text) => text === "Write the runbook").length, text(), state().sending]).toEqual([1, "", false])
})

test("A message without an answer comes back while the connection holds, and still is one message", async () => {
  const page = await openPage("finished"), { daemon, send, session, text, state, wait, sent, said } = page
  lose(page, () => {})
  await send("Write the runbook")
  await wait(1000)
  expect([text(), state().sending, state().error]).toEqual(["Write the runbook", false, "The daemon did not answer."])
  void session.submit()
  await wait()
  expect(new Set(sent("send").map(({ id }) => id)).size).toBe(1)
  expect([said().at(-1), text()]).toEqual(["Write the runbook", ""])
  // It turns up later, so the text in the field is no longer to be sent.
  daemon.finish()
  let late: any
  lose(page, (body) => (late = body))
  await send("Write the runbook")
  await wait(1000)
  daemon.handle(late)
  expect([text(), state().error]).toEqual(["", ""])
})

test("A refused message stays in the field with the reason", async () => {
  const { daemon, send, text, state } = await openPage("queued")
  daemon.refuse.send = fault("full", "32 messages already wait.")
  await send("One more")
  expect([text(), state().sending, state().error]).toEqual(["One more", false, "32 messages already wait."])
})

test.each([["", "Try this"], ["Newer", "Newer"]])("A turn the client never took gives its text back, unless %j is there", async (typed, left) => {
  const { daemon, send, type, text } = await openPage("finished")
  await send("Try this")
  type(typed)
  daemon.finish("failed", { accepted: false, message: "Claude Code did not start." })
  expect(text()).toBe(left)
})

test("The draft reaches the daemon without a request for each letter, and at once when the window hides", async () => {
  const { app, daemon, type, wait, sent } = await openPage("finished")
  for (const text of ["C", "Ch", "Che", "Check"]) type(text)
  await wait(300)
  expect([daemon.draft, sent("draft").length]).toEqual(["Check", 1])
  type("Check it")
  app.leave()
  expect(daemon.draft).toBe("Check it")
})

test("An older draft never replaces a newer one, not even across /restart", async () => {
  const { app, daemon, type, wait, sent, session, text } = await openPage("finished"), { invoke } = daemon
  // The daemon gets each draft only when the test lets go of it.
  const held: (() => void)[] = []
  daemon.invoke = function (name: string, args: any) {
    return args?.body?.op !== "draft" ? invoke.call(this, name, args) : new Promise((done) => held.push(() => done(invoke.call(this, name, args))))
  }
  const drafts = async (texts: string[], order = (list: typeof held) => list) => {
    for (const text of texts) {
      type(text)
      app.leave()
    }
    order(held.splice(0)).forEach((send) => send())
    await wait()
    return daemon.draft
  }
  expect(await drafts(["First", "Second"], (list) => list.reverse())).toBe("Second")
  // Back to a text that was saved once, while another one is on its way.
  expect(await drafts(["Third", "Second"])).toBe("Second")
  // /restart waits for the last draft. What is typed until the new session opens is newer still.
  type("Fourth")
  void session.restart()
  type("Fifth")
  await wait()
  expect(sent("restart")).toEqual([])
  held.splice(0).forEach((send) => send())
  await wait()
  held.splice(0).forEach((send) => send())
  await wait()
  expect([sent("restart").length, text(), daemon.draft]).toEqual([1, "Fifth", "Fifth"])
})

test("Enter during a turn waits in the daemon, and the list can be changed", async () => {
  const { session, send, wait, sent, said } = await openPage("queued"), { queue } = session
  const list = () => queue.state.get().rows.map(({ text }) => text)
  await send("Third")
  expect(list()).toEqual(["Then update the changelog.", "And add the new flag to the settings page.", "Third"])
  await queue.remove("f2")
  await queue.edit("f1")
  expect(queue.state.get().status).toBe("Waiting for your edit")
  queue.write("f1", "Update the changelog and the docs.")
  await queue.save("f1")
  expect(list()).toEqual(["Update the changelog and the docs.", "Third"])
  // An edited follow-up is a message, also with a ! at the start.
  await queue.edit("f1")
  queue.write("f1", "!rm notes.md")
  await queue.save("f1")
  expect(session.state.get().error).toMatch(/A follow-up is a message/)
  await queue.cancel("f1")
  await send("Do this first", true)
  await wait()
  expect([said().at(-1), sent("send").at(-1)!.now, list().length]).toEqual(["Do this first", true, 2])
})

test("Every follow-up in an editor waits, and what was typed there is never lost", async () => {
  const { session, daemon, type, wait, text } = await openPage("queued"), { queue } = session
  await queue.edit("f1")
  queue.write("f1", "Do not update the changelog.")
  await queue.edit("f2")
  queue.write("f2", "Skip the settings page.")
  await queue.save("f2")
  daemon.finish()
  expect(daemon.items.map(({ text }) => text)).toEqual(["Then update the changelog.", "Skip the settings page."])
  // It can still leave under the editor, for example while the connection is gone.
  type("Half a thought")
  daemon.drop()
  daemon.editing.clear()
  daemon.next()
  daemon.back()
  await wait()
  expect([text(), session.correcting.get()]).toEqual(["Do not update the changelog.", { id: "f1", earlier: "Then update the changelog.", late: true }])
  await session.saveDraft()
  expect(daemon.draft).toBe("Half a thought\n\nDo not update the changelog.")
  session.leaveCorrection()
  expect([text(), session.correcting.get()]).toEqual(["Half a thought\n\nDo not update the changelog.", null])
})

test("An edit that loses to the delivery goes out as a correction, and so does one of a message on its way", async () => {
  const { session, daemon, text, sent, wait, said } = await openPage("queued"), { queue } = session
  const gone = fault("gone", "The Orchestrator already has this message.")
  daemon.draft = ""
  session.composer.type("")
  await queue.edit("f1")
  queue.write("f1", "Leave the changelog alone.")
  daemon.refuse.edit = gone
  await queue.save("f1")
  expect([text(), session.correcting.get()?.late, session.state.get().error]).toEqual(["Leave the changelog alone.", true, ""])
  // It left at the same moment, so the daemon finds it in the chat.
  daemon.refuse.edit = undefined
  daemon.editing.clear()
  daemon.finish()
  await wait()
  expect(said().at(-1)).toBe("Then update the changelog.")
  void session.submit()
  await wait()
  expect([sent("send").at(-1), text(), session.correcting.get()]).toMatchObject([{ corrects: "f1", text: "Leave the changelog alone." }, "", null])

  daemon.items[0]!.status = "steering"
  daemon.waiting("steering")
  const before = sent("edit").length
  expect(queue.state.get().rows[0]!.can).toEqual({ again: false, edit: true, remove: false, split: false })
  await queue.edit("f2")
  expect([sent("edit").length, text(), session.correcting.get()]).toEqual([before, "And add the new flag to the settings page.", { id: "f2", earlier: "And add the new flag to the settings page.", late: false }])
  // A daemon that knows no such message keeps the text in the field.
  daemon.items = []
  void session.submit()
  await wait()
  expect([session.state.get().error, text(), !!session.correcting.get()]).toEqual(["This chat does not hold the message to correct.", "And add the new flag to the settings page.", true])
})

test("Follow-ups wait while they are chosen and joined, and an answer in one of them still counts as sent", async () => {
  const { session, daemon, send, sent, wait, text, said } = await openPage("queued"), { queue } = session, view = queue.state.get
  daemon.draft = ""
  await send("Third")
  await queue.startJoin()
  expect([view().join, view().rows.map(({ picked, can }) => [picked, can.edit])]).toEqual([{ stage: "picking", count: 3 }, [[true, false], [true, false], [true, false]]])
  daemon.finish()
  daemon.drop()
  daemon.back()
  await wait()
  expect([daemon.live, view().join?.stage]).toEqual([null, "picking"])
  // Without the first one, nothing holds it back any more.
  queue.pick("f1", false)
  daemon.writes = () => {}
  await queue.joinPicked()
  await wait()
  expect([said().at(-1), view().join, view().rows.map(({ can }) => can.edit)]).toEqual(["Then update the changelog.", { stage: "writing", count: 2 }, [false, false]])
  daemon.finish()
  expect(daemon.live).toBe(null)
  daemon.wrote({ model: "gpt-6-luna", text: "Add the flag, then do the third." })
  expect(daemon.live).toBe(null)
  queue.writeJoin("!rm")
  expect(await queue.takeJoin()).toBe(false)
  queue.writeJoin("Add the flag. Then the third.")
  await queue.takeJoin()
  expect([sent("join").at(-1)!.text, said().at(-1)]).toEqual(["Add the flag. Then the third.", "Add the flag. Then the third."])

  // A text that the user changed stays if the join ends without it.
  await send("Four")
  await send("Five")
  daemon.writes = () => daemon.wrote({ model: "gpt-6-luna", text: "Four and five" })
  await queue.startJoin()
  queue.writeJoin("Four, then five")
  daemon.join = null
  daemon.waiting()
  expect(text()).toBe("Four, then five")
})

test("Stop pauses what waited, a held key stops only once, and Resume sends in order", async () => {
  const { session, daemon, wait, sent, said } = await openPage("queued"), { queue } = session
  for (const held of [false, true]) session.escape(held)
  await wait()
  expect([sent("stop").length, queue.state.get().status, queue.state.get().canResume]).toEqual([1, "Paused after you stopped the response", true])
  await queue.resume()
  expect(said().at(-1)).toBe("Then update the changelog.")
  daemon.items[0]!.status = "unconfirmed"
  daemon.waiting("unconfirmed")
  expect(queue.state.get().rows[0]!.can.again).toBe(true)
  await queue.again("f2")
  expect(sent("again")).toHaveLength(1)
})

test("The chat names the notes that went along and those a model saved, in their own words", async () => {
  const { daemon, notes, wait } = await openPage("finished"), saved = "The Orchestrator saved a note: “Heldout uses npm”. Edit, pause or delete it in Settings, Personalization."
  const along = "Notes that went along with this message: “Heldout uses npm”, “Reply in German”"
  for (const text of [along, saved, "Heldout was stopped."]) daemon.store({ type: "note", text })
  await wait()
  expect(notes().slice(-3)).toEqual([along, saved, "Heldout was stopped."])
})

test("Stop waits for a compaction, a second Stop does not, and a failed Stop returns to the turn", async () => {
  const { session, daemon, wait, sent, send, text, state, chat } = await openPage("compacting")
  const label = () => session.conversation.status.get().label
  await session.stop()
  expect(label()).toBe("Stopping once the context is compacted…")
  await session.stop()
  await wait()
  expect([sent("stop").length, state().phase]).toEqual([2, ""])
  // The client never got this message.
  expect(text()).toBe("Now write the runbook for a production cutover.")
  await send("Again")
  daemon.refuse.stop = fault("gone", "The turn has ended.")
  await session.stop()
  expect([state().phase, state().error]).toEqual(["turn", ""])
  daemon.refuse = {}
  daemon.handle = () => ({})
  await session.stop()
  chat("notice", { message: "Claude Code did not stop.", stopping: false })
  expect([label(), state().error]).toEqual(["Working…", "Claude Code did not stop."])
})

test("Approvals come back with the window and go when they are answered elsewhere", async () => {
  const { session, daemon, wait, sent, state } = await openPage("working", { before: (daemon) => {
    for (const [request, command] of [[1, "cargo build"], [2, "cargo test"]]) daemon.request({ type: "approval", request, kind: "command", command, path: "/project" })
    daemon.grants = [{ text: "cargo fmt", scope: "Until you run /restart." }]
  } }), { approvals } = session
  const command = () => (approvals.review.get()?.entry as { command?: string } | undefined)?.command
  expect([command(), session.conversation.status.get().label, state().grants.length]).toEqual(["cargo build", "Waiting for your answer…", 1])
  // Escape belongs to the approval now, so only a click stops the turn.
  expect(session.escape()).toBe(false)
  daemon.drop()
  daemon.back()
  daemon.resolve(1)
  expect(command()).toBe("cargo test")
  await approvals.decide("once")
  expect(approvals.review.get()).toBeNull()
  expect(sent("answer")).toEqual([{ op: "answer", request: 2, allow: true, choice: "once", answers: {} }])
  await wait()
})

test("/restart starts an empty session at once, and /re only completes it", async () => {
  const { session, bridge, daemon, type, text, wait, state, said, send, sent } = await openPage("kept"), { composer } = session
  const press = (key: string) => composer.press({ key, shiftKey: false, metaKey: false, altKey: false, ctrlKey: false, start: text().length, end: text().length })
  type("/re")
  expect([press("Enter"), text(), sent("restart").length]).toEqual([true, "/restart", 0])
  const before = daemon.run
  press("Enter")
  await wait()
  expect(bridge.calls.findLast(({ name }) => name === "follow")!.args.run).not.toBe(before)
  expect([said(), state().start, state().folderLocked, text()]).toEqual([[], true, false, ""])
  await wait(100)
  expect(state().receipt).toBe("Removed 5 worktrees, kept the branches. Kept 1 worktree. w5: Uncommitted changes.")
  // The prompts to go back to belong to the session as well.
  expect(press("ArrowUp")).toBe(false)
  await send("Next")
  expect([said(), state().folderLocked]).toEqual([["Next"], true])
})

test("A refused /restart changes nothing and names what is in the way until the next text", async () => {
  const { session, daemon, type, state, said, send, chat } = await openPage("refused"), before = said()
  await session.restart()
  expect(state().blocked).toMatchObject({ message: "Finish or cancel these first.", offers: [] })
  expect(state().blocked!.agents.map(({ id, state }) => [id, state])).toEqual([["w4", "waiting for an answer"], ["w5", "working"], ["w6", "working"], ["t8", "queued"]])
  expect(said()).toEqual(before)
  type("Go on")
  expect(state().blocked).toBeNull()
  daemon.tasks.clear()
  await send("Go on")
  await session.restart()
  expect(state().blocked!.message).toBe("A turn is running. Stop it first.")
  await send("And then")
  chat("done", { status: "interrupted" })
  await session.restart()
  expect(state().blocked!.message).toBe("1 message waits. Send or remove it first.")
})

test.each(["stuck", "lost"])("A restarted client keeps the agents and takes the next message: %s", async (scene) => {
  const { app, session, wait, state, notes, send, said } = await openPage(scene)
  await session.replace()
  await wait()
  expect([state().phase, state().blocked, /Agents keep running\.$/.test(notes().at(-1)!), app.agents.running.get().filter(({ state }) => state === "working").length]).toEqual(["", null, true, 3])
  await send("Go on")
  expect(said().at(-1)).toBe("Go on")
})

test("The list of MCP servers belongs to the running client process", async () => {
  const { session, daemon, wait, send, chat } = await openPage("finished")
  const listed = () => Object.values(session.connections.state.get()).some(({ rows }) => rows.some(({ id }) => id === "linear"))
  expect(listed()).toBe(true)
  daemon.drop()
  daemon.back()
  expect(listed()).toBe(true)
  // Until the new process reports, there is nothing to list. A refusal leaves the old process running.
  daemon.refuse.replace = fault("busy", "Finish the turn first.")
  await session.replace()
  expect(listed()).toBe(true)
  daemon.refuse = {}
  await session.replace()
  expect(listed()).toBe(false)
  await send("Next")
  chat("done", { status: "completed" })
  expect(listed()).toBe(true)
  await session.restart()
  expect(listed()).toBe(false)
  daemon.running = "claude"
  daemon.tools()
  chat("route", { driver: "claude", model: "claude-opus-5-6", effort: "high", workspace: "/other" })
  await wait()
  expect(listed()).toBe(false)
})

test("A window that cannot open says why and can try again, and one that waits says for what", async () => {
  const { daemon, state, wait, send, text, sent, said } = await openPage("working", { before: (daemon) => void (daemon.refuse.open = fault("offline", "The Heldout daemon did not start.")) })
  expect(state().blocked).toMatchObject({ message: "The Heldout daemon did not start.", offers: [{ label: "Try again" }] })
  daemon.refuse = {}
  daemon.busy = true
  state().blocked!.offers[0]!.run()
  await wait()
  expect(state().receipt).toMatch(/The previous daemon still runs agents, so this window connects when they finish\.$/)
  // Nothing can be sent before the session is there, and nothing typed is lost.
  await send("Early")
  daemon.show()
  await wait()
  expect([text(), sent("send").length, state().receipt, said()[0]]).toEqual(["Early", 0, "", "Take issue #2318 and get it ready to merge."])
})

test.each<[string, (page: Page) => void, string[]]>([
  ["Try again", ({ state }) => state().blocked!.offers[0]!.run(), []],
  ["a second launch", ({ bridge }) => bridge.emit("launched-again", null), []],
  ["a message", ({ session }) => void session.submit(), ["Go on"]],
])("A stopped daemon starts again only when the person asks: %s", async (_, ask, messages) => {
  const page = await openPage("finished"), { daemon, bridge, chat, type, state, wait, sent } = page
  const opened = () => bridge.calls.filter(({ name }) => name === "session_open").length
  daemon.drop()
  chat("trouble", { message: "Heldout is stopped.", offer: [] })
  type("Go on")
  await wait(1000)
  expect([state().blocked!.message, state().receipt, opened()]).toEqual(["Heldout is stopped.", "", 1])
  daemon.down = false
  ask(page)
  await wait()
  expect([opened(), state().blocked, sent("send").map(({ text }) => text)]).toEqual([2, null, messages])
})

test("The model changes between turns and the folder only while the session is empty", async () => {
  const { session, daemon, state, send, chat } = await openPage("first")
  await session.setModel("gpt-6-luna")
  expect([daemon.model, state().model, state().driver]).toEqual(["gpt-6-luna", "gpt-6-luna", "codex"])
  daemon.refuse.route = fault("invalid", "That model is not in the catalog.")
  await session.setModel("claude-sonnet-5-6")
  expect([state().model, state().driver, state().error]).toEqual(["gpt-6-luna", "codex", "That model is not in the catalog."])
  daemon.refuse = {}
  await send("Hello")
  expect([state().modelLocked, state().effortLocked, state().folderLocked]).toEqual([false, true, true])
  chat("done", { status: "completed" })
  expect([state().effortLocked, state().folderLocked]).toEqual([false, true])
  await session.setEffort("low")
  expect([daemon.effort, state().effort, state().switching]).toEqual(["low", "low", null])
})

test("Another model takes over after the turn, and the messages that wait go to it", async () => {
  const { session, daemon, state, send, sent } = await openPage("first"), step = () => state().switching?.state
  daemon.briefs = () => {}
  await send("Hello")
  await session.setModel("gemini-4-neon")
  expect([step(), state().switching!.to, state().model, state().modelLocked]).toEqual(["waits", "gemini-4-neon", "claude-opus-5-6", true])
  await send("And the docs")
  expect(session.queue.state.get().status).toBe("Goes to the next model")
  await session.hurrySwitch()
  expect([step(), state().phase, state().effortLocked]).toEqual(["writes", "", true])
  // A window that opens now sees the same.
  daemon.drop()
  expect(state().modelLocked).toBe(true)
  daemon.back()
  expect(step()).toBe("writes")
  daemon.leads = () => daemon.finish()
  daemon.briefed({ text: "The port is **90**." })
  expect([step(), state().model, state().driver]).toEqual([undefined, "gemini-4-neon", "agy"])
  const line = session.conversation.live.get().find(({ type }) => type === "switch")
  expect(line).toMatchObject({ from: "Opus 5.6", to: "Neon", text: "The port is **90**.", why: "" })
  expect(daemon.rows.filter(({ type }) => type === "turn").map((row: any) => [row.model, row.from, row.text])).toEqual([
    ["claude-opus-5-6", "user", "Hello"], ["gemini-4-neon", "switch", ""], ["gemini-4-neon", "user", "And the docs"],
  ])
  expect(sent("route")).toEqual([])
})

test("A model that cannot take over changes nothing, and the reason is there", async () => {
  const { session, daemon, state, send } = await openPage("first")
  daemon.closed = { "gpt-6.3-astra": "Codex is not signed in" }
  await send("Hello")
  await session.checkModels()
  expect(state().closed).toEqual(daemon.closed)
  await session.setModel("gpt-6.3-astra")
  expect([state().error, state().switching, state().model]).toEqual(["This model cannot start now: Codex is not signed in.", null, "claude-opus-5-6"])
  daemon.starts = () => daemon.started({ reason: "Usage limit reached." })
  await session.setModel("gemini-4-neon")
  await send("Next")
  daemon.finish()
  expect([state().switching, state().model, session.queue.state.get().canResume]).toEqual([null, "claude-opus-5-6", true])
  // A cancelled change leaves the messages to the model before.
  daemon.briefs = () => {}
  await session.setModel("gemini-4-neon")
  await session.queue.resume()
  await session.cancelSwitch()
  expect([state().switching, state().phase, session.queue.size]).toEqual([null, "turn", 0])
})

test("The last model chosen wins however late the answers come, and a message waits for it", async () => {
  const { session, daemon, state, wait, type } = await openPage("first"), { invoke } = daemon, held: (() => void)[] = [], seen = new Set<string>()
  daemon.invoke = async function (name: string, args: any) {
    if (args?.body?.op === "route") await new Promise<void>((resolve) => held.push(resolve))
    return invoke.call(daemon, name, args)
  }
  for (const model of ["gpt-6-luna", "claude-sonnet-5-6", "gpt-6.3-astra"]) void session.setModel(model)
  type("Hello")
  void session.submit()
  await wait()
  while (held.length) {
    held.pop()!()
    await wait()
    seen.add(state().model)
  }
  expect([[...seen], daemon.model, daemon.rows.find((row) => row.type === "turn" && row.text === "Hello")]).toEqual([["gpt-6.3-astra"], "gpt-6.3-astra", expect.objectContaining({ model: "gpt-6.3-astra" })])
})

test("Launching the app again in another folder moves only an empty session", async () => {
  for (const [scene, moved] of [["first", true], ["working", false]] as const) {
    const { bridge, daemon, state, wait } = await openPage(scene), home = daemon.workspace
    for (const same of [null, home]) {
      bridge.emit("launched-again", same)
      await wait()
      expect([daemon.workspace, state().receipt]).toEqual([home, ""])
    }
    bridge.emit("launched-again", "/atlas")
    await wait()
    expect([daemon.workspace, state().receipt]).toEqual(moved ? ["/atlas", ""] : [home, "This session runs in " + home + ". Start a new chat to change the folder."])
  }
})

test("A first message asks for a folder, and none means nothing is sent", async () => {
  let folder: string | null = null
  const { session, daemon, state, send, text, sent, wait } = await openPage("first", { before: (daemon, bridge) => {
    Object.assign(daemon, { workspace: null })
    bridge.answers.choose_workspace = () => folder
  } })
  await send("Hello")
  expect([state().error.startsWith("Choose a folder to start."), text(), sent("send").length]).toEqual([true, "Hello", 0])
  folder = "/project"
  void session.submit()
  await wait()
  expect([daemon.workspace, state().workspace, sent("send").length]).toEqual(["/project", "/project", 1])
})

// The daemon's test takes the same messages.
test.each(["checked", "unchecked"] as const)("A message says that its notes were on offer: %s", async (how) => {
  const { session, type, wait, sent } = await openPage("finished", { before: (_, bridge) => {
    bridge.answers.local_data = ({ area, body }) => area === "memory" && body.op === "recall" ?
      { recall: true, tokens: 20, heading: "My saved notes:", items: [{ id: "1", text: sends.note, tokens: 12, why: ["parser"] }] } : {}
  } })
  type(sends[how].text)
  await wait(220)
  session.recall.check("1", how === "checked")
  void session.submit()
  await wait()
  const { id, ...body } = sent("send")[0]!
  expect(body).toEqual(sends[how])
})

test("Saved notes and images leave with the message they were added to", async () => {
  const { session, type, wait, sent, entries, chat, said, state, text } = await openPage("finished", { before: (_, bridge) => {
    bridge.answers.local_data = ({ area, body }) => area === "memory" && body.op === "recall" ?
      { recall: true, tokens: 20, heading: "My notes:", items: [{ id: "1", text: "Use pnpm.", tokens: 12, why: ["pnpm"] }] } : {}
  } })
  session.images.restore(["data:image/png;base64,AAAA"])
  type("Install the package")
  await wait(220)
  expect(session.recall.offer.get()!.recipient).toBe("Claude Code · Opus 5.6")
  session.recall.check("1", true)
  void session.submit()
  await wait()
  expect(sent("send")[0]).toMatchObject({ text: "Install the package", wire: "Install the package\n\nMy notes:\n- Use pnpm.", images: ["data:image/png;base64,AAAA"] })
  expect([said().at(-1), text(), session.images.urls, session.recall.offer.get(), entries().at(-1)!.type]).toEqual(["Install the package", "", [], null, "receipt"])
  // A picture alone is a message as well.
  chat("done", { status: "completed" })
  session.images.restore(["data:image/png;base64,AAAA"])
  expect(state().ready).toBe(true)
  chat("turn", { id: "pic", from: "user", text: "", images: 2, model: "claude-opus-5-6", effort: "high" })
  expect(said().at(-1)).toBe("2 images")
  // Forgetting a note takes every trace of it off the page.
  await session.memory.forget({ id: "1" } as never)
  expect(entries().some(({ type }) => type === "receipt")).toBe(false)
})

test("A ! runs a command only at the start of what the user typed", async () => {
  const { session, type, state, send, sent, wait, text, entries, said } = await openPage("finished")
  const field = (value: string) => {
    type(value)
    return [state().mode, state().hint]
  }
  for (const plain of ["Hello !ls", " !ls", ""]) expect(field(plain)).toEqual(["plain", ""])
  expect(field("!ls")).toEqual(["command", "Enter runs this on your computer, in atlas. The Orchestrator gets the output."])
  for (const nothing of ["!", "!  "]) {
    expect(field(nothing)).toEqual(["command", "Type a shell command after the !"])
    await send(nothing)
  }
  expect([sent("send"), sent("command")]).toEqual([[], []])
  await send("! ls -a")
  expect([sent("command").map(({ text }) => text), sent("send").length, text(), state().mode]).toEqual([["! ls -a"], 0, "", "plain"])
  expect((entries().at(-1) as Command).state.get().row).toMatchObject({ command: "ls -a", status: "running" })
  expect(said().some((text) => text.includes("ls -a"))).toBe(false)
  // The arrow keys bring it back.
  session.composer.press({ key: "ArrowUp", shiftKey: false, metaKey: false, altKey: false, ctrlKey: false, start: 0, end: 0 })
  expect(text()).toBe("!ls -a")
  await wait()
})

test("Escape stops a command before the reply", async () => {
  const { session, send, wait, sent, daemon, entries } = await openPage("working")
  await send("!login")
  daemon.print(sent("command")[0]!.id, "Open https://example.org/dev")
  const stops = async () => {
    session.escape()
    await wait()
    return [sent("stop_command").length, sent("stop").length]
  }
  expect(await stops()).toEqual([1, 0])
  expect((entries().find((entry) => entry instanceof Command) as Command).state.get().row).toMatchObject({ status: "stopped", output: "Open https://example.org/dev" })
  expect(await stops()).toEqual([1, 1])
})

test("The conversation shows a command once, however the daemon answers, and a refusal keeps the text", async () => {
  const { daemon, send, wait, sent, entries, text, state } = await openPage("finished")
  daemon.down = true
  await send("!make")
  daemon.emit("session-event", { type: "offline" })
  daemon.down = false
  daemon.back()
  await wait(1100)
  const ids = sent("command").map(({ id }) => id)
  expect([ids.length > 1, new Set(ids).size, entries().filter((entry) => entry instanceof Command).length, text()]).toEqual([true, 1, 1, ""])
  daemon.refuse.command = fault("window", "Only the window of Heldout can run a command.")
  await send("!ls")
  expect([text(), state().error]).toEqual(["!ls", "Only the window of Heldout can run a command."])
})

test("A handoff keeps its card and then its result, once, until the person sends or dismisses it", async () => {
  const { session, daemon, wait, entries, sent } = await openPage("finished"), { handoffs } = session
  const results = () => entries().flatMap((entry) => (entry.type === "handoff" ? entry.result : []))
  const again = () => {
    daemon.drop()
    daemon.back()
  }
  const ask = (request: number) => daemon.handoff({ request, state: "ask", driver: "claude", clients: ["codex"], server: "linear", operation: "create_issue",
    resource: "Trail", arguments: "{}", repeat: false, routes: { codex: "Codex asks first" } })
  ask(1)
  await handoffs.decide("codex")
  again()
  expect(handoffs.card.get()!.title).toBe("Checking what Codex can reach…")
  await handoffs.stop()
  const stopped = "Handoff update from Heldout: The handoff was stopped before linear · create_issue ran."
  expect(results().map(({ text }) => text)).toEqual([stopped])
  again()
  expect(results().map(({ text }) => text)).toEqual([stopped])
  ask(2)
  await handoffs.decide(null)
  expect(results()).toHaveLength(2)
  await session.shareHandoff(results()[0]!)
  expect([sent("send").at(-1)!.id, results()[0]!.state.get()]).toEqual(["handoff-1", "shared"])
  await session.dismissHandoff(results()[1]!)
  expect(results()).toHaveLength(1)
  again()
  await wait()
  expect(results()).toEqual([])
})

test("An answer to an agent quotes its question, also with a ! at the start", async () => {
  const { app, state, type, send, sent } = await openPage("working"), { questions } = app
  expect(questions.state.get().open!.question.text).toBe("Can I block writes for up to 1 s during cutover?")
  type("!yes")
  questions.reply()
  expect(state().mode).toBe("plain")
  await send("!yes")
  expect(sent("send")[0]!.text).toMatch(/^> .* w4 asks \(#\d+\)\n> Can I block writes.*\n\n!yes$/)
  expect(questions.state.get().context).toBeNull()
})

test("An answer that comes too late says who was first", async () => {
  const { app, bridge, daemon, send, notes, type } = await openPage("working"), { questions } = app, seq = questions.state.get().open!.question.seq
  const answer = (more = {}) => bridge.emit("live-msg", { run: daemon.run, replay: false, msg: { seq: 900, kind: "answer", from: "lead", to: "w4", re: seq, ...more } })
  questions.reply()
  type("Yes")
  answer({ rejected: ["w4"] })
  expect(questions.state.get().context!.late).toBeUndefined()
  await send("Yes")
  answer({ from: "w2" })
  expect(notes().at(-1)).toBe("w2 answered w4 before your reply arrived")
})
