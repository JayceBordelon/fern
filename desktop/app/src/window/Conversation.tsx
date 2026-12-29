import { memo, useContext, useEffect, useRef, useState } from "react"
import { editPaths } from "../lib/diff"
import { commandOutcome, linked } from "../lib/command"
import { Diff } from "../parts/Code"
import { LinkContext, Markdown } from "../parts/Markdown"
import { describeCause } from "../state/agents"
import { Command, Message, Plan, ToolCall, ToolGroup, type Ending, type Entry, type Heading } from "../state/conversation"
import type { Edit } from "../state/edits"
import { Follower } from "../state/follow"
import type { HandoffResult } from "../state/handoffs"
import type { Receipt } from "../state/recall"
import type { Readable } from "../state/store"
import { useStore } from "../state/use"
import { useApp } from "./app"
import { InquiryForm } from "./Decisions"

export function Conversation() {
  const { session } = useApp(), { conversation } = session
  const log = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null), [follower, setFollower] = useState<Follower | null>(null)
  useEffect(() => {
    const follower = new Follower(log.current!, content.current!, conversation)
    session.sent = follower.follow
    setFollower(follower)
    return follower.attach()
  }, [session, conversation])
  return (
    <section aria-label="Conversation">
      <div id="log" ref={log} tabIndex={0}>
        <div ref={content}>
          <Entries list={conversation.past} />
          <div role="log"><Entries list={conversation.live} /></div>
          <Status />
        </div>
      </div>
      {follower && <Newest follower={follower} />}
    </section>
  )
}

function Newest({ follower }: { follower: Follower }) {
  return !useStore(follower.following) && <button type="button" onClick={follower.follow}>Newest messages</button>
}

const Entries = ({ list }: { list: Readable<readonly Entry[]> }) => useStore(list).map((entry) => <EntryView key={entry.key} entry={entry} />)

const EntryView = memo(function EntryView({ entry }: { entry: Entry }) {
  switch (entry.type) {
    case "message": return <MessageView message={entry} />
    case "tools": return <Tools group={entry} />
    case "plan": return <PlanView plan={entry} />
    case "command": return <CommandView command={entry} />
    case "heading": return <Turn heading={entry} />
    case "ending": return <End ending={entry} />
    case "note": return <p><small>{entry.text}</small></p>
    case "receipt": return <Notes receipt={entry.receipt} />
    case "handoff": return <Shared result={entry.result} />
    case "inquiry": return <InquiryForm inquiry={entry.inquiry} />
  }
})

function MessageView({ message: { state, document, role, label } }: { message: Message }) {
  const { shown, plain } = useStore(state)
  return (
    <article aria-label={label} data-role={role}>
      {role === "user" || plain ? <p className="plain">{shown}</p> : <Markdown tree={document} />}
    </article>
  )
}

function Turn({ heading: { model, effort, cause, settled } }: { heading: Heading }) {
  const { agents } = useApp(), why = describeCause(cause, useStore(agents.names))
  useStore(settled)
  return <h2>{[model, effort, why?.text].filter(Boolean).join(" · ")}</h2>
}

function End({ ending: { text, usage, copy, prompt, reason } }: { ending: Ending }) {
  const { session } = useApp()
  return (
    <footer>
      <small>{[text, usage].filter(Boolean).join(" · ")}</small>
      {copy && <button type="button" onClick={() => void navigator.clipboard.writeText(copy)}>Copy</button>}
      {prompt && <button type="button" onClick={() => session.restore(prompt)}>Restore prompt</button>}
      {reason && <p>{reason}</p>}
    </footer>
  )
}

// The browser reports every change, also our own, so only a click counts.
const toggled = (state: Readable<{ open: boolean }>, toggle: (open: boolean) => void) => ({ currentTarget }: { currentTarget: HTMLDetailsElement }) => {
  if (currentTarget.open !== state.get().open) toggle(currentTarget.open)
}

function Tools({ group }: { group: ToolGroup }) {
  const { conversation } = useApp().session, { calls, title, open } = useStore(group.state)
  return (
    <details open={open} onToggle={toggled(group.state, (open) => conversation.toggle(group, open))}>
      <summary>{title}</summary>
      <ul>{calls.map((call) => <li key={call.key}><CallView call={call} /></li>)}</ul>
    </details>
  )
}

