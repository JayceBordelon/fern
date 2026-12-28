// Everything the command palette finds: what needs the user, the agents of this chat, the chats, and what the window can do.
import {
  ChatCircleIcon, CircleHalfIcon, GitDiffIcon, ListChecksIcon, NotePencilIcon, QuestionIcon, SidebarSimpleIcon, StopIcon, WarningCircleIcon,
} from "@phosphor-icons/react"
import type { ReactNode } from "react"
import { chatWords, stateWord } from "../lib/words"
import { Mark } from "../parts/Mark"
import type { App } from "../state/app"
import type { Chat } from "../state/chat"

export interface Entry {
  key: string
  group: "Needs you" | "Agents" | "Chats" | "Actions"
  label: string
  hint: string
  sign: ReactNode
  keys?: string
  // Whether the focus belongs to what it opens, and not to where it was.
  moves: boolean
  run: () => void
}

export function entries(app: App): Entry[] {
  const chats = app.chats.get(), chat = app.current.get(), agents = chat.agents.list.get(), { view } = chat.panel.get()
  const go = (chat: Chat) => {
    app.open(chat)
    app.focusField()
  }
  const act = (label: string, sign: ReactNode, run: () => void, keys?: string, moves = false): Entry => ({ key: "do-" + label, group: "Actions", label, hint: "", sign, keys, moves, run })
  return [
    ...chats.flatMap((chat): Entry[] => {
      const question = chat.question.get(), { title } = chat.head.get()
      if (!question) return []
      const name = chat.agents.name(question.agent), failed = question.kind === "failure"
      return [{ key: "ask-" + chat.id, group: "Needs you", label: `${name}${failed ? " failed" : ""}: ${question.text}`, hint: title, sign: failed ? <WarningCircleIcon /> : <QuestionIcon />, moves: true, run: () => {
        go(chat)
        app.focusAnswer()
      } }]
    }),
    ...(agents.length < 2 ? [] : agents).map(({ key, row }): Entry => {
      const agent = row.get()
      return { key: "agent-" + key, group: "Agents", label: agent.title, hint: [stateWord(agent), agent.say].filter(Boolean).join(" · "), sign: <Mark row={agent} size={20} />, moves: true, run: () => app.show(key) }
    }),
    ...chats.map((chat): Entry => {
      const { title, project, state } = chat.head.get()
      return { key: "chat-" + chat.id, group: "Chats", label: title, hint: [project, chatWords[state]].filter(Boolean).join(" · "), sign: <ChatCircleIcon />, moves: true, run: () => go(chat) }
    }),
    act("New chat", <NotePencilIcon />, app.newChat, "⌘N", true),
    ...(chat.conversation.status.get().canStop ? [{ ...act("Stop", <StopIcon />, chat.react.stop, view ? undefined : "esc"), hint: "Orchestrator" }] : []),
    ...(agents.length < 2 ? [] : [
      act("Review changes", <GitDiffIcon />, () => app.show("lead", "changes"), undefined, true),
      act("Review checks", <ListChecksIcon />, () => app.show("lead", "checks"), undefined, true),
      act(view ? "Close panel" : "Show panel", <SidebarSimpleIcon className="mirrored" />, app.togglePanel, "⌘J", true),
    ]),
    act(app.listShown.get() ? "Hide list" : "Show list", <SidebarSimpleIcon />, app.toggleList, "⌘B"),
    ...(["light", "dark", "system"] as const).filter((look) => look !== app.appearance.get()).map((look) =>
      act({ light: "Use light appearance", dark: "Use dark appearance", system: "Follow the system appearance" }[look], <CircleHalfIcon />, () => app.appearance.set(look))),
  ]
}

// Every word has to be somewhere in the entry. Entries whose name begins with the text come first.
export function find(all: readonly Entry[], text: string) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return all
  const fits = all.filter(({ label, hint, group }) => words.every((word) => `${label} ${hint} ${group}`.toLowerCase().includes(word)))
  const starts = ({ label }: Entry) => label.toLowerCase().startsWith(words[0]!)
  return [...fits.filter(starts), ...fits.filter((entry) => !starts(entry))]
}
