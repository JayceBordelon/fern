import { useEffect } from "react"
import { when } from "../../lib/words"
import { useStore } from "../../state/use"
import { folderName } from "../../state/session"
import { useApp } from "../../window/app"
import { Button } from "../../parts/Button"
import { Problem, Status } from "../parts/Rows"

// The chats that /restart has closed, the one that was used last first. Each one opens to be read.
export function Chats() {
  const { chats, read } = useApp(), list = useStore(chats.list), problem = useStore(chats.problem), earlier = list?.filter((chat) => chat.closed_ms !== null) ?? []
  // The list can have changed since the last time.
  useEffect(() => void chats.refresh(), [chats])
  return (
    <>
      <p className="quiet about">Chats that you closed with <code>/restart</code>, from all projects. They can be read for 30 days after that.</p>
      <Status text={list || problem ? "" : "Loading…"} />
      {problem && <Problem text={problem}><Button onClick={() => void chats.refresh()}>Try again</Button></Problem>}
      {list && !problem && !earlier.length && <p className="quiet none">No earlier chats.</p>}
      {earlier.length > 0 && <ul role="list">{earlier.map((chat) => (
        <li key={chat.run}><Button className="row earlier-chat" onClick={() => read(chat)}>
          <span className="row-text"><span className="earlier-title">{chat.title}</span><span className="quiet">{[folderName(chat.workspace), when(chat.at_ms)].filter(Boolean).join(" · ")}</span></span>
        </Button></li>
      ))}</ul>}
    </>
  )
}
