// Everything that Search finds: the chats with their project and state, and what the window can do.
import { ChatCircleIcon, CircleHalfIcon, NotePencilIcon, StopIcon, type Icon } from "@phosphor-icons/react"
import type { Appearance } from "@app/state/settings"
import { chord } from "../lib/keys"
import { chatWords } from "../lib/words"
import type { App } from "../state/app"
import type { Chat, Head } from "../state/chat"

export interface Entry {
  key: string
  group: "Chats" | "Actions"
  label: string
  icon: Icon
  // More words that lead to it.
  words: string
  chat?: Chat
  keys?: string
  // Whether the focus belongs to what it opens, and not to where it was.
  moves: boolean
  run: () => void
}

export interface Group {
  label: Entry["group"]
  items: readonly Entry[]
}

interface Now {
  chats: readonly Chat[]
  // Those of the chats, in the same order.
  heads: readonly Head[]
  // The Orchestrator is in the middle of a reply.
  replies: boolean
  look: Appearance
}

const looks = [["light", "Use light appearance"], ["dark", "Use dark appearance"], ["system", "Follow the system appearance"]] as const

const action = (label: string, icon: Icon, run: () => void, more: Partial<Pick<Entry, "keys" | "moves">> = {}): Entry =>
  ({ key: "do-" + label, group: "Actions", label, icon, words: "", moves: false, run, ...more })

export const entries = (app: App, { chats, heads, replies, look }: Now): Entry[] => [
  ...heads.flatMap(({ title, project, state }, i): Entry[] => {
    const chat = chats[i]
    return chat ? [{ key: "chat-" + chat.id, group: "Chats", label: title, icon: ChatCircleIcon, words: project + " " + chatWords[state], chat, moves: true, run: () => {
      app.open(chat)
      app.focusField()
    } }] : []
  }),
  action("New chat", NotePencilIcon, app.newChat, { keys: chord("N"), moves: true }),
  ...looks.filter(([other]) => other !== look).map(([other, label]) => action(label, CircleHalfIcon, () => app.appearance.set(other))),
  // It comes and goes while Search is open. As the last one, it moves no other entry.
  ...(replies ? [action("Stop the Orchestrator", StopIcon, () => app.current.get().react.stop(), { keys: "esc" })] : []),
]

// Every word has to be somewhere in the entry. Entries whose name begins with the text come first, and the groups follow
// their best entry.
export function find(all: readonly Entry[], text: string): Group[] {
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean), [first = ""] = wanted
  const fits = all.filter(({ label, words }) => wanted.every((word) => `${label} ${words}`.toLowerCase().includes(word)))
  const starts = ({ label }: Entry) => Number(label.toLowerCase().startsWith(first))
  const found = fits.toSorted((a, b) => starts(b) - starts(a))
  return [...new Set(found.map(({ group }) => group))].map((label) => ({ label, items: found.filter(({ group }) => group === label) }))
}
