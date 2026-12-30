// Everything the preview shows: one chat with its script, behind the app as the daemon would be, and the others as earlier ones.
import { App, type AppOptions } from "@app/state/app"
import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import type { Address } from "./address"
import { customers } from "./chats/customers"
import { invoices } from "./chats/invoices"
import { limits } from "./chats/limits"
import { nightly } from "./chats/nightly"
import { queue } from "./chats/queue"
import { services } from "./chats/services"
import { table } from "./chats/table"
import { Host, open } from "./host"
import { Playback } from "./playback"

export interface Session {
  id: number
  playback: Playback
  host: Host
  app: App
  // The app has its chat.
  ready: Promise<void>
}

const chats = [queue, customers, limits, invoices, table, nightly, services]
// The running session has got this far when the preview opens.
const opening = 16
let sessions = 0

// `prepare` changes what the daemon has and says before the app asks it for the first time, and can say more to the app.
export function begin({ chat: id, at, pause }: Omit<Address, "state">, appearance: Store<Appearance>, prepare: (host: Host) => Partial<AppOptions> = () => ({})): Session {
  const playback = new Playback(), chat = id === "new" ? null : chats.find((one) => one.id === id) ?? queue, earlier = chats.filter((one) => one !== chat)
  const host = chat ? open(chat, playback, earlier, chat === queue ? at ?? opening : at) : new Host(playback, null, earlier)
  playback.playing.set(!pause)
  // What takes time in the job runs as fast as the job. The text streams in at the speed of the window.
  const app = new App({ bridge: host, appearance, clock: playback.clock, ...prepare(host), timers: { now: () => playback.now() * host.pace, later: (ms, act) => playback.later(ms, act) } })
  return { id: ++sessions, playback, host, app, ready: app.start() }
}
