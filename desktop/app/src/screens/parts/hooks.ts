import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import { useStore } from "../../state/use"
import type { App } from "../../state/app"
import { useApp } from "../../window/app"

function useMedia(query: string) {
  const [media] = useState(() => matchMedia(query))
  const [subscribe] = useState(() => (listener: () => void) => {
    media.addEventListener("change", listener)
    return () => media.removeEventListener("change", listener)
  })
  return useSyncExternalStore(subscribe, () => media.matches)
}

// Whether the window has room for something beside the chat.
export const useRoom = () => useMedia("(width >= 960px)")

// The chat stays in the window while something covers it, but nobody can reach what they do not see. The agents beside it stay,
// unless they are covered too.
export function useCovered(chat: boolean, agents: boolean) {
  const { chats } = useApp(), reading = useStore(chats.reading)
  useLayoutEffect(() => {
    const node = document.querySelector(".window > .panes:not(.screen)" + (agents ? "" : " > .chat"))
    // An earlier chat is another element.
    if (!node || !(chat || agents) || reading !== chats.reading.get()) return
    node.toggleAttribute("inert", true)
    return () => node.removeAttribute("inert")
  }, [chats, chat, agents, reading])
}

// To the message box, or to what stands in its place: the sign-in, or the way back from an earlier chat.
function focusFoot(app: App) {
  app.focusField()
  if (document.activeElement === document.body) document.querySelector<HTMLElement>(".sign-in, .earlier > button")?.focus({ focusVisible: false })
}

// What opens takes the focus, unless it opened by itself and `asked` is 0. Once it goes away with the focus in it, the focus is
// back where it was. By then the chat can be reached again.
export function useEntrance(node: RefObject<HTMLElement | null>, asked = 1) {
  const app = useApp(), [before] = useState(() => document.activeElement)
  useEffect(() => () => {
    if (document.activeElement !== document.body) return
    if (before instanceof HTMLElement && before.isConnected) before.focus()
    if (document.activeElement === document.body) focusFoot(app)
  }, [app, before])
  useEffect(() => {
    // The keys scroll it at once. A ring around all of it would only say that something opened.
    if (asked) node.current?.focus({ focusVisible: false })
  }, [node, asked])
}

// What the window calls whoever changed a file.
export function useNames() {
  const names = useStore(useApp().agents.names)
  return (agent: string) => (agent === "lead" ? "Orchestrator" : names[agent]?.title ?? agent)
}

// A field that opens takes the focus, and its text goes on at the end.
export function useOpening() {
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const node = field.current
    node?.focus()
    node?.setSelectionRange(node.value.length, node.value.length)
  }, [])
  return field
}

const reachable = "button, input, textarea, summary, [tabindex='0']"

// A button can go away with its row. The focus then goes to what has moved into its place, to what scrolls around it, or to the
// message box.
export function useNeighbor(around: RefObject<HTMLElement | null>) {
  const app = useApp()
  useEffect(() => {
    const node = around.current
    if (!node) return
    let path: (readonly [parent: Element, place: number])[] = []
    const remember = (event: FocusEvent) => {
      path = []
      for (let at = event.target; at instanceof Element && at !== node && at.parentElement; at = at.parentElement) path.push([at.parentElement, [...at.parentElement.children].indexOf(at)])
    }
    const observer = new MutationObserver(() => {
      const [parent, place] = path.find(([{ isConnected }]) => isConnected) ?? []
      if (!parent || document.activeElement !== document.body) return
      const next = parent.children[Math.min(place ?? 0, parent.children.length - 1)], found = next?.matches(reachable) ? next : next?.querySelector(reachable)
      const target = found ?? node.querySelector(".sheet, .paper")
      if (target instanceof HTMLElement) target.focus()
      else focusFoot(app)
    })
    node.addEventListener("focusin", remember)
    observer.observe(node, { childList: true, subtree: true })
    return () => {
      node.removeEventListener("focusin", remember)
      observer.disconnect()
    }
  }, [app, around])
}

// Runs what can fail, and keeps the reason until the next attempt.
export function useAttempt() {
  const [problem, setProblem] = useState("")
  function attempt(act: () => Promise<unknown>) {
    setProblem("")
    act().catch((reason: unknown) => setProblem(reason instanceof Error ? reason.message : String(reason)))
  }
  return [problem, attempt] as const
}
