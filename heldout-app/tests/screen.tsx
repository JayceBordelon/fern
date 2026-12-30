// The window over the made-up answers of the preview. A chat stands still in it until the test does something.
import { act, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { onTestFinished, vi } from "vitest"
import type { Appearance } from "@app/state/settings"
import { Store } from "@app/state/store"
import { Window } from "@app/window/Window"
import { Preview } from "../src/preview/Preview"
import { prepare, type Options } from "../src/preview/screens/made"
import { starting } from "../src/preview/chats/all"
import { begin } from "../src/preview/session"

// It loads with the first screen, which would take one test longer than the others.
await import("@app/screens/Stage")
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
// happy-dom knows no fonts.
vi.stubGlobal("FontFace", class { load = () => Promise.resolve() })
Object.defineProperty(document, "fonts", { value: new Set() })

export const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

export function one(selector: string) {
  const [found] = all(selector)
  if (!found) throw new Error("Not on the page: " + selector)
  return found
}

const send = (event: Event) => act(() => void (document.activeElement ?? document.body).dispatchEvent(event))
const sleep = (ms: number) => act(() => new Promise((done) => setTimeout(done, ms)))

function row(name: string) {
  const found = all(".row").find((node) => node.querySelector(".row-text > :first-child")?.textContent === name)
  if (!found) throw new Error("No row is called " + name)
  return found
}

function place() {
  document.body.innerHTML = "<div></div>"
  return createRoot(one("div"))
}

export async function enter(options: Options = {}) {
  const session = begin(starting({ chat: options.first ? "new" : "plain", at: undefined, pause: false }), new Store<Appearance>("light"), prepare(options)), { app, playback } = session, root = place(), stop = playback.start()
  act(() => root.render(<StrictMode><Window app={app} /></StrictMode>))
  onTestFinished(() => {
    stop()
    act(() => root.unmount())
  })
  await sleep(60)
  return {
    ...session, screens: app.screens, all, one, act, sleep, row,
    texts: (selector: string) => all(selector).map(({ textContent }) => textContent),
    // Everything up to then happens at once.
    pass: (ms: number) => act(() => playback.jump(ms)),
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
    // What stands over the chat or beside it, from the bottom to the top.
    layers: () => all(".screen .chat").map((node) => (node.getAttribute("aria-label") ?? "") + (node.closest("[data-beside]") ? " beside" : "")),
    // What a row says under its name.
    note: (name: string) => row(name).querySelector(".row-text > .quiet")?.textContent ?? "",
    // The name of what has the focus.
    focused: () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
    control: (name: string) => {
      const found = row(name).querySelector<HTMLElement>("button, input")
      if (!found) throw new Error("Nothing to use in the row " + name)
      return found
    },
    choose: async (name: string) => {
      const item = all("[role^=menuitem]").find(({ textContent }) => textContent === name)
      if (!item) throw new Error("No entry is called " + name)
      act(() => item.click())
      await sleep(30)
    },
    question: () => all("[role=alertdialog] :is(h2, p, button)").map(({ textContent }) => textContent),
  }
}

// The preview at one of its addresses, once nothing moves in it any more.
export async function visit(address: string) {
  location.hash = address
  const root = place()
  act(() => root.render(<StrictMode><Preview appearance={new Store<Appearance>("dark")} /></StrictMode>))
  let before = ""
  for (let n = 0; n < 40 && before !== look(); n++) {
    before = look()
    // oxlint-disable-next-line no-await-in-loop -- It looks again after a while.
    await sleep(40)
  }
  return { shows: before, leave: () => act(() => root.unmount()) }
}

// The whole page, without the ids that React counts up.
const look = () => document.body.innerHTML.replaceAll(/_r_\w+_/g, "")
