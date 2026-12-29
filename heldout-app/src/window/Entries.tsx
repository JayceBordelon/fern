import { CaretRightIcon, CheckCircleIcon, CheckIcon, CircleIcon, CopyIcon, ListChecksIcon, RecordIcon, WrenchIcon } from "@phosphor-icons/react"
import { Fragment, memo, useState } from "react"
import { duration } from "@app/lib/activity"
import { Markdown } from "@app/parts/Markdown"
import type { Ending, Entry, Heading, Message, Plan, ToolGroup } from "@app/state/conversation"
import { useStore } from "@app/state/use"
import { count } from "../lib/words"
import { IconButton } from "../parts/Button"
import { useApp } from "../state/app"
import type { Chat } from "../state/chat"
import { Call } from "./Call"

export function Entries({ chat }: { chat: Chat }) {
  const entries = useStore(chat.conversation.live), settled = useStore(chat.agents.settled), finished = useStore(chat.finished)
  return entries.map((entry) => (
    <Fragment key={entry.key}>
      <EntryView chat={chat} entry={entry} took={finished.get(entry.key)} last={entry === entries.at(-1)} />
      {settled.has(entry.key) && <Settled names={settled.get(entry.key)!} />}
    </Fragment>
  ))
}

// The agents that were done at this point.
const Settled = ({ names }: { names: readonly string[] }) => (
  <p className="settled"><CheckCircleIcon /><span><span className="strong">{count(names.length, "agent")} finished</span> <span className="quiet">{names.join(", ")}</span></span></p>
)

interface EntryProps {
  chat: Chat
  entry: Entry
  // How long the work took that ends here.
  took: number | undefined
  last: boolean
}

const EntryView = memo(function EntryView({ chat, entry, took, last }: EntryProps) {
  switch (entry.type) {
    case "message": return <MessageView message={entry} />
    case "heading": return <Turn chat={chat} heading={entry} />
    case "tools": return <Tools chat={chat} group={entry} />
    case "plan": return <PlanView chat={chat} plan={entry} />
    case "ending": return <End chat={chat} ending={entry} took={took} last={last} />
    case "note": return <p className="quiet note">{entry.text}</p>
    default: return null
  }
})

function MessageView({ message: { state, document, role } }: { message: Message }) {
  const { shown, plain } = useStore(state)
  if (role === "user") return <div className="bubble" aria-label="You">{shown}</div>
  return <div className="reply">{plain ? <p>{shown}</p> : <Markdown tree={document} />}</div>
}

const causes: Record<string, string> = { done: "Result from", question: "Question about", failed: "Error from", note: "Note from" }

// Who speaks, or which agent the Orchestrator answers to. The message box shows the model, so only another one stands here.
function Turn({ chat, heading: { model, effort, cause: [cause] } }: { chat: Chat; heading: Heading }) {
  const next = useStore(chat.choice), other = model !== next.model || effort !== next.effort
  if (cause) return <h2 className="turn">{causes[cause.kind] ?? "Message from"} {chat.agents.name(cause.from)}</h2>
  return <h2 className="turn">Orchestrator{other && <span className="quiet small">{model} · {effort}</span>}</h2>
}

// Below a reply that stopped, or that ends the work. While agents go on, a reply is no end.
function End({ chat, ending: { status, text, copy }, took, last }: Omit<EntryProps, "entry"> & { ending: Ending }) {
  const app = useApp(), [copied, setCopied] = useState(false), stopped = status === "interrupted"
  if (!stopped && took === undefined) return null
  return (
    <footer className="ending small quiet">
      <span>{took === undefined ? text : "Worked for " + duration(took)}</span>
      {copy && <IconButton label={copied ? "Copied" : "Copy reply"} icon={copied ? CheckIcon : CopyIcon} onClick={() => {
        void navigator.clipboard.writeText(copy).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }} />}
      {stopped && last && <button type="button" className="button" onClick={() => {
        chat.react.send("Go on.")
        app.focusField()
      }}>Continue</button>}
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
