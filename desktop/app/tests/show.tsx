// The window with the scripted daemon. Its time moves only when the test waits.
import { afterEach, beforeEach, vi } from "vitest"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { Window } from "../src/window/Window"
import { openPage, type PageOptions } from "./page"

let root: Root | undefined
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  root?.unmount()
  root = undefined
  vi.useRealTimers()
})

export async function show(scene: string, options?: PageOptions) {
  document.body.innerHTML = "<div id=root></div>"
  const page = await openPage(scene, options)
  root = createRoot(document.getElementById("root")!)
  flushSync(() => root!.render(<Window app={page.app} />))
  await page.wait(100)
  const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
  const named = (node: HTMLElement) => node.getAttribute("aria-label") ?? node.textContent.trim()
  const button = (name: string | RegExp) => {
    const found = all("button").find((node) => (typeof name === "string" ? named(node) === name : name.test(named(node))))
    if (!found) throw new Error("No button " + name + " in " + all("button").map(named).join(" | "))
    return found
  }
  return {
    ...page, all, button, text: () => document.body.textContent,
    texts: (selector: string) => all(selector).map(({ textContent }) => textContent),
    async click(name: string | RegExp) {
      button(name).click()
      await page.wait(50)
    },
    async press(key: string, target: Element = document.querySelector("textarea")!, more: KeyboardEventInit = {}) {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more }))
      await page.wait(50)
    },
  }
}
