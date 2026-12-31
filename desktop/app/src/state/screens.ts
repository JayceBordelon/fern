// Which screen stands in the place of the chat or beside it. The chat stays in the window, and its agents go on.
import type { CommandRow } from "../bridge/data"
import type { Account } from "./account"
import { Store, type Readable } from "./store"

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
  | [name: "output", options: Printout]

export class Screens {
  // The first start. It covers everything until somebody has signed in and gone on.
  readonly welcome = new Store(false)
  readonly page = new Store<Page | null>(null)
  readonly log = new Store<Log>("events")
  readonly printout = new Store<Printout | null>(null)
  // Set by the page on screen. Whoever asks for it once more wants to be there.
  focus: () => void = () => {}

  constructor(private readonly account: Account) {}

  readonly open = (...[name, options]: Opening) => {
    if (name === "output") {
      // It belongs beside the chat and could lie under a page.
      this.page.set(null)
      this.printout.set(options)
    } else {
      if (name === "history") this.log.set(options?.list ?? "events")
      this.page.set(name)
      this.focus()
    }
  }

  // One step back. It says whether there was one.
  readonly close = () => {
    const { account } = this, first = this.welcome.get()
    if (!first && this.page.get()) this.page.set(null)
    else if (!first && this.printout.get()) this.printout.set(null)
    else if (account.state.get().waiting) void account.cancel()
    else return first
    return true
  }

  // Gives the place of the chat to what stands beside it, or takes it back.
  readonly widen = () => {
    const printout = this.printout.get()
    if (printout) this.printout.set({ ...printout, wide: !printout.wide })
  }

  // The window belongs to a chat again.
  readonly leave = () => {
    this.page.set(null)
    this.printout.set(null)
  }
}
