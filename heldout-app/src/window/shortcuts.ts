import { useEffect } from "react"
import type { App } from "../state/app"

const mac = /mac/i.test(navigator.platform)

// The keys that work everywhere in the window.
export function useShortcuts(app: App) {
  useEffect(() => {
    const listen = (event: KeyboardEvent) => press(app, event)
    document.addEventListener("keydown", listen)
    return () => document.removeEventListener("keydown", listen)
  }, [app])
}

function press(app: App, event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing) return
  const { key, target } = event, covered = !!document.querySelector(".menu, .palette")
  if (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey) {
    const act = { k: () => app.palette.set(!app.palette.get()), n: app.newChat }[key.toLowerCase()]
    if (!act || event.altKey || event.shiftKey) return
    event.preventDefault()
    if (key.toLowerCase() !== "k") app.palette.set(false)
    act()
  } else if (covered) return
  else if (key === "Escape") {
    event.preventDefault()
    const { conversation, react } = app.current.get()
    if (!event.repeat && conversation.status.get().canStop) react.stop()
  }
  // Whoever starts to type means the message field.
  else if (key.length === 1 && key !== " " && !event.altKey && !event.ctrlKey && !(target as Element).closest("input, textarea")) app.focusField()
}
