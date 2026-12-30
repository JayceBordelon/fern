// What the whole window shares: the chats, and which one is open.
import { createContext, useContext, type RefObject } from "react"
import type { Appearance } from "../state/settings"
import { Store } from "../state/store"
import type { Chat } from "../state/chat"

export class App {
  // The newest one first.
  readonly chats: Store<readonly Chat[]>
  readonly current: Store<Chat>
  // Search. Once it is closed, the focus is back where it was. Once it is left, the focus belongs to what opens instead.
  readonly palette = new Store<"closed" | "open" | "left">("closed")
  // The message field on screen.
  readonly field: RefObject<HTMLTextAreaElement | null> = { current: null }
  // The new chat until its first message.
  private unsent: Chat | null = null

  // `empty` makes a new chat in a project.
  constructor(chats: readonly Chat[], first: Chat, private readonly empty: (project: string) => Chat, readonly appearance: Store<Appearance>) {
    this.chats = new Store(chats)
    this.current = new Store(first)
    first.setShown(true)
  }

  // A control that goes away with its click leaves the focus to the message field.
  focusField() {
    this.field.current?.focus()
  }

  open(chat: Chat) {
    const before = this.current.get()
    if (chat === before) return
    before.setShown(false)
    chat.setShown(true)
    this.current.set(chat)
  }

  // Comes back to the new chat that was not sent yet, with its text and files. Until the user writes there or chooses a
  // project, it takes the project of the chat before.
  readonly newChat = () => {
    const { project } = this.current.get().head.get()
    this.unsent ??= this.empty(project)
    const { head, draft } = this.unsent, { text, files, chosen } = draft.get()
    if (!text && !files.length && !chosen) head.patch({ project })
    this.open(this.unsent)
    this.focusField()
  }

  // The first message puts a new chat into the search.
  keep(chat: Chat) {
    if (chat === this.unsent) this.unsent = null
    if (!this.chats.get().includes(chat)) this.chats.set([chat, ...this.chats.get()])
  }
}

export const AppContext = createContext<App | null>(null)

export function useApp() {
  const app = useContext(AppContext)
  if (!app) throw new Error("useApp works only inside of Window")
  return app
}
