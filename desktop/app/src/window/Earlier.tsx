import { useRef, useState } from "react"
import { Button } from "../parts/Button"
import { useStore } from "../state/use"
import type { Reading } from "../state/chats"
import type { Follower } from "../state/follow"
import { folderName } from "../state/session"
import { useApp } from "./app"
import { Bar } from "./ChatView"
import { Conversation, Newest } from "./Conversation"

const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric" })
// The daemon deletes a closed chat after this time.
const kept = 30 * 24 * 60 * 60 * 1000

// A chat that /restart has closed. It can only be read.
export function Earlier({ reading: { chat, conversation, problem } }: { reading: Reading }) {
  const app = useApp(), [follower, setFollower] = useState<Follower | null>(null), foot = useRef<HTMLDivElement>(null)
  const { waiting, more } = useStore(conversation.older), closed = chat.closed_ms ?? chat.at_ms
  return (
    <div className="panes">
      <main className="chat">
        <Bar title={chat.title} about={folderName(chat.workspace) ?? ""} />
        <Conversation conversation={conversation} foot={foot} onFollower={setFollower} closed />
        <div className="foot" ref={foot}>
          <div className="column">
            <div className="status mono"><span role="status" className="quiet cut">{problem || (waiting || more ? "Loading older messages as you scroll up" : "")}</span>{follower && <Newest follower={follower} />}</div>
            <div className="earlier">
              <p className="quiet">This chat was closed on {day(closed)} and can only be read. It is deleted after {day(closed + kept)}.</p>
              <Button className="button main" ref={focus} onClick={app.chats.close}>Back to the open chat</Button>
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}

const focus = (node: HTMLButtonElement | null) => node?.focus()
