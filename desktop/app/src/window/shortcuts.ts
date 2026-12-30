import { useEffect } from "react"
import { composes, mac } from "../lib/keys"
import { list, screens } from "../screens/screens"
import type { App } from "../state/app"

// The keys that work everywhere in the window.
export function useShortcuts(app: App) {
  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      if (event.defaultPrevented || composes(event)) return
      const act = find(app, event)
      if (!act) return
      event.preventDefault()
      act()
    }
    document.addEventListener("keydown", listen)
    return () => document.removeEventListener("keydown", listen)
  }, [app])
}

function find(app: App, event: KeyboardEvent): (() => void) | undefined {
  const { ctrlKey, metaKey, altKey, shiftKey, repeat } = event, key = event.key.toLowerCase()
  if (altKey || shiftKey || !app.signedIn.get()) return
  // An open menu or dialog has its own use for Escape.
  if (key === "escape" && !document.querySelector(".popup:not(.tip)")) {
    if (app.chats.reading.get()) return app.chats.close
    if (app.session.escape(repeat)) return () => {}
  }
  // Ctrl on both systems, as in a terminal.
  if (key === "o" && ctrlKey && !metaKey) return () => (app.chats.reading.get()?.conversation ?? app.session.conversation).expand()
  if (mac ? !metaKey || ctrlKey : !ctrlKey) return
  if (key === "k") return () => app.search.set(app.search.get() === "open" ? "closed" : "open")
  if (key === "n") return () => {
    app.search.set("left")
    app.newChat()
  }
  if (key === "j") return () => {
    app.chats.close()
    app.questions.reply()
    app.focusField()
  }
  const screen = list.find((one) => one.key === key)
  return screen && (() => screens.open(screen.name))
}
