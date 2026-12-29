// What the whole window shares: the chats, and which one is open.
import { createContext, useContext } from "react"
import type { Appearance } from "@app/state/settings"
import { Store } from "@app/state/store"
import type { Chat } from "./chat"

export class App {
  // The newest one first.
  readonly chats: Store<readonly Chat[]>
  readonly current: Store<Chat>
  readonly palette = new Store(false)
  // Puts the caret into the message field.
  focusField = () => {}

  constructor(chats: readonly Chat[], first: Chat, private readonly empty: () => Chat, readonly appearance: Store<Appearance>) {
    this.chats = new Store(chats)
    this.current = new Store(first)
    first.setShown(true)
  }

  open(chat: Chat) {
    const before = this.current.get()
    if (chat === before) return
    before.setShown(false)
    chat.setShown(true)
    this.current.set(chat)
  }

  readonly newChat = () => {
    if (this.chats.get().includes(this.current.get())) this.open(this.empty())
    this.focusField()
  }

  // The first message puts a new chat into the search.
  keep(chat: Chat) {
    if (!this.chats.get().includes(chat)) this.chats.set([chat, ...this.chats.get()])
  }
}

export const AppContext = createContext<App | null>(null)
export const useApp = () => useContext(AppContext)!
