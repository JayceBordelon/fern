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
