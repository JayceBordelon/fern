// The chats that the daemon holds. One of them is open. Those that /restart closed can be read until they are deleted.
import type { SessionBody, StoredChat } from "../bridge/data"
import type { SessionResult } from "../bridge/bridge"
import { Conversation } from "./conversation"
import { Store } from "./store"

// An earlier chat on screen.
export interface Reading {
  chat: StoredChat
  conversation: Conversation
  problem: string
}

export class Chats {
  // The newest one first. Null until the daemon has said it.
  readonly list = new Store<readonly StoredChat[] | null>(null)
  readonly reading = new Store<Reading | null>(null)
  // Why the last refresh got no answer.
  readonly problem = new Store("")

  constructor(private readonly request: (body: SessionBody) => Promise<SessionResult>) {}

  // Without an answer, the list stays as it was. Whoever needs it asks again.
  readonly refresh = async () => {
    this.problem.set("")
    try {
      const reply = await this.request({ op: "chats" })
      if (reply?.chats) this.list.set(reply.chats)
    } catch (reason) {
      this.problem.set(String(reason))
    }
  }

  async open(chat: StoredChat) {
    const { run } = chat
    let oldest: number | undefined
    const page = async () => {
      const reply = await this.request(oldest === undefined ? { op: "page", run } : { op: "page", run, before: oldest }), rows = reply?.rows ?? []
      oldest = rows[0]?.seq ?? oldest
      return { rows, more: !!reply?.more && rows.length > 0 }
    }
    const conversation = new Conversation({ older: page })
    this.reading.set({ chat, conversation, problem: "" })
    const show = (problem: string) => {
      if (this.reading.get()?.conversation === conversation) this.reading.patch({ problem })
    }
    try {
      const { rows, more } = await page()
      conversation.open(rows, more)
      if (!rows.length) show("Nothing is stored of this chat.")
    } catch (reason) {
      show(String(reason))
    }
  }

  readonly close = () => this.reading.set(null)
}