const CallView = memo(function CallView({ call }: { call: ToolCall }) {
  const { conversation } = useApp().session, { operation, preview, result, details, open, call: { args } } = useStore(call.state)
  return (
    <details open={open} onToggle={toggled(call.state, (open) => conversation.toggle(call, open))}>
      <summary>{operation.label} <code>{preview}</code> <small>{result}</small></summary>
      <dl>
        {details.map((detail) => (
          <div key={detail.key}>
            <dt>{detail.label}</dt>
            {"value" in detail ? <dd><pre>{detail.value}</pre></dd> : detail.sources.map(({ title, url }) => <dd key={url}><Href href={url}>{title || url}</Href></dd>)}
          </div>
        ))}
      </dl>
      {open && editPaths(operation, args).map((path) => <EditDiff key={path} path={path} />)}
    </details>
  )
})

function Href({ href, children }: { href: string; children: string }) {
  const follow = useContext(LinkContext)
  return <button type="button" className="link" onClick={() => follow(href)}>{children}</button>
}

function EditDiff({ path }: { path: string }) {
  const { edits, viewer } = useApp(), [edit, setEdit] = useState<Readable<Edit> | null>(null)
  useEffect(() => {
    const { edit, release } = edits.watch(path)
    setEdit(edit)
    return release
  }, [edits, path])
  return (
    <>
      <button type="button" onClick={() => void viewer.open({ path, view: "diff" })}>Open {path}</button>
      {edit && <EditHunks edit={edit} />}
    </>
  )
}

function EditHunks({ edit }: { edit: Readable<Edit> }) {
  const shown = useStore(edit)
  return shown && (shown.problem ? <p>{shown.problem}</p> : <Diff {...shown} />)
}

function PlanView({ plan }: { plan: Plan }) {
  const { conversation } = useApp().session, { steps, done, open } = useStore(plan.state)
  return (
    <details open={open} onToggle={toggled(plan.state, (open) => conversation.toggle(plan, open))}>
      <summary>Plan · {done} of {steps.length}</summary>
      <ol>{steps.map(({ step, status }, i) => <li key={i} data-status={status}>{step} <small>{status}</small></li>)}</ol>
    </details>
  )
}

function CommandView({ command }: { command: Command }) {
  const { session } = useApp(), { row, open } = useStore(command.state), { outcome, note } = commandOutcome(row)
  return (
    <details open={open} data-role="command" onToggle={toggled(command.state, (open) => session.conversation.toggle(command, open))}>
      <summary><code>{row.command}</code> <small>{outcome}</small></summary>
      <pre>{linked(row.output).map((piece, i) => (typeof piece === "string" ? piece : <Href key={i} href={piece.href}>{piece.href}</Href>))}</pre>
      {note && <p>{note}</p>}
      {row.status === "running" && <button type="button" onClick={() => void session.stopCommand(row.id)}>Stop command</button>}
    </details>
  )
}

function Notes({ receipt: { title, notes } }: { receipt: Receipt }) {
  return <p><small>{title}: {notes.map(({ note }) => note.text).join(" · ")}</small></p>
}

function Shared({ result }: { result: HandoffResult }) {
  const { session } = useApp(), state = useStore(result.state)
  return (
    <article aria-label="Handoff result">
      <p className="plain">{result.text}</p>
      {state !== "shared" && <button type="button" disabled={state === "sending"} onClick={() => void session.shareHandoff(result)}>Share</button>}
      {state === "open" && <button type="button" onClick={() => void session.dismissHandoff(result)}>Dismiss</button>}
    </article>
  )
}

function Status() {
  const { conversation, stop, replace } = useApp().session, { phase, label, elapsed, metrics, canStop, silent } = useStore(conversation.status)
  if (!phase) return null
  return (
    <p id="status">
      <span role="status">{label}</span> <small>{[elapsed, metrics].filter(Boolean).join(" · ")}</small>
      {canStop && <button type="button" onClick={() => void stop()}>Stop</button>}
      {silent && <button type="button" onClick={() => void replace()}>Restart</button>}
    </p>
  )
}
