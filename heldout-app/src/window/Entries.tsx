import { CaretRightIcon, CheckIcon, CircleIcon, CopyIcon, ListChecksIcon, RecordIcon, WrenchIcon } from "@phosphor-icons/react"
import { memo, useState } from "react"
import { Markdown } from "@app/parts/Markdown"
import { Message, Plan, ToolCall, ToolGroup, type Conversation, type Ending, type Entry, type Heading } from "@app/state/conversation"
import type { Readable } from "@app/state/store"
import { useStore } from "@app/state/use"
import { IconButton } from "../parts/Button"
import { CallRow } from "../parts/CallRow"
import { count } from "../lib/words"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Outcome } from "./Outcome"

export function Entries({ chat, list }: { chat: Chat; list: Readable<readonly Entry[]> }) {
  const entries = useStore(list)
  let heading: Heading | undefined
  return entries.map((entry) => {
    if (entry.type === "heading") heading = entry
    return <EntryView key={entry.key} chat={chat} entry={entry} own={!heading?.cause.length} />
  })
}

// `own` says that the user started the turn, not an agent.
const EntryView = memo(function EntryView({ chat, entry, own }: { chat: Chat; entry: Entry; own: boolean }) {
  switch (entry.type) {
    case "message": return <MessageView message={entry} />
    case "heading": return <Turn chat={chat} heading={entry} />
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

const causes: Record<string, string> = { done: "Result from", question: "Question from", note: "Note from" }

// Who speaks, or which agent the Orchestrator answers to.
function Turn({ chat, heading: { model, effort, cause } }: { chat: Chat; heading: Heading }) {
  const app = useApp(), [first] = cause
  if (!first) return <h2 className="turn"><b>Orchestrator</b><span className="quiet small">{model} · {effort}</span></h2>
  return (
    <h2 className="turn">
      <button type="button" className="link" onClick={() => app.show(first.from, first.kind === "done" ? "checks" : "activity")}>
        {causes[first.kind] ?? "Message from"} {chat.agents.name(first.from)}
      </button>
    </h2>
  )
}

function End({ chat, ending: { key, status, text, copy }, own }: { chat: Chat; ending: Ending; own: boolean }) {
  const [copied, setCopied] = useState(false), stopped = status === "interrupted", last = useStore(chat.outcome) === key
  if (last) return <Outcome chat={chat} />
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

const Call = memo(function Call({ conversation, call }: { conversation: Conversation; call: ToolCall }) {
  const { operation, status, open, call: { report, durationMs } } = useStore(call.state)
  return <CallRow operation={operation} status={status} output={report ?? ""} ms={durationMs} open={open} onToggle={(open) => conversation.toggle(call, open)} />
})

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
