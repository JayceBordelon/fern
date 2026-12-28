import type { Follower } from "@app/state/follow"
import { useStore } from "@app/state/use"
import type { Chat } from "../state/chat"
import { Agents } from "./Agents"
import { Composer } from "./Composer"
import { Newest } from "./Conversation"
import { Notice } from "./Notice"
import { QuestionCard } from "./QuestionCard"
import "./dock.css"

// What stays in reach below the conversation: what needs the user, the agents and the message field.
export function Dock({ chat, follower }: { chat: Chat; follower: Follower | null }) {
  const agents = useStore(chat.agents.list)
  return (
    <div className="dock">
      {follower && <Newest follower={follower} />}
      <div className="column">
        <Notice />
        <QuestionCard chat={chat} />
        {agents.length > 1 && <Agents chat={chat} />}
        <Composer chat={chat} onSend={() => follower?.follow()} />
      </div>
    </div>
  )
}
