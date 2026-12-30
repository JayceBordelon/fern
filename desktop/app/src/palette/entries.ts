// Everything that Search finds: the open chat and the earlier ones that the daemon still holds, and what the window can do.
import { ArrowsOutLineVerticalIcon, BrainIcon, ChatCircleIcon, CircleHalfIcon, ClockCounterClockwiseIcon, FileTextIcon, GearSixIcon, ListBulletsIcon, NotePencilIcon, PlugsConnectedIcon, StopIcon, WarningCircleIcon, type Icon } from "@phosphor-icons/react"
import type { StoredChat } from "../bridge/data"
import { chord } from "../lib/keys"
import { when } from "../lib/words"
import type { App } from "../state/app"
import { folderName } from "../state/session"
import type { Appearance } from "../state/settings"

export interface Entry {
  key: string
  group: "Chats" | "Actions"
  label: string
  icon: Icon
  // More words that lead to it.
  words: string
  // The folder of a chat, and when it was last used.
  about?: { folder: string; time: string }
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
  chats: readonly StoredChat[]
  // The Orchestrator is in the middle of a reply.
  replies: boolean
  look: Appearance
}

const action = (label: string, icon: Icon, run: () => void, more: Partial<Pick<Entry, "keys" | "moves" | "words">> = {}): Entry =>
  ({ key: "do-" + label, group: "Actions", label, icon, words: "", moves: false, run, ...more })

const opens = ({ screens }: App): Entry[] => [
  action("Settings", GearSixIcon, () => screens.open("settings"), { keys: chord(","), moves: true }),
  action("Personalization", BrainIcon, () => screens.open("personalization"), { words: "notes memory suggestions", moves: true }),
  action("Connections", PlugsConnectedIcon, () => screens.open("connections"), { words: "clients accounts plan limits mcp servers", moves: true }),
  action("Files and changes", FileTextIcon, () => screens.open("viewer"), { words: "diff", keys: chord("\\"), moves: true }),
  action("Event log", ListBulletsIcon, () => screens.open("history"), { words: "history", moves: true }),
  action("Failure history", WarningCircleIcon, () => screens.open("history", { list: "failures" }), { words: "errors", moves: true }),
]

export const entries = (app: App, { chats, replies, look }: Now): Entry[] => [
  ...chats.map((chat): Entry => {
    const { run, title, workspace, at_ms: at, closed_ms: closed } = chat, folder = folderName(workspace) ?? "", open = closed === null
    return {
      key: "chat-" + run, group: "Chats", label: title, icon: open ? ChatCircleIcon : ClockCounterClockwiseIcon, words: folder + (open ? " open" : " earlier read only"),
      about: { folder, time: open ? "Open" : when(at) }, moves: true, run: open ? app.showChat : () => {
        app.screens.leave()
        void app.chats.open(chat)
      },
    }
  }),
  action("New chat", NotePencilIcon, app.newChat, { keys: chord("N"), moves: true }),
  look === "light" ? action("Use dark appearance", CircleHalfIcon, () => app.appearance.set("dark")) : action("Use light appearance", CircleHalfIcon, () => app.appearance.set("light")),
  ...opens(app),
  action("Expand or collapse tool calls", ArrowsOutLineVerticalIcon, () => (app.chats.reading.get()?.conversation ?? app.session.conversation).expand(), { keys: "Ctrl+O" }),
  // It comes and goes while Search is open. As the last one, it moves no other entry.
  ...(replies ? [action("Stop the Orchestrator", StopIcon, () => void app.session.stop(), { keys: "esc" })] : []),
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
