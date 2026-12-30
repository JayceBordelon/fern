import { GearSixIcon, MagnifyingGlassIcon, NotePencilIcon } from "@phosphor-icons/react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { chord } from "../lib/keys"
import { product } from "../product"
import { BarButton } from "../parts/Button"
import { useValue } from "../parts/hooks"
import type { Follower } from "../state/follow"
import { folderName } from "../state/session"
import { SignIn } from "../screens/welcome/SignIn"
import { Waiting } from "../screens/waiting/Waiting"
import type { Readable } from "../state/store"
import { useStore } from "../state/use"
import { Agents, Tally } from "./Agents"
import { useApp } from "./app"
import { Ask } from "./Ask"
import { Composer } from "./Composer"
import { Conversation, Newest } from "./Conversation"
import { Notices } from "./Notices"
import { Start } from "./Start"
import { Status } from "./Status"
import { Switching } from "./Switching"
import "./chat.css"

// All there is in the window: the title, the conversation and the message box, and beside them the agents while there are some.
export function ChatView() {
  const { session, agents, chats } = useApp(), busy = useValue(agents.running, ({ length }) => length > 0)
  const run = useValue(session.state, (state) => state.run ?? ""), kept = useValue(session.state, (state) => !!state.run && !state.empty)
  const folder = useValue(session.state, ({ workspace }) => folderName(workspace) ?? ""), title = useValue(chats.list, (list) => list?.find((chat) => chat.run === run)?.title ?? "")
  return (
    <div className="panes" data-agents={busy || undefined}>
      {busy && <Agents />}
      <main className="chat">
        <Bar title={kept ? title || folder : "New chat"} about={kept && title ? folder : ""} />
        {busy && <Tally />}
        {kept ? <Talk key={run} /> : <Start />}
      </main>
    </div>
  )
}

// The upper edge of the window. It moves the window where nothing else is.
export function Bar({ title, about, children }: { title: string; about: string; children?: ReactNode }) {
  const app = useApp()
  return (
    <header className="bar" data-tauri-drag-region>
      <span className="logo" role="img" aria-label={product} data-tauri-drag-region />
      <h1 className="strong cut" data-tauri-drag-region>{title}</h1>{about && <span className="quiet cut" data-tauri-drag-region>{about}</span>}
      <span className="bar-end">
        {children}
        <BarButton label="New chat" keys={chord("N")} icon={NotePencilIcon} onClick={app.newChat} />
        <BarButton label="Search" keys={chord("K")} icon={MagnifyingGlassIcon} onClick={() => app.search.set("open")} />
        <BarButton label="Settings" keys={chord(",")} icon={GearSixIcon} onClick={() => app.screens.open("settings")} />
      </span>
    </header>
  )
}

function Talk() {
  const { account, session, agents } = useApp(), signedOut = useValue(account.state, ({ email }) => email === null), [follower, setFollower] = useState<Follower | null>(null), foot = useRef<HTMLDivElement>(null)
  useEffect(() => session.onSent(() => follower?.follow()), [session, follower])
  return (
    <>
      <Conversation conversation={session.conversation} foot={foot} onFollower={setFollower} />
      <div className="foot" ref={foot}>
        <div className="column">
          <div className="status mono"><Status />{follower && <Newest follower={follower} />}</div>
          <div className="waiting"><Notices /><Switching /><Waiting signedOut={signedOut} /><Ask /></div>
          {signedOut ? <SignIn /> : <Composer />}
        </div>
      </div>
      <News text={agents.announcement} />
    </>
  )
}

// What changed among the agents, only to be heard.
const News = ({ text }: { text: Readable<string> }) => <p role="status" className="unseen">{useStore(text)}</p>
