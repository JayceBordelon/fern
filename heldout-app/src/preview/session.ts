// Everything the preview shows: the chats with their scripts, and the window that opens them.
import type { Appearance } from "@app/state/settings"
import type { Store } from "@app/state/store"
import { App } from "../state/app"
import type { Chat } from "../state/chat"
import { show, type Address } from "./address"
import { customers } from "./chats/customers"
import { fresh } from "./chats/fresh"
import { invoices } from "./chats/invoices"
import { limits } from "./chats/limits"
import { nightly } from "./chats/nightly"
import { queue } from "./chats/queue"
import { services } from "./chats/services"
import { table } from "./chats/table"
import { Playback } from "./playback"

interface Session {
  id: number
  playback: Playback
  app: App
}

// The running session has got this far when the preview opens.
const opening = 16
let sessions = 0

export function begin(address: Address, appearance: Store<Appearance>): Session {
  const playback = new Playback(), run = queue(playback).chat
  // Another chat stands still in its first state until somebody opens it.
  const others = [customers, limits, invoices, table, nightly, services].map((make) => {
    const part = playback.part(), chat = make(part)
    chat.news.set(false)
    const stop = chat.shown.subscribe(() => {
      stop()
      part.playing.set(true)
    })
    return chat
  })
  let made = 0
  const empty = (): Chat => fresh(playback, made++ ? "new-" + made : "new", app.current.get().head.get().project, ({ chat }) => app.keep(chat))
  const app: App = new App([run, ...others], run, empty, appearance)
  playback.jump((address.at ?? opening) * 1000)
  playback.playing.set(!address.pause)
  show(app, address)
  return { id: ++sessions, playback, app }
}
