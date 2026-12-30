import { CaretRightIcon, CopyIcon, PencilSimpleIcon } from "@phosphor-icons/react"
import { Fragment, memo, useEffect, useMemo, useState } from "react"
import { duration } from "../lib/activity"
import { Markdown as Document } from "../lib/markdown"
import { agentWords, count, stepWords } from "../lib/words"
import { IconButton } from "../parts/Button"
import { Guard } from "../parts/Guard"
import { useValue } from "../parts/hooks"
import { Markdown } from "../parts/Markdown"
import { Sign } from "../parts/Sign"
import type { Member } from "../state/agents"
import { all } from "../state/all"
import type { Inquiry } from "../state/approvals"
import type { Conversation, Ending, Entry, Heading, Message, Plan, ToolGroup } from "../state/conversation"
import type { HandoffResult } from "../state/handoffs"
import type { Receipt } from "../state/recall"
import type { Readable } from "../state/store"
import { useStore } from "../state/use"
import { useApp } from "./app"
import { Call } from "./Call"
import { CommandView } from "./CommandView"
import { TaskReport } from "./TaskReport"

// Whether the Orchestrator added this in its turn. The user can answer and write while a reply still grows.
const own = (entry: Entry) => !["note", "switch", "receipt", "handoff", "inquiry", "command"].includes(entry.type) && !(entry.type === "message" && entry.role === "user")

interface EntriesProps {
  conversation: Conversation
  list: Readable<readonly Entry[]>
  // An earlier chat, only to be read. Its agents are gone.
  closed: boolean
}

export function Entries({ conversation, list, closed }: EntriesProps) {
  const { agents } = useApp(), entries = useStore(list), settled = useStore(agents.settled), finished = useStore(agents.took)
  const running = useValue(conversation.status, ({ phase }) => phase !== ""), last = conversation.live.get().at(-1) ?? conversation.past.get().at(-1), growing = running ? entries.findLast(own) : null
  return entries.map((entry) => {
    const members = closed ? undefined : settled.get(entry.key), took = entry.type !== "ending" ? undefined : closed ? entry.ms : finished.get(entry.key)
    return (
      <Fragment key={entry.key}>
        <Guard fallback={<p className="quiet note">An error hides this part of the conversation.</p>}>
          <EntryView conversation={conversation} entry={entry} took={took} last={!closed && entry === last} closed={closed} grows={entry === growing} />
        </Guard>
        {members && <Settled members={members} />}
      </Fragment>
    )
  })
}

// The agents that were done at this point. Each name opens the report about its task.
function Settled({ members }: { members: readonly Member[] }) {
  const [open, setOpen] = useState("")
  return (
    <div className="settled mono">
      {(["finished", "failed", "stopped"] as const).map((state) => {
        const those = members.filter((member) => member.state === state)
        return those.length > 0 && (
          <p key={state}><Sign state={state} /><span><span className="strong">{count(those.length, "agent")}{" " + agentWords[state].toLowerCase()}</span>{" "}
            {those.map(({ key, title }, i) => (
              <Fragment key={key}>{i > 0 && ", "}<button type="button" className="name" aria-expanded={open === key} onClick={() => setOpen(open === key ? "" : key)}>{title}</button></Fragment>
            ))}
          </span></p>
        )
      })}
      {open && <TaskReport task={open} />}
    </div>
  )
}

interface EntryProps {
  conversation: Conversation
  entry: Entry
  // How long the work took that ends here.
  took: number | undefined
  last: boolean
  closed: boolean
  // More of it can still arrive.
  grows: boolean
}

const EntryView = memo(function EntryView({ conversation, entry, took, last, closed, grows }: EntryProps) {
  switch (entry.type) {
    case "message": return entry.role === "user" ? <Said message={entry} closed={closed} /> : <Reply message={entry} grows={grows} />
    case "heading": return <Turn heading={entry} />
    case "tools": return <Tools conversation={conversation} group={entry} />
    case "plan": return <PlanView conversation={conversation} plan={entry} />
    case "command": return <CommandView conversation={conversation} command={entry} />
    case "ending": return <End ending={entry} took={took} last={last} />
    case "receipt": return <Notes receipt={entry.receipt} />
    case "handoff": return <HandoffView result={entry.result} />
    case "inquiry": return <Answers inquiry={entry.inquiry} />
    case "note": return <p className="quiet note">{entry.text}</p>
    case "switch": return <Switched change={entry} />
  }
})

