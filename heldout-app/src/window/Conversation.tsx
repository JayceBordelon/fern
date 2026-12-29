import { ArrowDownIcon } from "@phosphor-icons/react"
import { useEffect, useRef, type RefObject } from "react"
import { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import { useEdges, useSteady } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Entries } from "./Entries"
import "./conversation.css"

interface ConversationProps {
  chat: Chat
  foot: RefObject<HTMLElement | null>
  onFollower: (follower: Follower | null) => void
}

// What was said and done, oldest first. It follows the newest text until the reader scrolls up.
export function Conversation({ chat, foot, onFollower }: ConversationProps) {
  const { conversation } = chat, log = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!log.current || !content.current) return
    const follower = new Follower(log.current, content.current, conversation), stop = follower.attach()
    onFollower(follower)
    return () => {
      stop()
      onFollower(null)
    }
  }, [conversation, onFollower])
  useEdges(log, content)
  useSteady(content, foot)
  return (
    <section className="log" ref={log} tabIndex={0} aria-label="Conversation">
      <div className="column" ref={content} role="log" aria-label="Messages"><Entries chat={chat} /></div>
    </section>
  )
}

export function Newest({ follower }: { follower: Follower }) {
  const app = useApp()
  if (useStore(follower.following)) return null
  return <button type="button" className="button newest" onClick={() => {
    follower.follow()
    app.focusField()
  }}><ArrowDownIcon /><span>Newest message</span></button>
}
