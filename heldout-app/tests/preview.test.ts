import { expect, test, vi } from "vitest"
import { all, visit } from "./screen"

test.each([
  ["run", "queued"], ["question", "needs you"], ["failed", "failed"], ["returned", "sent back"], ["many", "sent back"], ["finished"], ["plain"], ["new"],
])("The address %s opens its chat in the window of the app, in the state that it is there for", async (address, ...states) => {
  const wrong = vi.spyOn(console, "error"), { leave } = await visit(`#/${address}?pause`)
  expect([all(".window textarea").length, all(".said").length > 0]).toEqual([1, address !== "new"])
  expect(all(".agents .state").map(({ textContent }) => textContent)).toEqual(expect.arrayContaining(states))
  expect(all(".agents")).toHaveLength(states.length)
  expect(wrong).not.toHaveBeenCalled()
  leave()
})

test.each([
  ["25", "BackfillNeon · Waiting for an answer"], ["40", "Claim loopOpus 5.6 · Waiting on Load test"],
])("A window that opens at second %s of the job knows who only waits there", async (second, line) => {
  const { leave } = await visit(`#/run?t=${second}&pause`)
  expect(all(".agent[data-state=working]:not([data-works])").map(({ textContent }) => textContent)).toEqual([line])
  leave()
})
