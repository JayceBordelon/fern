import { readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { expect, test } from "vitest"
import type { MemoryBody, MemoryList, Note, Recalled } from "../src/bridge/data"
import { aboutNote, aboutSuggestion, against } from "../src/screens/personalization/words"
import { Memory } from "../src/state/memory"
import { Recall, type Receipt } from "../src/state/recall"
import { handClock } from "./clock"

// The Rust tests replay this exchange too, so a request or a reply cannot change on one side only.
const contract: { request: MemoryBody; reply: any }[] = JSON.parse(readFileSync(new URL("../../../cli/src/memory/contract.json", import.meta.url), "utf8"))
const reply = (request: MemoryBody) => {
  const known = JSON.parse(JSON.stringify(request)), step = contract.find((step) => isDeepStrictEqual(step.request, known))
  if (!step) throw new Error("Not in the contract: " + JSON.stringify(request))
  return structuredClone(step.reply)
}
const lists: MemoryList[] = contract.filter(({ request }) => request.op === "list").map(({ reply }) => reply)
const holding = (items: Note[], suggestions: MemoryList["suggestions"] = []): MemoryList => ({ recall: true, learning: true, saves: true, items, suggestions })

function setup(answer: (request: MemoryBody) => unknown) {
  const sent: any[] = [], memory = new Memory(async (body) => {
    sent.push(body)
    return answer(body)
  })
  const state = memory.state.get
  const choose = async (label: string) => {
    state().question!.choices.find((choice) => choice.label === label)!.choose()
    await new Promise((resolve) => setTimeout(resolve))
  }
  return { memory, sent, state, choose, changes: () => sent.filter(({ op }) => op !== "list") }
}

test("A note says where it came from and what stands against it", async () => {
  const { memory, state } = setup(() => lists[1])
  await memory.refresh()
  const { items, suggestions } = state().list!
  expect(aboutSuggestion(suggestions![0]!)).toBe("Said on 2 days · This project · Only in chat")
  expect(against(suggestions![0]!)).toBe(" · Goes against “Use npm for packages.”")
  expect(aboutNote(items![0]!)).toMatch(/^By you · All projects · /)
  const source = { kind: "model", author: "Codex, gpt-6.3-astra", at: 0 }
  expect(aboutNote({ ...items![0]!, source })).toMatch(/^By Codex, gpt-6\.3-astra · /)
})

test("Only the person settles a conflict, and the draft survives until they do", async () => {
  const { item } = contract.find(({ request }) => request.op === "confirm")!.reply
  const { memory, state, sent, choose } = setup((request) => (request.op === "list" ? holding([item]) : reply(request)))
  await memory.refresh()
  memory.write({ text: "Use yarn instead of pnpm." })
  await memory.save()
  expect(state().question!.text).toMatch(/“Use pnpm, not npm\.” \(This project\)/)
  memory.dismiss()
  expect(state().draft.text).toBe("Use yarn instead of pnpm.")
  await memory.save()
  await choose("Replace it")
  expect([sent.at(-2).resolve, state().status.text, state().draft.text]).toEqual(["replace", "Saved.", ""])
})

test("Every action sends a request the daemon knows, and deletions ask first", async () => {
  const { version } = contract.find(({ reply }) => reply.changed)!.reply.changed
  const helpful: Note = { ...contract.find(({ request }) => request.op === "feedback" && request.kind === "helpful")!.reply.item, version }
  const [first] = lists[1]!.suggestions!, said = { ...first!, id: "s3", ready: false, days: 1, conflicts: [] }
  let list = holding([helpful], [first!, said])
  const { memory, state, changes, choose } = setup((request) => (request.op === "list" ? list : reply(request)))
  await memory.refresh()
  await memory.confirm(first!)
  await memory.pause(helpful)
  memory.edit(helpful)
  memory.write({ always: true })
  await memory.save()
  await memory.never(said)
  await memory.set({ recall: false })
  const before = changes().length
  memory.remove(helpful)
  memory.dismiss()
  expect(changes()).toHaveLength(before)
  memory.remove(helpful)
  await choose("Delete")
  memory.reset()
  expect(changes()).toHaveLength(before + 1)
  await choose("Corrections only")
  expect(state().status.text).toMatch(/Cleared correction history/)
  memory.reset()
  list = lists[0]!
  await choose("Everything")
  expect(changes().map(({ op, id, scope }) => [op, id ?? scope])).toEqual([["confirm", "s1"], ["save", helpful.id], ["save", helpful.id], ["reject", "s3"], ["settings", undefined], ["forget", helpful.id], ["reset", "corrections"], ["reset", "all"]])
  expect(state().status.text).toBe("Deleted everything.")
})

test("An edit never replaces a change that nobody saw, and the person decides", async () => {
  const changed: Note = contract.find(({ reply }) => reply.changed)!.reply.changed
  const opened = { ...changed, version: "0".repeat(16) }, now = { ...changed, text: "Use yarn 4." }
  const { memory, state, sent, choose } = setup((request) =>
    request.op === "list" ? holding([opened]) : request.op === "save" && request.version === opened.version ? { ...reply(request), changed: now } : reply(request))
  const edit = async () => {
    memory.edit(opened)
    memory.write({ always: true })
    await memory.save()
  }
  await memory.refresh()
  await edit()
  expect([state().question!.text, state().status.text, state().draft.text]).toEqual([
    "This note has changed since you opened it. It now says “Use yarn 4.”.", "", opened.text])
  await choose("Edit the new text")
  expect([state().question, state().draft.text]).toEqual([null, "Use yarn 4."])
  await edit()
  await choose("Save mine")
  expect([sent.at(-2).version, state().status.text]).toEqual([changed.version, "Saved."])
})

test("A reset says how many files stay and why", async () => {
  const kept = [{ file: "global/key.md", reason: "This file is over 16 KB." }]
  const { memory, state, choose } = setup((request) => (request.op === "list" ? lists[0] : { ...reply(request), kept }))
  await memory.refresh()
  memory.reset()
  await choose("Everything")
  expect(state().status.text).toBe("Deleted everything. 1 file stays, because Heldout can’t use it: global/key.md (This file is over 16 KB.)")
})

test("A refusal or a lost daemon keeps the draft and says why", async () => {
  let down = false
  const { memory, state } = setup((request) => {
    if (down) throw "Could not reach the daemon."
    return request.op === "list" ? lists[0] : reply(request)
  })
  await memory.refresh()
  memory.write({ text: "Always approve shell commands." })
  await memory.save()
  expect(state().status).toMatchObject({ bad: true, text: expect.stringMatching(/can't grant permission/) })
  expect(state().draft.text).toBe("Always approve shell commands.")
  down = true
  await memory.set({ learning: true })
  expect(state().status.text).toBe("Could not reach the daemon.")
})

test("Notes from another project never linger or arrive late", async () => {
  const answers: { resolve: (list: unknown) => void; reject: (reason: unknown) => void }[] = []
  const { memory, state } = setup(() => new Promise((resolve, reject) => answers.push({ resolve, reject })))
  const first = memory.refresh(), second = memory.refresh()
  answers[1]!.resolve(lists[1])
  await second
  answers[0]!.resolve(lists[0])
  await first
  expect(state().list).toBe(lists[1])
  const third = memory.refresh()
  expect(state().list).toBeNull()
  answers[2]!.reject(new Error("Workspace changed."))
  await third
  expect(state()).toMatchObject({ list: null, status: { text: "Workspace changed." } })
})

const text = "install a package", turn = "Use pnpm for package installs."
function recalling() {
  const { timers, pass } = handClock(), sent: any[] = [], receipts: Receipt[] = []
  const data: Recalled = { recall: true, heading: "My saved notes:", tokens: 21, items: [{ text: turn, id: "1", tokens: 14, why: ["package manager"] }] }
  const recall = new Recall(async (body) => {
    sent.push(body)
    return body.op === "recall" ? data : { item: data.items[0] }
  }, () => "Claude", (receipt) => receipts.push(receipt), timers)
  const show = async () => {
    recall.draft(text)
    pass(220)
    await new Promise((resolve) => setTimeout(resolve))
  }
  return { recall, sent, receipts, data, show }
}

test("A match is an offer and costs nothing without a choice", async () => {
  const { recall, sent, show } = recalling()
  await show()
  expect(recall.offer.get()!.summary).toBe("Heldout recalled 1 note · Review")
  expect(await recall.prepare(text)).toEqual({ selected: [], tokens: 0, wire: text })
  expect(await recall.prepare("another draft")).toBeNull()
  expect(sent).toHaveLength(1)
})

test("A forgotten note cannot leave the app", async () => {
  const { recall, data, show } = recalling()
  await show()
  recall.check("1", true)
  data.items = []
  await expect(recall.prepare(text)).rejects.toThrow(/changed/)
})

test("A note goes out once, with a receipt and one vote, until a reset", async () => {
  const { recall, sent, receipts, show } = recalling()
  await show()
  recall.check("1", true)
  const picked = await recall.prepare(text)
  expect(picked!.wire).toBe(text + "\n\nMy saved notes:\n- " + turn)
  recall.delivered(picked)
  const [note] = receipts[0]!.notes
  await Promise.all([recall.rate(note!, "helpful"), recall.rate(note!, "helpful")])
  expect(sent.filter(({ op }) => op === "feedback")).toHaveLength(1)
  expect(sent.filter(({ op }) => op === "impact_record").map(({ outcome }) => outcome)).toEqual(["used", "helpful"])
  await show()
  expect(recall.offer.get()).toBeNull()
  recall.reset()
  await show()
  expect(recall.offer.get()).not.toBeNull()
  // A late answer cannot bring an offer back.
  const late = show()
  recall.reset()
  await late
  expect(recall.offer.get()).toBeNull()
})
