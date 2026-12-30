import { expect, test } from "vitest"
import { refuse, type Options } from "../src/preview/screens/made"
import type { Log } from "@app/state/screens"
import { enter } from "./screen"

// Typing looks for the events only after a pause.
const pause = 280

const inside = async (list: Log, options?: Options) => {
  const page = await enter(options), { act, one, screens, sleep, texts } = page
  act(() => screens.open("history", { list }))
  await sleep(30)
  // The first list is asked for once the screen is drawn.
  await sleep(30)
  return {
    ...page,
    says: () => texts(".found [role=status]")[0],
    // What each event on the page is about, without those that say the same.
    events: () => [...new Set(texts(".event-what"))],
    search: (text: string) => {
      act(() => one("[role=searchbox]").focus())
      page.write(text)
    },
  }
}

test("The event log finds words after a pause or at once with Enter, and a kind narrows it", async () => {
  const { choose, click, events, press, says, search, sleep, layers, one } = await inside("events")
  expect(says()).toBe("40 events")
  search("w1 apply_patch")
  expect(says()).toBe("40 events")
  await sleep(pause)
  expect([says(), events()]).toEqual(["4 events", ["tool.startedapply_patch", "tool.finishedapply_patchsucceeded"]])
  search("failed bash")
  press("Enter")
  await sleep(0)
  expect(says()).toBe("No matching events.")
  // The first step back empties the field, the second one leaves the page.
  press("Escape")
  expect([one("[role=searchbox]").getAttribute("value"), layers()]).toEqual(["", ["History"]])
  click("All kinds, Kind of event")
  await sleep(30)
  await choose("Approvals")
  await sleep(pause)
  expect([says(), events()]).toEqual(["2 events", ["approval.requestedBash", "approval.resolvedBashsucceeded"]])
  press("Escape")
  await sleep(30)
  expect(layers()).toEqual([])
})

test("The event log loads more, says how much it exported, and deletes only after a yes", async () => {
  const { click, events, question, says, sleep } = await inside("events"), press = async (name: string) => {
    click(name)
    await sleep(30)
  }
  await press("Load more")
  const all = Number(says()?.split(" ")[0])
  expect(all).toBeGreaterThan(40)
  await press("Export")
  expect(says()).toBe(`Exported ${all} events.`)
  await press("Delete…")
  expect(question()[0]).toBe("Delete the events of this project?")
  await press("Delete events")
  expect([says(), events()]).toEqual(["No events yet.", []])
})

test("The failure history counts by model, the most first", async () => {
  const { texts } = await inside("failures")
  expect(texts(".group").map((text) => text.replaceAll(/\w{3} \d{1,2}, \d{4}, [\d:]+\s[AP]M/g, "DAY"))).toEqual([
    "AgentsMistakes of the agents in the last 14 days. The Orchestrator reads them before it chooses a model.Luna 64Sonnet 5.62Astra 6.31",
    "OrchestratorTasks that it described badly in the last 14 days. They do not count against the agent.Opus 5.61",
    "HeldoutFailures of the app itself.stream unexpected_eofDAY · Codex3 timeslaunch timeoutDAY · Claude Code",
  ])
})

test.each([
  ["events", "local_data", "The daemon does not answer."], ["failures", "recent_failures", "Could not load the local history."],
] as const)("Without an answer the %s say why and can be loaded again", async (list, command, reason) => {
  let silent = true
  const answer = refuse("The daemon does not answer."), { click, sleep, texts } = await inside(list, { empty: true, answers: { [command]: () => (silent ? answer() : []) } })
  expect(texts(".screen [role=alert]")).toEqual([reason + "Try again"])
  silent = false
  click("Try again")
  await sleep(30)
  expect(texts(".screen [role=alert]")).toEqual([])
})

test("Earlier chats have their first message, folder and time, and one opens to be read and leads back", async () => {
  const { all, app, click, focused, host, layers, one, press, sleep, texts } = await inside("chats"), { calls } = host, asked = () => calls.filter(({ op }) => op === "chats").length
  const rows = texts(".earlier-chat"), title = "The nightly export of all invoices has not finished since Tuesday. Find out why and fix it."
  expect(rows).toHaveLength(6)
  expect(rows.find((row) => row.startsWith(title))).toMatch(/web-dashboard · [A-Z][a-z]{2} \d{1,2}$/)
  // The open one is not among them.
  expect(rows.some((row) => row.startsWith(app.chats.list.get()?.find((chat) => chat.closed_ms === null)?.title ?? "-"))).toBe(false)
  const chat = all(".earlier-chat").find(({ textContent }) => textContent.startsWith(title))
  if (!chat) throw new Error("The chat is not in the list")
  click(chat.textContent)
  await sleep(30)
  expect([layers(), texts(".chat h1"), focused()]).toEqual([[], [title], "Back to the open chat"])
  press("Escape")
  await sleep(30)
  expect([layers(), document.activeElement]).toEqual([[], one("textarea")])
  // It asks again whenever it opens. StrictMode does so twice.
  const before = asked()
  press(",", { ctrlKey: true })
  await sleep(30)
  click("History")
  await sleep(30)
  click("Earlier chats")
  await sleep(30)
  expect(asked()).toBeGreaterThan(before)
})

test("A file that covers the chat makes room for an earlier one, and the focus is there", async () => {
  const { act, app, click, focused, layers, screens, sleep, texts } = await enter()
  await act(() => app.viewer.open({ path: "docs/queue.md" }, true))
  act(() => screens.open("history", { list: "chats" }))
  await sleep(60)
  click(texts(".earlier-chat")[0] ?? "")
  await sleep(30)
  expect([layers(), focused()]).toEqual([[], "Back to the open chat"])
})

test("Without earlier chats the list says so, and without an answer it says why and asks again", async () => {
  const none = await inside("chats", { empty: true })
  expect([none.texts(".screen .none"), none.all(".earlier-chat")]).toEqual([["No earlier chats."], []])
  const { app, click, focused, host, sleep, texts } = none
  host.refuse["chats"] = { message: "The daemon does not answer." }
  await none.act(() => app.chats.refresh())
  expect([texts(".screen [role=alert]"), texts(".screen .none")]).toEqual([["The daemon does not answer.Try again"], []])
  host.refuse = {}
  click("Try again")
  await sleep(30)
  expect([texts(".screen [role=alert]"), texts(".screen .none"), focused()]).toEqual([[], ["No earlier chats."], "History"])
})
