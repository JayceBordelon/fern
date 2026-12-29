import { MagnifyingGlassIcon, NotePencilIcon } from "@phosphor-icons/react"
import { useState } from "react"
import type { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import { BarButton } from "../parts/Button"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Composer } from "./Composer"
import { Conversation, Newest } from "./Conversation"
import { Start } from "./Start"
import "./chat.css"

// All there is in the window: the title, the messages and the message box. The agents stand in the message that started them.
export function ChatView({ chat }: { chat: Chat }) {
  const app = useApp(), { title, project } = useStore(chat.head), kept = useStore(app.chats).includes(chat), question = useStore(chat.question)
  const [follower, setFollower] = useState<Follower | null>(null)
  return (
    <main className="chat">
      <header className="bar">
        <h1 className="strong cut">{title}</h1>{kept && <span className="quiet cut">{project}</span>}
        <span className="bar-end">
          <BarButton label="New chat" keys="⌘N" icon={NotePencilIcon} onClick={app.newChat} />
          <BarButton label="Search" keys="⌘K" icon={MagnifyingGlassIcon} onClick={() => app.palette.set(true)} />
        </span>
      </header>
      {kept ? (
        <>
          <Conversation chat={chat} onFollower={setFollower} />
          <div className="foot">
            {follower && <Newest chat={chat} follower={follower} />}
            <div className="column"><Composer chat={chat} placeholder={question ? "Answer or message the Orchestrator" : "Message the Orchestrator"} onSend={() => follower?.follow()} /></div>
          </div>
        </>
      ) : <Start chat={chat} />}
    </main>
  )
}
