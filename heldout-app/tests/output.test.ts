import { expect, test, vi } from "vitest"
import type { CommandRow } from "@app/bridge/data"
import { Store } from "@app/state/store"
import { search } from "@app/screens/output/search"
import { enter } from "./screen"

const inside = async (row: Partial<CommandRow>, stop?: () => void) => {
  const page = await enter(), { act, screens, sleep } = page, command = new Store<{ row: CommandRow }>({ row: { type: "command", id: "c1", command: "pnpm test", status: "done", code: 0, output: "", ...row } })
  act(() => screens.open("output", stop ? { command, stop } : { command }))
  await sleep(30)
  return { ...page, command }
}

test("A search finds every case of a word, also across a link, and leaves the text as it is", () => {
  const text = "İ See https://example.com/a and SEE https://example.com/b", see = search(text, "see"), across = search(text, "e https")
  for (const { pieces } of [see, across, search(text, ""), search(text, "x".repeat(200))]) expect(pieces.map((piece) => piece.text).join("")).toBe(text)
  expect([see.found, across.found]).toEqual([2, 2])
  expect(see.pieces.filter(({ match }) => match !== undefined).map((piece) => piece.text)).toEqual(["See", "SEE"])
  expect(across.pieces.filter(({ match }) => match === 0)).toEqual([{ text: "e ", match: 0 }, { text: "https", href: "https://example.com/a", match: 0 }])
})

test("The search goes from match to match and around, and Escape empties it first", async () => {
  const { act, all, layers, one, press, write } = await inside({ output: "one\ntwo\nOne two\n" }), at = () => [one(".search-field [role=status]").textContent, all("mark").findIndex((node) => node.dataset["current"])]
  act(() => one("[role=searchbox]").focus())
  write("one")
  expect(at()).toEqual(["1 of 2", 0])
  press("Enter")
  expect(at()).toEqual(["2 of 2", 1])
  press("Enter")
  expect(at()).toEqual(["1 of 2", 0])
  press("Enter", { shiftKey: true })
  expect(at()).toEqual(["2 of 2", 1])
  write("three")
  expect(at()).toEqual(["None", -1])
  press("Escape")
  expect([all("mark"), layers()]).toEqual([[], ["Output of a command beside"]])
})

test("The output can be copied, and says how the command ended and what is missing", async () => {
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(), { click, sleep, texts } = await inside({ code: 1, output: "\u001B[31mfailed\u001B[0m\n", cut: 5000, file: "~/.heldout/runs/r1/output/c1.txt" })
  expect([texts(".outcome"), texts(".printout"), texts(".paper > .none")]).toEqual([["Exit code 1"], ["failed\n"], ["The first 5,000 characters are not shown. All of it is in ~/.heldout/runs/r1/output/c1.txt"]])
  click("Copy the output")
  await sleep(0)
  expect([copy.mock.calls, texts(".pane-line .bar-button")]).toEqual([[["failed\n"]], ["Copied"]])
})

test("A command that runs can be stopped", async () => {
  const stop = vi.fn<() => void>(), { act, all, click, command, texts } = await inside({ status: "running", code: null }, stop)
  expect(texts(".outcome, .paper > .none")).toEqual(["Running", "Nothing printed yet."])
  click("Stop")
  expect(stop).toHaveBeenCalledOnce()
  act(() => command.set({ row: { ...command.get().row, status: "stopped" } }))
  expect([texts(".outcome"), all(".pane-line button")]).toEqual([["Stopped"], []])
})
