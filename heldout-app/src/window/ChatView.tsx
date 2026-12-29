import { MagnifyingGlassIcon, NotePencilIcon } from "@phosphor-icons/react"
import { useRef, useState } from "react"
import type { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import { chord } from "../lib/keys"
import { fit } from "../lib/tree"
import { BarButton } from "../parts/Button"
import { useHeight, useValue } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Ask } from "./Ask"
import { Composer } from "./Composer"
import { Conversation, Newest } from "./Conversation"
import { Start } from "./Start"
import { Work } from "./Work"
import "./chat.css"

// All there is in the window: the title, the conversation, and at its foot what goes on right now and the message box.
export function ChatView({ chat }: { chat: Chat }) {
  const app = useApp(), { title, project } = useStore(chat.head), kept = useStore(app.chats).includes(chat)
  const [height, view] = useHeight()
  return (
    <main className="chat" ref={view}>
      <header className="bar">
        <h1 className="strong cut">{title}</h1>{kept && <span className="quiet cut">{project}</span>}
        <span className="bar-end">
          <BarButton label="New chat" keys={chord("N")} icon={NotePencilIcon} onClick={app.newChat} />
          <BarButton label="Search" keys={chord("K")} icon={MagnifyingGlassIcon} onClick={() => app.palette.set("open")} />
        </span>
      </header>
      {kept ? <Talk chat={chat} height={height} /> : <Start chat={chat} />}
    </main>
  )
}

// `height` is that of the window.
function Talk({ chat, height }: { chat: Chat; height: number }) {
  const [follower, setFollower] = useState<Follower | null>(null), foot = useRef<HTMLDivElement>(null)
  const [taken, low] = useHeight(), asked = useValue(chat.questions, ({ length }) => length > 0)
  return (
    <>
      <Conversation chat={chat} foot={foot} onFollower={setFollower} />
      <div className="foot" ref={foot}>
        <div className="column">
          <Work chat={chat} limit={fit(height, taken)} back={follower && <Newest follower={follower} />} />
          <div ref={low}>
            <Ask chat={chat} />
            <Composer chat={chat} placeholder={asked ? "Answer or message the Orchestrator" : "Message the Orchestrator"} onSend={() => follower?.follow()} />
          </div>
        </div>
      </div>
    </>
  )
}
