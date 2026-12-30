// The address names the chat, as in `#/question`. `?t=16` starts it at that second, and `&pause` lets it stand still there.
import type { App } from "@app/state/app"

export interface Address {
  chat: string
  at: number | undefined
  pause: boolean
}

// Every script is long over by then, and getting there takes time.
const latest = 600

export function read(hash = location.hash): Address {
  const [path = "", query] = hash.split("?"), [, chat] = path.split("/"), params = new URLSearchParams(query), at = Number(params.get("t") || NaN)
  return { chat: chat || "run", at: at >= 0 ? Math.min(at, latest) : undefined, pause: params.has("pause") }
}

// Keeps the address in line with the open chat until the returned function is called.
export function follow({ session: { state } }: App) {
  const write = () => {
    const { run, empty } = state.get()
    if (run) history.replaceState(null, "", "#/" + (empty ? "new" : run))
  }
  write()
  return state.subscribe(write)
}
