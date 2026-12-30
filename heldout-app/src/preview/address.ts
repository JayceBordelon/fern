// The address names the chat, as in `#/question`. `?t=16` starts the running session at that second, and `&pause` lets it
// stand still there.
import type { App } from "@app/window/app"

export interface Address {
  chat: string
  at: number | undefined
  pause: boolean
}

// The session is long over by then, and getting there takes time.
const latest = 600

export function read(hash = location.hash): Address {
  const [path = "", query] = hash.split("?"), [, chat] = path.split("/"), params = new URLSearchParams(query), at = Number(params.get("t") || NaN)
  return { chat: chat || "run", at: at >= 0 ? Math.min(at, latest) : undefined, pause: params.has("pause") }
}

export function show(app: App, { chat }: Address) {
  const found = app.chats.get().find(({ id }) => id === chat)
  if (found) app.open(found)
  else if (chat === "new") app.newChat()
}

// Keeps the address in line with the window until the returned function is called.
export function follow(app: App) {
  const write = () => history.replaceState(null, "", "#/" + app.current.get().id)
  write()
  return app.current.subscribe(write)
}
