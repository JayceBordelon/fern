// The address names the chat, as in `#/question`. `?t=16` starts it at that second, and `&pause` lets it stand still there. It
// can also name a screen and its state, as in `#/settings?state=loading`. The bare address lists them all.
import type { App } from "@app/state/app"

export interface Address {
  chat: string
  at: number | undefined
  pause: boolean
  state: string
}

// Every script is long over by then, and getting there takes time.
const latest = 600

export function read(hash = location.hash): Address {
  const [path = "", query] = hash.split("?"), [, chat] = path.split("/"), params = new URLSearchParams(query), at = Number(params.get("t") || NaN)
  return { chat: chat || "run", at: at >= 0 ? Math.min(at, latest) : undefined, pause: params.has("pause"), state: params.get("state") ?? "" }
}

// The address follows the window to another chat or screen until the returned function is called.
export function follow({ session: { state }, screens: { page } }: App) {
  const shown = () => page.get() ?? (state.get().empty ? "new" : state.get().run)
  let last = shown()
  const write = () => {
    const now = shown()
    // Until then, the address can say more than the name.
    if (now === last || !now) return
    last = now
    history.replaceState(null, "", "#/" + now)
  }
  const stops = [state.subscribe(write), page.subscribe(write)]
  return () => {
    for (const stop of stops) stop()
  }
}