// What the user wrote, behind the prompt of the message field.
function Said({ message: { sent, state }, closed }: { message: Message; closed: boolean }) {
  const { session } = useApp(), { shown } = useStore(state)
  return (
    <>
      <h2 className="unseen">You</h2>
      <div className="said">
        <span className="prompt" />{shown}
        {!closed && sent?.id && <IconButton label="Correct" icon={PencilSimpleIcon} tabIndex={0} aria-label="Correct this message" onClick={() => session.correct(sent.id, shown)} />}
        {sent?.about && <p className="quiet small">{sent.about}</p>}
      </div>
    </>
  )
}

// A screen reader waits until the text is complete.
function Reply({ message, grows }: { message: Message; grows: boolean }) {
  const { shown, plain } = useStore(message.state)
  return <div className="reply" aria-busy={grows}>{plain ? <p className="plain">{shown}</p> : <Markdown tree={message.document} />}</div>
}

const causes: Record<string, string> = { done: "Result from", question: "Question about", failed: "Error from", note: "Note from" }

// Who speaks, or which agent the Orchestrator answers to. That one opens the report about its task. The message box shows the
// model, so only another one stands here.
function Turn({ heading: { model, effort, cause } }: { heading: Heading }) {
  const { agents, session } = useApp(), [open, setOpen] = useState(false), names = useStore(agents.names)
  const used = useValue(session.state, (state) => state.models.find(({ id }) => id === state.model)?.name ?? "")
  const [first, ...others] = cause.filter(({ from }) => from !== "heldout"), task = first && names[first.from]
  if (first) return (
    <>
      <h2 className="turn">{(first.status === "failed" ? causes["failed"] : causes[first.kind]) ?? "Message from"}{" "}
        {task ? <button type="button" className="name" aria-expanded={open} onClick={() => setOpen(!open)}>{task.title}</button> : "an agent"}
        {others.length > 0 && <span className="quiet small">and {count(others.length, "more message")}</span>}
      </h2>
      {open && task && <TaskReport task={task.key} />}
    </>
  )
  const about = [model !== used && model, effort.includes(" · ") && effort.split(" · ").at(-1)].filter(Boolean).join(" · ")
  return <h2 className="turn">Orchestrator{about && <span className="quiet small">{about}</span>}</h2>
}

