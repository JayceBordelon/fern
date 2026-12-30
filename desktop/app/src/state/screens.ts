// Which screen stands in the place of the chat or beside it. The chat stays in the window, and its agents go on.
import type { CommandRow, ViewRequest } from "../bridge/data"
import type { Account } from "./account"
import { Store, type Readable } from "./store"
import type { Viewer } from "./viewer"

// One takes the place of another, so it is always a single step back to the chat.
export const pages = [["settings", "Settings"], ["personalization", "Personalization"], ["history", "History"], ["connections", "Connections"]] as const
export type Page = (typeof pages)[number][0]
export type Log = "events" | "failures" | "chats"

// A command and what it prints. The store is the one of its row in the conversation.
export interface Printout {
  command: Readable<{ row: CommandRow }>
  stop?: () => void
  // It has the place of the chat, not the one beside it.
  wide?: boolean
}

type Opening =
  | [name: Exclude<Page, "history">, options?: undefined]
  | [name: "history", options?: { list: Log }]
  | [name: "viewer", options?: ViewRequest | undefined]
  | [name: "output", options: Printout]

export class Screens {
  // The first start. It covers everything until somebody has signed in and gone on.
  readonly welcome = new Store(false)
  readonly page = new Store<Page | null>(null)
  readonly log = new Store<Log>("events")
  // It takes the place of the file. Once it closes, the file is back.
  readonly printout = new Store<Printout | null>(null)
  // Set by the page on screen. Whoever asks for it once more wants to be there.
  focus: () => void = () => {}

  constructor(private readonly viewer: Viewer, private readonly account: Account) {}

  readonly open = (...[name, options]: Opening) => {
    // What belongs beside the chat could lie under a page.
    if (name === "viewer" || name === "output") this.page.set(null)
    if (name === "viewer") void this.viewer.open(options)
    else if (name === "output") this.printout.set(options)
    else {
      if (name === "history") this.log.set(options?.list ?? "events")
      this.page.set(name)
      this.focus()
    }
  }

  // One step back. It says whether there was one.
  readonly close = () => {
    const { viewer, account } = this, first = this.welcome.get()
    if (!first && this.page.get()) this.page.set(null)
    else if (!first && this.printout.get()) this.printout.set(null)
    else if (!first && viewer.state.get().open) viewer.close()
    else if (account.state.get().waiting) void account.cancel()
    else return first
    return true
  }

  // What stands beside the chat goes away, or the last file comes back. In a narrow window, that file would lie under the page.
  readonly toggle = () => {
    if (this.printout.get()) return this.printout.set(null)
    if (!this.viewer.state.get().open) this.page.set(null)
    this.viewer.toggle()
  }

  // Gives the place of the chat to what stands beside it, or takes it back.
  readonly widen = () => {
    const printout = this.printout.get()
    if (printout) this.printout.set({ ...printout, wide: !printout.wide })
    else this.viewer.widen()
  }

  // The window belongs to a chat again. A file stays, because it can stand beside the chat.
  readonly leave = () => {
    this.page.set(null)
    this.printout.set(null)
  }
}
