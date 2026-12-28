import { ArrowDownIcon } from "@phosphor-icons/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { viewerLink } from "@app/lib/links"
import { LinkContext } from "@app/parts/Markdown"
import { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Entries } from "./Entries"
import "./conversation.css"

// What was said and done, oldest first. It follows the newest text until the reader scrolls up.
export function Conversation({ chat, onFollower }: { chat: Chat; onFollower: (follower: Follower | null) => void }) {
  const app = useApp(), { conversation } = chat, log = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const follower = new Follower(log.current!, content.current!, conversation), stop = follower.attach()
    onFollower(follower)
    return () => {
      stop()
      onFollower(null)
    }
  }, [conversation, onFollower])
  // Says at which edge more text lies.
  useEffect(() => {
    const node = log.current!, pane = node.parentElement!
    const look = () => {
      const { scrollTop, scrollHeight, clientHeight } = node
      pane.toggleAttribute("data-above", scrollTop > 0)
      pane.toggleAttribute("data-below", scrollTop + clientHeight < scrollHeight - 1)
    }
    const observer = new ResizeObserver(look)
    observer.observe(node)
    observer.observe(content.current!)
    node.addEventListener("scroll", look, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener("scroll", look)
    }
  }, [])
  // A link to a file opens its change, whoever made it.
  const follow = useMemo(() => (href: string) => {
    const path = viewerLink(href)?.path
    if (path) app.show("lead", "changes", path)
  }, [app])
  return (
    <LinkContext value={follow}>
      <div className="log" ref={log} tabIndex={0} role="region" aria-label="Conversation">
        <div className="column" ref={content}>
          <Entries chat={chat} list={conversation.past} />
          <div role="log" aria-label="New messages"><Entries chat={chat} list={conversation.live} /></div>
          <Status chat={chat} />
        </div>
      </div>
    </LinkContext>
  )
}

// What the Orchestrator does at this moment, for how long, and how to stop it. It keeps its place while nothing runs, so
// the text never moves for it.
function Status({ chat }: { chat: Chat }) {
  const { phase, label, elapsed, canStop } = useStore(chat.conversation.status), { view } = useStore(chat.panel)
  return (
    <p className="status">
      <span role="status" className="strong">{label}</span>
      {phase && <span className="quiet small number">{elapsed}</span>}
      {canStop && <button type="button" className="fold stop" onClick={chat.react.stop}>Stop{!view && <kbd>esc</kbd>}</button>}
    </p>
  )
}

export function Newest({ follower }: { follower: Follower }) {
  const following = useStore(follower.following)
  if (following) return null
  return <button type="button" className="button newest" onClick={follower.follow}><ArrowDownIcon />Newest message</button>
}

// The follower of the open conversation, for whoever stands outside of it.
export const useFollower = () => useState<Follower | null>(null)
