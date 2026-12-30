import { ArrowDownIcon } from "@phosphor-icons/react"
import { useEffect, useRef, type RefObject } from "react"
import { useEdges, useSteady } from "../parts/hooks"
import type { Conversation as Model } from "../state/conversation"
import { Follower } from "../state/follow"
import { useStore } from "../state/use"
import { useApp } from "./app"
import { Entries } from "./Entries"
import "./conversation.css"

interface ConversationProps {
  conversation: Model
  foot: RefObject<HTMLElement | null>
  // The follower has to stay the same function, because an effect depends on it.
  onFollower: (follower: Follower | null) => void
  // An earlier chat, only to be read.
  closed?: boolean
}

// What was said and done, oldest first. It follows the newest text until the reader scrolls up. A screen reader announces only
// what arrives while the window is open.
export function Conversation({ conversation, foot, onFollower, closed = false }: ConversationProps) {
  const log = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null)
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
    <section className="log" id="log" ref={log} tabIndex={0} aria-label="Conversation">
      <div className="column" ref={content}>
        <Entries conversation={conversation} list={conversation.past} closed={closed} />
        <div role="log" aria-label="Messages"><Entries conversation={conversation} list={conversation.live} closed={closed} /></div>
      </div>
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
