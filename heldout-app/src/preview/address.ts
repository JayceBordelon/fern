// The address names the chat, as in `#/question`. `?t=16` starts the running session at that second, and `&pause` lets it
// stand still there.
import type { App } from "../state/app"

export interface Address {
  chat: string
  at?: number
  pause: boolean
}

export function read(): Address {
  const [path = "", query] = location.hash.split("?"), [, chat] = path.split("/"), params = new URLSearchParams(query)
  return { chat: chat || "run", at: params.has("t") ? Number(params.get("t")) : undefined, pause: params.has("pause") }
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
