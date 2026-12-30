// Everything the preview shows: one chat with its script, behind the app as the daemon would be, and others as earlier ones.
import { App, type AppOptions } from "@app/state/app"
import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import { Host, open, type Chat } from "./host"
import { Playback } from "./playback"

export interface Session {
  id: number
  playback: Playback
  host: Host
  app: App
  // The app has its chat.
  ready: Promise<void>
}

// What it starts with: a chat, or none for an empty one, and the earlier ones.
export interface Start {
  chat: Chat | null
  earlier: readonly Chat[]
  at: number | undefined
  pause: boolean
}

let sessions = 0

// `prepare` changes what the daemon has and says before the app asks it for the first time, and can say more to the app.
export function begin({ chat, earlier, at, pause }: Start, appearance: Store<Appearance>, prepare: (host: Host) => Partial<AppOptions> = () => ({})): Session {
  const playback = new Playback(), host = chat ? open(chat, playback, earlier, at) : new Host(playback, null, earlier)
  playback.playing.set(!pause)
  // What takes time in the job runs as fast as the job. The text streams in at the speed of the window.
  const app = new App({ bridge: host, appearance, clock: playback.clock, ...prepare(host), timers: { now: () => playback.now() * host.pace, later: (ms, act) => playback.later(ms, act) } })
  return { id: ++sessions, playback, host, app, ready: app.start() }
}