// Below a reply that broke off, or that ends the work. While agents go on, a reply is no end, so it can only be copied.
function End({ ending: { status, text, usage, copy, prompt, reason }, took, last }: { ending: Ending } & Pick<EntryProps, "took" | "last">) {
  const app = useApp(), complete = status === "completed", ends = !complete || took !== undefined
  if (!ends && !copy) return null
  return (
    <>
      {reason && <p className="reason">{reason}</p>}
      <footer className="ending small quiet">
        {ends && <span title={usage}>{complete && took !== undefined ? "Worked for " + (took < 1000 ? "<1s" : duration(took)) : text}</span>}
        {copy && <Copy text={copy} />}
        {prompt && last && <button type="button" className="button" onClick={() => {
          app.session.restore(prompt)
          app.focusField()
        }}>Restore prompt</button>}
      </footer>
    </>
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
function Tools({ conversation, group }: { conversation: Conversation; group: ToolGroup }) {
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

function PlanView({ conversation, plan }: { conversation: Conversation; plan: Plan }) {
  const { steps, done, open } = useStore(plan.state)
  return (
    <div className="tools">
      <button type="button" className="fold" aria-expanded={open} onClick={() => conversation.toggle(plan, !open)}>
        <Sign state={done < steps.length ? "working" : "finished"} share={done / steps.length} />Plan · {done} of {steps.length} steps<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <ol role="list" className="branches">{steps.map(({ step, status }, i) => (
        <li key={i} className="step" data-status={status}><Sign state={signs[status]} />{step}<span className="unseen">, {stepWords[status]}</span></li>
      ))}</ol>}
    </div>
  )
}

// The questions of the Orchestrator that are answered or gone. An open one stands above the message box.
function Answers({ inquiry }: { inquiry: Inquiry }) {
  const { state, answers } = useStore(inquiry.state)
  return state !== "open" && inquiry.request.questions.map(({ id, question }) => (
    <Fragment key={id}>
      <div className="reply"><p><strong>{question}</strong></p></div>
      {answers[id] ? <><h2 className="unseen">You</h2><div className="said"><span className="prompt" />{answers[id]}</div></> : <p className="quiet note">{state === "closed" ? "Closed without an answer." : "Skipped."}</p>}
    </Fragment>
  ))
}

// Another model leads from here on. What it started from opens below the line.
function Switched({ change: { from, to, text, why } }: { change: Extract<Entry, { type: "switch" }> }) {
  const [open, setOpen] = useState(false), document = useMemo(() => {
    const tree = new Document()
    tree.update(text)
    tree.format()
    return tree
  }, [text])
  return (
    <>
      <div className="tools"><button type="button" className="fold" tabIndex={0} aria-expanded={open} onClick={() => setOpen(!open)}><Sign state="finished" />{to} took over from {from} · {why ? "record by Heldout" : "briefing"}<CaretRightIcon size={12} className="caret" /></button></div>
      {open && <section className="briefing" aria-label={why ? "Record by Heldout" : "Briefing from " + from}>
        {why && <p className="quiet">{from} wrote no briefing. {why} Heldout put this record together from the stored chat.</p>}
        <div className="reply"><Markdown tree={document} /></div>
      </section>}
    </>
  )
}

// The saved notes that went out with a message.
function Notes({ receipt: { title, notes } }: { receipt: Receipt }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="tools">
      <button type="button" className="fold" aria-expanded={open} onClick={() => setOpen(!open)}><Sign state="finished" />{title}<CaretRightIcon size={12} className="caret" /></button>
      {open && <ul role="list" className="branches">{notes.map((sent) => <li key={sent.note.id}><SentNote sent={sent} /></li>)}</ul>}
    </div>
  )
}

const rated = { "": "", sending: "", helpful: "Marked helpful", unhelpful: "Marked not helpful", failed: "Could not rate this note. Check Personalization." }

function SentNote({ sent }: { sent: Receipt["notes"][0] }) {
  const { recall } = useApp().session, rating = useStore(sent.rating)
  return (
    <div className="sent-note">
      <span>{sent.note.text}{sent.note.why && <span className="quiet"> {sent.note.why.join(" · ")}</span>}</span>
      <span role="status" className="quiet">{rated[rating]}</span>
      {!rating && <><button type="button" className="button" onClick={() => void recall.rate(sent, "helpful")}>Helpful</button><button type="button" className="button" onClick={() => void recall.rate(sent, "unhelpful")}>Not helpful</button></>}
    </div>
  )
}

// What another client answered. The Orchestrator gets it only if the user shares it.
function HandoffView({ result }: { result: HandoffResult }) {
  const app = useApp(), state = useStore(result.state)
  return (
    <section className="handoff" aria-label="Result of the handoff">
      <p className="plain">{result.text}</p>
      <div className="answers">
        {state === "shared" ? <span className="quiet">The Orchestrator has this result.</span> : <button type="button" className="button main" disabled={state === "sending"} onClick={() => void app.session.shareHandoff(result)}>Send to the Orchestrator</button>}
        {state === "open" && <button type="button" className="button" onClick={() => app.confirmation.set({
          title: "Dismiss this result?", text: "The Orchestrator does not get it, and it is deleted.", act: "Dismiss", run: () => void app.session.dismissHandoff(result),
        })}>Dismiss</button>}
      </div>
    </section>
  )
}
