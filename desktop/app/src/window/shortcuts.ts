import { useEffect } from "react"
import { composes, mac } from "../lib/keys"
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

const nothing = () => {}

function find(app: App, event: KeyboardEvent): (() => void) | undefined {
  const { ctrlKey, metaKey, altKey, shiftKey, repeat } = event, key = event.key.toLowerCase(), { screens, chats, session } = app
  // Nothing leads around a question.
  if (altKey || document.querySelector(".confirm")) return
  // An open menu or dialog has its own use for Escape.
  if (key === "escape" && !shiftKey && !document.querySelector(".popup:not(.tip, .offer)")) return back(app, repeat)
  // Nor around the first start.
  if (screens.welcome.get()) return
  // Ctrl on both systems, as in a terminal.
  if (key === "o" && ctrlKey && !metaKey && !shiftKey) return () => (chats.reading.get()?.conversation ?? session.conversation).expand()
  if (mac ? !metaKey || ctrlKey : !ctrlKey) return
  if (event.code === "Backslash") return repeat ? nothing : shiftKey ? screens.widen : screens.toggle
  if (shiftKey) return
  if (key === "k") return () => app.search.set(app.search.get() === "open" ? "closed" : "open")
  if (key === "n") return () => {
    app.search.set("left")
    app.newChat()
  }
  if (key === "j") return () => {
    app.questions.reply()
    app.showChat()
  }
  if (key === ",") return () => {
    app.search.set("left")
    screens.open("settings")
  }
  return
}

// Escape goes one step back: out of what is open over the chat and beside it, then out of an earlier chat. In the open chat it stops
// the work. A held key goes no further than the first step.
function back({ screens, chats, session }: App, repeat: boolean) {
  if (repeat) return nothing
  if (screens.close()) return nothing
  if (chats.reading.get()) return chats.close
  return session.escape() ? nothing : undefined
}
