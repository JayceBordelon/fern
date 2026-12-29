import { expect, test } from "vitest"
import { fit, grow, pick, way } from "../src/lib/tree"
import type { AgentState } from "../src/lib/words"

const member = (key: string, state: AgentState, parent = "lead") => ({ key, state, parent })
const keys = (members: readonly { key: string }[]) => members.map(({ key }) => key)

test("Whoever needs attention gets a row first, and one row stays free for everybody else", () => {
  const members = [member("a", "queued"), member("b", "finished"), member("c", "working"), member("d", "returned"), member("e", "failed"), member("f", "asks")]
  const all = pick(members, 6), some = pick(members, 4)
  expect([keys(all.shown), keys(all.rest)]).toEqual([["f", "e", "d", "c", "a"], ["b"]])
  expect([keys(some.shown), keys(some.rest)]).toEqual([["f", "e", "d"], ["a", "b", "c"]])
  expect(pick(members, 0)).toEqual({ shown: [], rest: members })
})

test("A row comes with whoever started it, also if that one is finished", () => {
  const members = [member("a", "finished"), member("b", "asks", "a"), member("c", "working")]
  expect(keys(pick(members, 3).shown)).toEqual(["a", "b", "c"])
  // There is no room for both, so the next one gets the row.
  expect(keys(pick(members, 2).shown)).toEqual(["c"])
})

test("At least half of the window stays for the conversation, and no more than six rows show", () => {
  expect([fit(2000, 100), fit(900, 169), fit(552, 169), fit(480, 169)]).toEqual([6, 6, 0, 0])
  const heights = Array.from({ length: 1000 }, (_, i) => 400 + i)
  expect(heights.filter((height) => fit(height, 100) && fit(height, 100) * 28 + 113 + 100 > height / 2)).toEqual([])
})

test("A message follows the lines between two rows, and none goes to a row that does not show", () => {
  const { branches, spots } = grow("lead", [member("a", "working"), member("b", "working", "a"), member("c", "working")])
  expect(branches.map(({ key, below }) => [key, keys(below)])).toEqual([["a", ["b"]], ["c", []]])
  expect(way(spots, ["lead", "c"])).toBe("M7.5 -2L7.5 64Q7.5 70 13.5 70L15.5 70")
  expect(way(spots, ["b", "a"])).toBe("M35.5 42L33.5 42Q27.5 42 27.5 36L27.5 26")
  expect(way(spots, ["lead", "nobody"])).toBe("")
})
