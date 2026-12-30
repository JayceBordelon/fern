import { act, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { expect, test, vi } from "vitest"
import { Store } from "@app/state/store"
import { read } from "../src/preview/address"
import { Preview } from "../src/preview/Preview"
import { begin } from "../src/preview/session"

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

test.each([
  ["run", "working"], ["question", "needs you"], ["failed", "failed"], ["returned", "sent back"], ["many", "working"], ["finished"], ["plain"], ["new"],
])("The address %s opens its chat in the window of the app, in the state that it is there for", async (address, ...states) => {
  const wrong = vi.spyOn(console, "error"), place = document.body.appendChild(document.createElement("div")), root = createRoot(place)
  const appearance = new Store<"dark" | "light">("dark"), session = begin(read(`#/${address}?pause`), appearance)
  act(() => root.render(<StrictMode><Preview first={session} appearance={appearance} /></StrictMode>))
  await act(() => new Promise((done) => setTimeout(done, 50)))
  expect([all(".window textarea").length, all(".said").length > 0]).toEqual([1, address !== "new"])
  expect(all(".agents .state").map(({ textContent }) => textContent)).toEqual(expect.arrayContaining(states))
  expect(all(".agents")).toHaveLength(states.length)
  expect(wrong).not.toHaveBeenCalled()
  act(() => root.unmount())
  place.remove()
})
