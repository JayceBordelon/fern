// The address names the chat and what is open beside it, as in `#/run/claim/changes`. `?t=16` starts the running session
// at that second, and `&pause` lets it stand still there.
import type { App } from "../state/app"
import type { Tab } from "../state/chat"

export interface Address {
  chat: string
  agent?: string
  tab?: Tab
  at?: number
  pause: boolean
}

export function read(): Address {
  const [path = "", query] = location.hash.split("?"), [, chat = "", agent, tab] = path.split("/"), params = new URLSearchParams(query)
  return { chat: chat || "run", agent, tab: tab as Tab | undefined, at: params.has("t") ? Number(params.get("t")) : undefined, pause: params.has("pause") }
}

export function show(app: App, { chat, agent, tab }: Address) {
  const found = app.chats.get().find(({ id }) => id === chat)
  if (found) app.open(found)
  else if (chat === "new") app.newChat()
  if (found && agent && found.agents.get(agent)) app.show(agent, tab)
}

// Keeps the address in line with the window until the returned function is called.
export function follow(app: App) {
  let stop = () => {}
  const write = () => {
    const chat = app.current.get(), { view } = chat.panel.get()
    history.replaceState(null, "", "#/" + [chat.id, view?.agent, view?.tab].filter(Boolean).join("/"))
  }
  const listen = () => {
    stop()
    stop = app.current.get().panel.subscribe(write)
    write()
  }
  const left = app.current.subscribe(listen)
  listen()
  return () => {
    left()
    stop()
  }
}
