// Everything that Search finds: the chats with their project and state, and what the window can do.
import { ChatCircleIcon, CircleHalfIcon, NotePencilIcon, StopIcon, type Icon } from "@phosphor-icons/react"
import type { Appearance } from "@app/state/settings"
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

const looks: Record<Appearance, string> = { light: "Use light appearance", dark: "Use dark appearance", system: "Follow the system appearance" }

interface Now {
  chats: readonly Chat[]
  heads: readonly Head[]
  // The Orchestrator is in the middle of a reply.
  replies: boolean
  look: Appearance
}

export function entries(app: App, { chats, heads, replies, look }: Now): Entry[] {
  const act = (label: string, icon: Icon, run: () => void, keys?: string, moves = false): Entry => ({ key: "do-" + label, group: "Actions", label, icon, words: "", keys, moves, run })
  return [
    ...chats.map((chat, i): Entry => {
      const { title, project, state } = heads[i]!
      return { key: "chat-" + chat.id, group: "Chats", label: title, icon: ChatCircleIcon, words: project + " " + chatWords[state], chat, moves: true, run: () => {
        app.open(chat)
        app.focusField()
      } }
    }),
    act("New chat", NotePencilIcon, app.newChat, "⌘N", true),
    ...(replies ? [act("Stop the Orchestrator", StopIcon, app.current.get().react.stop, "esc")] : []),
    ...(["light", "dark", "system"] as const).filter((other) => other !== look).map((other) => act(looks[other], CircleHalfIcon, () => app.appearance.set(other))),
  ]
}

// Every word has to be somewhere in the entry. Entries whose name begins with the text come first.
export function find(all: readonly Entry[], text: string) {
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean), [first] = wanted
  if (!first) return all
  const fits = all.filter(({ label, words }) => wanted.every((word) => `${label} ${words}`.toLowerCase().includes(word)))
  const starts = ({ label }: Entry) => label.toLowerCase().startsWith(first)
  return [...fits.filter(starts), ...fits.filter((entry) => !starts(entry))]
}
