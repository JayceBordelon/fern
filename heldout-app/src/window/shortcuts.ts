import { useEffect } from "react"
import { useApp, type App } from "../state/app"

const mac = /mac/i.test(navigator.platform)

// The keys that work everywhere in the window.
export function useShortcuts() {
  const app = useApp()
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
    const act = { k: () => app.palette.set(!app.palette.get()), n: app.newChat, b: app.toggleList, j: app.togglePanel }[key.toLowerCase()]
    if (!act || event.altKey || event.shiftKey) return
    event.preventDefault()
    if (key.toLowerCase() !== "k") app.palette.set(false)
    act()
  } else if (covered) return
  else if (key === "Escape") {
    event.preventDefault()
    if (!event.repeat) back(app)
  }
  // Whoever starts to type means the message field.
  else if (key.length === 1 && key !== " " && !event.altKey && !event.ctrlKey && !(target as Element).closest("input, textarea")) app.focusField()
}

// One step back: out of the panel first, then out of a reply that is still running.
function back({ current }: App) {
  const chat = current.get()
  if (chat.panel.get().view) chat.back()
  else if (chat.conversation.status.get().canStop) chat.react.stop()
}
