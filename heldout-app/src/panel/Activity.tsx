import { memo, useRef, useState } from "react"
import { operation } from "@app/lib/activity"
import { useStore } from "@app/state/use"
import { CallRow } from "../parts/CallRow"
import { useNewest } from "../parts/hooks"
import type { Activity as Entry, Agent } from "../state/agents"
import type { Chat } from "../state/chat"

// What an agent did, and what it was told and answered, oldest first.
export function Activity({ chat, agent }: { chat: Chat; agent: Agent }) {
  const entries = useStore(agent.activity), { say } = useStore(agent.row), log = useRef<HTMLDivElement>(null), content = useRef<HTMLOListElement>(null)
  useNewest(log, content)
  return (
    <div ref={log} className="panel-scroll" tabIndex={0} role="region" aria-label="Activity">
      <ol ref={content} className="activity">
        {!entries.length && <li className="quiet">Not started yet. {say === "Next" ? "It starts next." : say && `It starts ${say.toLowerCase().slice(0, 1)}${say.slice(1)}.`}</li>}
        {entries.map((entry, i) => (
          <li key={entry.key}>
            {entry.type === "call" ? <Step chat={chat} entry={entry} last={i === entries.length - 1} /> : <Letter chat={chat} agent={agent} entry={entry} />}
          </li>
        ))}
      </ol>
    </div>
  )
}

// A command that runs or failed shows its output. It stays open afterwards, so nothing moves while somebody reads.
const Step = memo(function Step({ chat, entry, last }: { chat: Chat; entry: Entry & { type: "call" }; last: boolean }) {
  const { call, status, output } = useStore(entry.state), act = operation(call), command = act.icon === "commandExecution"
  const [open, setOpen] = useState(() => status === "failed" || (command && last))
  return (
    <CallRow operation={act} status={status} output={output} ms={call.durationMs} open={open} onToggle={setOpen}
      onShow={act.icon === "edit" ? () => chat.turn("changes", act.target) : undefined} />
  )
})

const words: Record<string, [sent: string, got: string]> = {
  task: ["Task for", "Task from"], done: ["Result for", "Result from"], question: ["Question to", "Question from"],
  answer: ["Answer to", "Answer from"], returned: ["Sent back to", "Sent back by"], note: ["Note to", "Note from"],
}

function Letter({ chat, agent, entry: { kind, from, to, text } }: { chat: Chat; agent: Agent; entry: Entry & { type: "letter" } }) {
  const sent = from === agent.key, other = sent ? to : from, name = chat.agents.name(other)
  return (
    <article className="letter-row" data-kind={kind}>
      <h3>
        {words[kind]![sent ? 0 : 1]}{" "}
        {other === "lead" ? name : <button type="button" className="link" onClick={() => chat.show({ agent: other, tab: "activity" }, true)}>{name}</button>}
      </h3>
      <p>{text}</p>
    </article>
  )
}
