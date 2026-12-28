// What the whole window shares: the chats, which one is open, and what is shown beside it.
import { createContext, useContext } from "react"
import type { Appearance } from "@app/state/settings"
import { Store } from "@app/state/store"
import type { Chat, Tab } from "./chat"

const listWidth = 244
// The conversation keeps at least this much beside an open panel.
const reading = 440
export const panelLimits = { least: 360, most: 820 }
// The width of the panel until the user drags it, and the window that has room for all three parts.
const usual = 400
export const narrow = listWidth + usual + 600

export class App {
  readonly chats: Store<readonly Chat[]>
  readonly current: Store<Chat>
  readonly listShown = new Store(true)
  readonly palette = new Store(false)
  // The width the user chose for the panel. Until then it follows the window.
  readonly panelWidth = new Store<number | null>(null)
  // Whether the list and an open panel both fit beside the conversation.
  fits = true
  // Puts the caret into the message field, or the focus on the first answer of an open question.
  focusField = () => {}
  focusAnswer = () => {}
  // What had the focus before the panel opened. It comes back there.
  private opener: HTMLElement | null = null

  constructor(chats: readonly Chat[], first: Chat, private readonly empty: () => Chat, readonly appearance: Store<Appearance>) {
    this.chats = new Store(chats)
    this.current = new Store(first)
    first.setShown(true)
  }

  readonly open = (chat: Chat) => {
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

  // The first message puts a new chat into the list.
  keep(chat: Chat) {
    if (!this.chats.get().includes(chat)) this.chats.set([chat, ...this.chats.get()])
  }

  // In a narrow window, an open panel takes the room of the list. Whoever wants the list closes the panel with it.
  readonly toggleList = () => {
    const chat = this.current.get(), hidden = !this.fits && !!chat.panel.get().view
    if (hidden) chat.close()
    this.listShown.set(hidden || !this.listShown.get())
  }

  // Without agents there is nothing to show beside the conversation.
  readonly togglePanel = () => {
    const chat = this.current.get(), { view, last } = chat.panel.get()
    if (view) return chat.close()
    if (chat.agents.list.get().length < 2) return
    this.remember()
    chat.show(last ?? { agent: "lead", tab: "changes" })
  }

  readonly show = (agent: string, tab?: Tab, file?: string) => {
    const chat = this.current.get(), { view } = chat.panel.get()
    this.remember()
    chat.show({ agent, tab: tab ?? tabFor(agent, view?.tab), file })
  }

  private remember() {
    const now = document.activeElement
    if (now instanceof HTMLElement && now !== document.body && !now.closest(".panel")) this.opener = now
  }

  // The panel is gone, and the focus with it.
  returnFocus() {
    if (document.activeElement !== document.body) return
    if (this.opener?.isConnected) this.opener.focus()
    else this.focusField()
  }

  // The panel never takes the room that reading needs.
  panelSize(window: number, list: boolean) {
    const { least, most } = panelLimits, room = window - (list ? listWidth : 0) - reading
    const wanted = this.panelWidth.get() ?? Math.max(usual, Math.min(window * 0.34, 640))
    return Math.round(Math.max(least, Math.min(wanted, most, room)))
  }
}

// The Orchestrator has no activity of its own there, because the conversation shows it.
const tabFor = (agent: string, tab: Tab = "activity"): Tab => (agent === "lead" && tab === "activity" ? "changes" : tab)

export const AppContext = createContext<App | null>(null)
export const useApp = () => useContext(AppContext)!
