import { useEffect } from "react"
import { composes, mac } from "../lib/keys"
import type { App } from "../state/app"

// The keys that work everywhere in the window.
export function useShortcuts(app: App) {
  useEffect(() => {
    const listen = (event: KeyboardEvent) => press(app, event)
    document.addEventListener("keydown", listen)
    return () => document.removeEventListener("keydown", listen)
  }, [app])
}

function press(app: App, event: KeyboardEvent) {
  if (event.defaultPrevented || composes(event)) return
  const key = event.key.toLowerCase()
  if (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey) {
    if (event.altKey || event.shiftKey || (key !== "k" && key !== "n")) return
    event.preventDefault()
    app.palette.set(key === "k" && !app.palette.get())
    if (key === "n") app.newChat()
  } else if (key === "escape" && !document.querySelector(".menu, .palette")) {
    event.preventDefault()
    const { conversation, react } = app.current.get()
    if (!event.repeat && conversation.status.get().canStop) react.stop()
  }
}
