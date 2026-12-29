import { MagnifyingGlassIcon, NotePencilIcon } from "@phosphor-icons/react"
import { useMemo, useRef, useState } from "react"
import type { Follower } from "@app/state/follow"
import type { Readable } from "@app/state/store"
import { useStore } from "@app/state/use"
import { chord } from "../lib/keys"
import { count } from "../lib/words"
import { BarButton } from "../parts/Button"
import { useValue } from "../parts/hooks"
import { all } from "../state/all"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Agents, Tally } from "./Agents"
import { Ask } from "./Ask"
import { Composer } from "./Composer"
import { Conversation, Newest } from "./Conversation"
import { Start } from "./Start"
import "./chat.css"

// All there is in the window: the title, the conversation and the message box, and beside them the agents while there are some.
export function ChatView({ chat }: { chat: Chat }) {
  const app = useApp(), { title, project } = useStore(chat.head), kept = useStore(app.chats).includes(chat)
  const busy = useValue(chat.agents.running, ({ length }) => length > 0)
  return (
    <div className="panes" data-agents={busy || undefined}>
      {busy && <Agents chat={chat} />}
      <main className="chat">
        <header className="bar">
          <span className="logo" role="img" aria-label="Heldout" />
          <h1 className="strong cut">{title}</h1>{kept && <span className="quiet cut">{project}</span>}
          <span className="bar-end">
            <BarButton label="New chat" keys={chord("N")} icon={NotePencilIcon} onClick={app.newChat} />
            <Search chat={chat} />
          </span>
        </header>
        {busy && <Tally chat={chat} />}
        {kept ? <Talk chat={chat} /> : <Start chat={chat} />}
      </main>
    </div>
  )
}

// Opens Search, and counts the other chats that wait for the user.
function Search({ chat }: { chat: Chat }) {
  const app = useApp(), chats = useStore(app.chats)
  const questions = useMemo(() => all(chats.filter((other) => other !== chat).map((other) => other.questions)), [chats, chat])
  const waiting = useValue(questions, (lists) => lists.filter(({ length }) => length > 0).length), news = waiting > 0 && count(waiting, "chat needs you", "chats need you")
  return (
    <>
      <span role="status" className="unseen">{news}</span>
      <BarButton label="Search" name={news ? "Search, " + news : "Search"} keys={chord("K")} icon={MagnifyingGlassIcon} onClick={() => app.palette.set("open")}>
        {news && <span className="state mono" data-state="asks">{waiting}</span>}
      </BarButton>
    </>
  )
}

function Talk({ chat }: { chat: Chat }) {
  const [follower, setFollower] = useState<Follower | null>(null), foot = useRef<HTMLDivElement>(null)
  const asked = useValue(chat.questions, ({ length }) => length > 0)
  return (
    <>
      <Conversation chat={chat} foot={foot} onFollower={setFollower} />
      <div className="foot" ref={foot}>
        <div className="column">
          <div className="status mono"><Status chat={chat} />{follower && <Newest follower={follower} />}</div>
          <Ask chat={chat} />
          <Composer chat={chat} placeholder={asked ? "Answer or write a message" : "Message the Orchestrator"} onSend={() => follower?.follow()} />
        </div>
      </div>
      <News text={chat.agents.news} />
    </>
  )
}

// What the Orchestrator does at this moment, and for how long.
function Status({ chat }: { chat: Chat }) {
  const { phase, label, elapsed } = useStore(chat.conversation.status)
  return (
    <>
      {/* Every tool call changes the label, which is too much to hear. */}
      <span role="status" className="unseen">{phase && "Working"}</span>
      {phase && <><span className="cut">{label}</span><span className="quiet number">{elapsed}</span></>}
    </>
  )
}

// What changed among the agents, only to be heard.
const News = ({ text }: { text: Readable<string> }) => <p role="status" className="unseen">{useStore(text)}</p>
