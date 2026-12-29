import { ArrowDownIcon } from "@phosphor-icons/react"
import { useEffect, useRef } from "react"
import { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import { useEdges } from "../parts/hooks"
import type { Chat } from "../state/chat"
import { Answers } from "./Question"
import { Entries } from "./Entries"
import "./conversation.css"

// What was said and done, oldest first. It follows the newest text until the reader scrolls up.
export function Conversation({ chat, onFollower }: { chat: Chat; onFollower: (follower: Follower | null) => void }) {
  const { conversation, agents } = chat, log = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null), news = useStore(agents.news)
  useEffect(() => {
    const follower = new Follower(log.current!, content.current!, conversation), stop = follower.attach()
    onFollower(follower)
    return () => {
      stop()
      onFollower(null)
    }
  }, [conversation, onFollower])
  useEdges(log, content)
  return (
    <div className="log" ref={log} tabIndex={0} role="region" aria-label="Conversation">
      <div className="column" ref={content}>
        <div role="log" aria-label="Messages"><Entries chat={chat} /></div>
        <Answers chat={chat} />
        <Status chat={chat} />
      </div>
      <p role="status" className="unseen">{news}</p>
    </div>
  )
}

// What the Orchestrator does at this moment, and for how long. It keeps its place while nothing runs, so the text never
// moves for it.
function Status({ chat }: { chat: Chat }) {
  const { phase, label, elapsed } = useStore(chat.conversation.status), busy = useStore(chat.busy)
  return (
    <p className="status">
      <span role="status" className="strong">{phase ? label : busy && "Working…"}</span>
      {phase && <span className="quiet small number">{elapsed}</span>}
    </p>
  )
}

export function Newest({ chat, follower }: { chat: Chat; follower: Follower }) {
  const following = useStore(follower.following), question = useStore(chat.question)
  if (following) return null
  return <button type="button" className="button newest" onClick={follower.follow}><ArrowDownIcon />{question ? "Open question" : "Newest message"}</button>
}
