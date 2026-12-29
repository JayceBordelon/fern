import { CaretRightIcon, CheckIcon, CircleIcon, CopyIcon, ListChecksIcon, QuestionIcon, RecordIcon, WrenchIcon } from "@phosphor-icons/react"
import { memo, useState } from "react"
import { Markdown } from "@app/parts/Markdown"
import type { Ending, Entry, Heading, Message, Plan, ToolGroup } from "@app/state/conversation"
import { useStore } from "@app/state/use"
import { count } from "../lib/words"
import { IconButton } from "../parts/Button"
import type { Agent } from "../state/agents"
import type { Chat } from "../state/chat"
import { AgentTree } from "./AgentTree"
import { Call } from "./Call"

// The entries of the conversation, and an open question of the Orchestrator below all of them.
export function Entries({ chat }: { chat: Chat }) {
  const entries = useStore(chat.conversation.live), question = useStore(chat.question), crews = useStore(chat.agents.crews)
  let heading: Heading | undefined
  return [...entries, ...(question?.entries ?? [])].map((entry) => {
    if (entry.type === "heading") heading = entry
    return <EntryView key={entry.key} chat={chat} entry={entry} own={!heading?.cause.length} open={!!question?.entries.includes(entry)} crew={crews.get(entry.key)} />
  })
}

interface EntryProps {
  chat: Chat
  entry: Entry
  // The user started the turn, and not an agent.
  own: boolean
  // It belongs to a question that waits for the user.
  open: boolean
  // The agents that this message started.
  crew: readonly Agent[] | undefined
}

const EntryView = memo(function EntryView({ chat, entry, own, open, crew }: EntryProps) {
  switch (entry.type) {
    case "message": return <><MessageView message={entry} />{crew && <AgentTree crew={crew} flights={chat.agents.flights} />}</>
    case "heading": return <Turn chat={chat} heading={entry} open={open} />
    case "tools": return <Tools chat={chat} group={entry} />
    case "plan": return <PlanView chat={chat} plan={entry} />
    case "ending": return <End chat={chat} ending={entry} own={own} />
    case "note": return <p className="quiet note">{entry.text}</p>
    default: return null
  }
})

function MessageView({ message: { state, document, role } }: { message: Message }) {
  const { shown, plain } = useStore(state)
  if (role === "user") return <div className="bubble" aria-label="You">{shown}</div>
  return <div className="reply">{plain ? <p>{shown}</p> : <Markdown tree={document} />}</div>
}

const causes: Record<string, string> = { done: "Result from", question: "Question about", note: "Note from" }

// Who speaks, or which agent the Orchestrator answers to. The message box shows the model, so only another one stands here.
function Turn({ chat, heading: { model, effort, cause: [cause] }, open }: { chat: Chat; heading: Heading; open: boolean }) {
  const next = useStore(chat.choice), other = model !== next.model || effort !== next.effort
  if (cause) return <h2 className="turn" data-open={open || undefined}>{open && <QuestionIcon />}{causes[cause.kind] ?? "Message from"} {chat.agents.name(cause.from)}</h2>
  return <h2 className="turn">Orchestrator{other && <span className="quiet small">{model} · {effort}</span>}</h2>
}

function End({ chat, ending: { status, text, copy }, own }: { chat: Chat; ending: Ending; own: boolean }) {
  const [copied, setCopied] = useState(false), stopped = status === "interrupted"
  if (!own && !stopped) return null
  return (
    <footer className="ending small quiet">
      <span>{text}</span>
      {copy && <IconButton label={copied ? "Copied" : "Copy reply"} icon={copied ? CheckIcon : CopyIcon} onClick={() => {
        void navigator.clipboard.writeText(copy).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }} />}
      {stopped && <button type="button" className="button" onClick={() => chat.react.send("Go on.")}>Continue</button>}
    </footer>
  )
}

// A group stays folded, so the text below keeps its place. Only a failed command opens it, until the reader decides.
function Tools({ chat: { conversation }, group }: { chat: Chat; group: ToolGroup }) {
  const { calls, open: chosen } = useStore(group.state)
  if (calls.length === 1) return <div className="tools"><Call conversation={conversation} call={calls[0]!} /></div>
  const failed = calls.filter((call) => call.state.get().status === "failed").length, open = group.touched ? chosen : failed > 0
  const toggle = () => {
    // The store counts a running group as open, and it reports only what changes.
    group.state.patch({ open })
    conversation.toggle(group, !open)
  }
  return (
    <div className="tools">
      <button type="button" className="fold" aria-expanded={open} onClick={toggle}>
        <WrenchIcon />{count(calls.length, "tool call")}{failed > 0 && <span className="bad">{failed} failed</span>}<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <ul className="rail">{calls.map((call) => <li key={call.key}><Call conversation={conversation} call={call} /></li>)}</ul>}
    </div>
  )
}

const steps = { completed: CheckIcon, inProgress: RecordIcon, pending: CircleIcon }

function PlanView({ chat: { conversation }, plan }: { chat: Chat; plan: Plan }) {
  const { steps: list, done, open } = useStore(plan.state)
  return (
    <div className="tools">
      <button type="button" className="fold" aria-expanded={open} onClick={() => conversation.toggle(plan, !open)}>
        <ListChecksIcon />Plan · {done} of {list.length} steps<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <ol className="rail">{list.map(({ step, status }) => {
        const Step = steps[status]
        return <li key={step} className="step" data-status={status}><Step size={14} />{step}</li>
      })}</ol>}
    </div>
  )
}
