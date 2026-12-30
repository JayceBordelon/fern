import { expect, test } from "vitest"
import { grow, waits, way } from "../src/lib/tree"
import type { AgentState } from "../src/lib/words"

const member = (key: string, state: AgentState, { parent = "lead", after = [] as string[], model = "", now = state === "working" ? "Testing" : "" } = {}) => ({ key, state, parent, after, model, now })

test("Every agent has a line below whoever started it, and two if it has a model, prints or waits between others", () => {
  const { branches, spots, lines } = grow("lead", [
    member("a", "working"), member("b", "queued", { after: ["a"] }), member("c", "queued", { after: ["b"] }), member("d", "finished", { parent: "a" }),
  ])
  expect(branches.map(({ key, below }) => ({ key, below: below.map((branch) => branch.key) }))).toEqual([{ key: "a", below: ["d"] }, { key: "b", below: [] }, { key: "c", below: [] }])
  expect([...spots.values()].map((spot) => [spot.key, spot.above, spot.lines])).toEqual([["lead", -1, 1], ["a", 0, 2], ["d", 2, 1], ["b", 3, 2], ["c", 5, 1]])
  expect(lines).toBe(6)
  expect(grow("lead", [member("a", "queued", { model: "Luna 6" }), member("b", "working", { now: "" })]).branches.map((branch) => branch.lines)).toEqual([2, 1])
})

test("Those who wait for a check share the last line, from which messages and connectors lead", () => {
  const members = [member("a", "working"), member("b", "queued", { after: ["c", "d"] }), member("c", "reported"), member("d", "reported")], { branches, checks, spots, lines } = grow("lead", members)
  expect([branches.map(({ key }) => key), checks.map(({ key }) => key), lines]).toEqual([["a", "b"], ["c", "d"], 4])
  expect(way(spots, ["d", "lead"])).toBe("M16.2 63L3.6 63L3.6 0")
  expect(waits(members, spots)).toEqual([{ key: "c d", from: [63], to: [45], place: 0 }])
})

test("A message follows the connectors from its sender to its receiver, and none goes to an agent that is not there", () => {
  const { spots } = grow("lead", [member("a", "working"), member("b", "finished", { parent: "a" }), member("c", "queued")])
  expect(way(spots, ["lead", "c"])).toBe("M3.6 0L3.6 63L16.2 63")
  expect(way(spots, ["b", "a"])).toBe("M37.8 45L25.2 45L25.2 18")
  expect(way(spots, ["lead", "nobody"])).toBe("")
})

test("A connector leads from all who are waited for to whoever waits, and no two lie on each other", () => {
  const members = [member("a", "working"), member("b", "queued", { after: ["a"] }), member("c", "queued", { after: ["a", "e"] }), member("d", "queued", { after: ["b"] }), member("e", "finished")]
  // From the last line of the one to the first line of the other. Nobody waits for whoever is finished.
  expect(waits(members, grow("lead", members).spots)).toEqual([{ key: "b", from: [63], to: [99], place: 1 }, { key: "a", from: [27], to: [45, 81], place: 0 }])
})
