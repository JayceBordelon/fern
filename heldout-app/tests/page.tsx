// The window with a chat that a test plays by hand. Its time moves only when the test says so.
import { act, StrictMode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, vi } from "vitest"
import type { Appearance } from "@app/state/settings"
import { Store } from "@app/state/store"
import { fresh } from "../src/preview/chats/fresh"
import { Job } from "../src/preview/job"
import { Playback } from "../src/preview/playback"
import { App } from "../src/state/app"
import { Window } from "../src/window/Window"

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
// Nothing has a size here, but how many rows show depends on the height of the window.
let height = 0
vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
  return this.matches("main") ? height : 0
})

let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
})

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

function one(selector: string) {
  const [found] = all(selector)
  if (!found) throw new Error("Not on the page: " + selector)
  return found
}

const send = (event: Event) => act(() => void (document.activeElement ?? document.body).dispatchEvent(event))

export function open({ tall = 900 } = {}) {
  height = tall
  const playback = new Playback(), start = (id: string, title: string, project = "payments-api") => new Job(id, { title, project }, playback)
  const job = start("first", "Move the queue"), other = start("second", "Fix the export", "web-dashboard")
  let made = 0
  const empty = (project: string) => fresh(playback, "new-" + ++made, project, (chat) => app.keep(chat))
  const app: App = new App([job.chat, other.chat], job.chat, empty, new Store<Appearance>("light"))
  document.body.innerHTML = "<div></div>"
  root = createRoot(one("div"))
  act(() => root?.render(<StrictMode><Window app={app} /></StrictMode>))
  return {
    app, job, other, all, one, act,
    texts: (selector: string) => all(selector).map(({ textContent }) => textContent),
    // Everything up to then happens at once.
    pass: (ms: number) => act(() => playback.jump(ms)),
    // What opens gets the focus a moment later.
    wait: () => act(() => new Promise((done) => setTimeout(done, 30))),
    press: (key: string, more: KeyboardEventInit = {}) => send(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })),
    // As in WebKit, where only a button with a `tabindex` takes the focus.
    click: (name: string) => {
      const button = all("button").find((node) => (node.getAttribute("aria-label") ?? node.textContent) === name)
      if (!button) throw new Error("No button is called " + name)
      act(() => {
        if (button.hasAttribute("tabindex")) button.focus()
        else if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        button.click()
      })
    },
    // React listens to the event, and asks the element itself for the text.
    write: (text: string) => {
      const field = document.activeElement
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) throw new Error("The focus is not in a field")
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, text)
      send(new Event("input", { bubbles: true }))
    },
  }
}
