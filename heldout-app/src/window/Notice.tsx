import { useMemo } from "react"
import { useStore } from "@app/state/use"
import { Mark } from "../parts/Mark"
import { useAll } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat, Question } from "../state/chat"

// A question that came up in another chat. It takes one line, and the answer belongs into that chat.
export function Notice() {
  const app = useApp(), chats = useStore(app.chats), stores = useMemo(() => chats.map(({ news }) => news), [chats]), news = useAll(stores)
  const chat = chats[news.indexOf(true)], questions = useMemo(() => chats.map(({ question }) => question), [chats]), question = useAll(questions)[news.indexOf(true)]
  return chat && question ? <Line chat={chat} question={question} onOpen={() => app.open(chat)} /> : null
}

function Line({ chat, question: { agent, kind }, onOpen }: { chat: Chat; question: Question; onOpen: () => void }) {
  const row = useStore(chat.agents.get(agent)!.row), { title } = useStore(chat.head)
  return (
    <p className="notice" role="status">
      <Mark row={row} size={20} /><span className="cut"><b className="strong">{row.title}</b> {kind === "failure" ? "failed" : "asks you"} in {title}</span>
      <button type="button" className="button" onClick={onOpen}>Open chat</button>
    </p>
  )
}
