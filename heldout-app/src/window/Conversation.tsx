import { ArrowDownIcon } from "@phosphor-icons/react"
import { useEffect, useRef } from "react"
import { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import { useEdges } from "../parts/hooks"
import type { Chat } from "../state/chat"
import { Entries } from "./Entries"
import "./conversation.css"

// What was said and done, oldest first. It follows the newest text until the reader scrolls up.
export function Conversation({ chat, onFollower }: { chat: Chat; onFollower: (follower: Follower | null) => void }) {
  const { conversation } = chat, log = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null)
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
      <div className="column" ref={content} role="log" aria-label="Messages"><Entries chat={chat} /></div>
    </div>
  )
}

export function Newest({ follower }: { follower: Follower }) {
  if (useStore(follower.following)) return null
  return <button type="button" className="button newest" onClick={follower.follow}><ArrowDownIcon />Newest message</button>
}
