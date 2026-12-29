import { CaretRightIcon, CopyIcon } from "@phosphor-icons/react"
import { Fragment, memo, useEffect, useMemo, useState } from "react"
import { duration } from "@app/lib/activity"
import { Markdown } from "@app/parts/Markdown"
import type { Ending, Entry, Heading, Message, Plan, ToolGroup } from "@app/state/conversation"
import { useStore } from "@app/state/use"
import { agentWords, count, stepWords } from "../lib/words"
import { IconButton } from "../parts/Button"
import { Guard } from "../parts/Guard"
import { useValue } from "../parts/hooks"
import { Sign } from "../parts/Sign"
import type { Member } from "../state/agents"
import { all } from "../state/all"
import { useApp } from "../state/app"
import { Answered, type Chat } from "../state/chat"
import { Call } from "./Call"

// Whether the Orchestrator added this in its turn. The user can answer and write while a reply still grows.
const own = (entry: Entry) => entry.type !== "note" && !(entry.type === "message" && (entry.role === "user" || entry instanceof Answered))

export function Entries({ chat }: { chat: Chat }) {
  const entries = useStore(chat.conversation.live), settled = useStore(chat.agents.settled), finished = useStore(chat.finished)
  const running = useValue(chat.conversation.status, ({ phase }) => phase !== ""), last = entries.at(-1), growing = running ? entries.findLast(own) : null
  return entries.map((entry) => {
    const members = settled.get(entry.key)
    return (
      <Fragment key={entry.key}>
        <Guard fallback={<p className="quiet note">An error hides this part of the conversation.</p>}>
          <EntryView chat={chat} entry={entry} took={finished.get(entry.key)} last={entry === last} grows={entry === growing} />
        </Guard>
        {members && <Settled members={members} />}
      </Fragment>
    )
  })
}

// The agents that were done at this point. One that failed is among them if the user left it as it was.
const Settled = ({ members }: { members: readonly Member[] }) => (["finished", "failed"] as const).map((state) => {
  const names = members.filter((member) => member.state === state).map(({ agent }) => agent.title)
  return names.length > 0 && (
    <p key={state} className="settled mono"><Sign state={state} /><span><span className="strong">{count(names.length, "agent")}{" " + agentWords[state].toLowerCase()}</span> <span className="quiet">{names.join(", ")}</span></span></p>
  )
})

interface EntryProps {
  chat: Chat
  entry: Entry
  // How long the work took that ends here.
  took: number | undefined
  last: boolean
  // More of it can still arrive.
  grows: boolean
}

const EntryView = memo(function EntryView({ chat, entry, took, last, grows }: EntryProps) {
  switch (entry.type) {
    case "message": return entry.role === "user" ? <Said message={entry} /> : <Reply message={entry} grows={grows} />
    case "heading": return <Turn chat={chat} heading={entry} />
    case "tools": return <Tools chat={chat} group={entry} />
    case "plan": return <PlanView chat={chat} plan={entry} />
    case "ending": return <End chat={chat} ending={entry} took={took} last={last} />
    case "note": return <p className="quiet note">{entry.text}</p>
    default: return null
  }
})

// What the user wrote, behind the prompt of the message field.
const Said = ({ message }: { message: Message }) => (
  <>
    <h2 className="unseen">You</h2>
    <div className="said"><span className="prompt" />{useStore(message.state).shown}</div>
  </>
)

// A screen reader waits until the text is complete.
function Reply({ message, grows }: { message: Message; grows: boolean }) {
  const { shown, plain } = useStore(message.state)
  return <div className="reply" aria-busy={grows}>{plain ? <p>{shown}</p> : <Markdown tree={message.document} />}</div>
}

const causes: Record<string, string> = { done: "Result from", question: "Question about", failed: "Error from", note: "Note from" }

// Who speaks, or which agent the Orchestrator answers to. The message box shows the model, so only another one stands here.
function Turn({ chat, heading: { model, effort, cause: [cause] } }: { chat: Chat; heading: Heading }) {
  const next = useStore(chat.choice), other = model !== next.model || effort !== next.effort
  if (cause) return <h2 className="turn">{causes[cause.kind] ?? "Message from"} {chat.agents.name(cause.from)}</h2>
  return <h2 className="turn">Orchestrator{other && <span className="quiet small">{model} · {effort}</span>}</h2>
}

// Below a reply that broke off, or that ends the work. While agents go on, a reply is no end.
function End({ chat, ending: { status, text, copy }, took, last }: Pick<EntryProps, "chat" | "took" | "last"> & { ending: Ending }) {
  const app = useApp(), complete = status === "completed"
  if (complete && took === undefined) return null
  return (
    <footer className="ending small quiet">
      <span>{took === undefined ? text : "Worked for " + duration(took)}</span>
      {copy && <Copy text={copy} />}
      {!complete && last && <button type="button" className="button" onClick={() => {
        chat.react.resume()
        app.focusField()
      }}>Continue</button>}
    </footer>
  )
}

// Copies a reply, and says for a moment whether that worked.
function Copy({ text }: { text: string }) {
  const [result, setResult] = useState("")
  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(""), 1500)
    return () => clearTimeout(timer)
  }, [result])
  return (
    <>
      <IconButton label="Copy reply" icon={CopyIcon} onClick={() => void navigator.clipboard.writeText(text).then(() => setResult("Copied"), () => setResult("Could not copy"))} />
      <span role="status">{result}</span>
    </>
  )
}

// A group stays folded, so the text below keeps its place. Only a failed command opens it, until the reader decides.
function Tools({ chat: { conversation }, group }: { chat: Chat; group: ToolGroup }) {
  const { calls, open: chosen } = useStore(group.state), states = useStore(useMemo(() => all(calls.map(({ state }) => state)), [calls])), [only] = calls
  if (only && calls.length === 1) return <div className="tools"><Call conversation={conversation} call={only} /></div>
  const failed = states.filter(({ status }) => status === "failed").length, open = group.touched ? chosen : failed > 0
  const toggle = () => {
    // The store counts a running group as open, and it reports only what changes.
    group.state.patch({ open })
    conversation.toggle(group, !open)
  }
  return (
    <div className="tools">
      <button type="button" className="fold" aria-expanded={open} onClick={toggle}>
        <Sign state={states.some(({ status }) => status === "inProgress") ? "working" : failed ? "failed" : "finished"} />{count(calls.length, "tool call")}{failed > 0 && <span className="state" data-state="failed">{failed} failed</span>}<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <ul role="list" className="branches">{calls.map((call) => <li key={call.key}><Call conversation={conversation} call={call} /></li>)}</ul>}
    </div>
  )
}

const signs = { completed: "finished", inProgress: "working", pending: "queued" } as const

function PlanView({ chat: { conversation }, plan }: { chat: Chat; plan: Plan }) {
  const { steps, done, open } = useStore(plan.state)
  return (
    <div className="tools">
      <button type="button" className="fold" aria-expanded={open} onClick={() => conversation.toggle(plan, !open)}>
        <Sign state={done < steps.length ? "working" : "finished"} share={done / steps.length} />Plan · {done} of {steps.length} steps<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <ol role="list" className="branches">{steps.map(({ step, status }, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- Two steps can have the same text, and only their place tells them apart.
        <li key={i} className="step" data-status={status}><Sign state={signs[status]} />{step}<span className="unseen">, {stepWords[status]}</span></li>
      ))}</ol>}
    </div>
  )
}
