import { CaretRightIcon } from "@phosphor-icons/react"
import { memo, useContext, useEffect, useState } from "react"
import type { CallStatus } from "../bridge/data"
import { duration, type Detail } from "../lib/activity"
import { changedLine, editPaths } from "../lib/diff"
import type { AgentState } from "../lib/words"
import { Diff } from "../parts/Code"
import { LinkContext } from "../parts/Markdown"
import { Printed, Sign } from "../parts/Sign"
import type { Conversation, ToolCall } from "../state/conversation"
import type { Edit } from "../state/edits"
import type { Readable } from "../state/store"
import { useStore } from "../state/use"
import { useApp } from "./app"

const states: Partial<Record<CallStatus, AgentState>> = { inProgress: "working", failed: "failed", declined: "stopped", interrupted: "stopped" }
const ends: Partial<Record<CallStatus, string>> = { failed: "failed", declined: "declined", interrupted: "stopped" }

// One tool call of the Orchestrator. Its line says what it did, and everything known about it opens below.
export const Call = memo(function Call({ conversation, call }: { conversation: Conversation; call: ToolCall }) {
  const { operation, preview, status, open, details, result, call: { args, report, durationMs: ms = 0 } } = useStore(call.state)
  const state = states[status] ?? "finished", running = status === "inProgress"
  // The line shows these itself.
  const more = details.filter(({ key }) => !["Duration", "Tool", "Result"].includes(key) && !("Command" === key && operation.command === preview))
  const row = <><Sign state={state} /><span className="call-name">{operation.label}</span>{running ? <Printed text={preview} /> : <span className="cut">{preview}</span>}<span className="call-end number state" data-state={state}>{running && result !== "Running" ? result : ends[status] ?? (ms < 1000 ? "" : duration(ms))}</span></>
  const paths = status === "completed" ? editPaths(operation, args) : []
  if (!report && !more.length && !paths.length) return <div className="fold call">{row}</div>
  return (
    <>
      <button type="button" className="fold call" aria-expanded={open} onClick={() => conversation.toggle(call, !open)}>
        {row}<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <>
        {more.length > 0 && <dl className="facts">{more.map((detail) => <div key={detail.key}><dt>{detail.label}</dt><dd><Fact detail={detail} /></dd></div>)}</dl>}
        {report && <pre className="output" role="group" aria-label="Output" tabIndex={0}>{report}</pre>}
        {paths.map((path) => <Change key={path} path={path} />)}
      </>}
    </>
  )
})

const Fact = ({ detail }: { detail: Detail }) => ("value" in detail ? detail.value : detail.sources.map(({ title, url }) => (url ? <Link key={url} href={url}>{title || url}</Link> : <span key={title}>{title}</span>)))

export function Link({ href, children }: { href: string; children: string }) {
  const follow = useContext(LinkContext)
  return <button type="button" className="link" onClick={() => follow(href)}>{children}</button>
}

// What the Orchestrator has changed in a file so far. It is read only while it is on screen.
function Change({ path }: { path: string }) {
  const { edits, editor } = useApp(), [edit, setEdit] = useState<Readable<Edit> | null>(null)
  useEffect(() => {
    const watched = edits.watch(path)
    // oxlint-disable-next-line react/set-state-in-effect -- The reader starts with this effect, so there is nothing to draw before.
    setEdit(watched.edit)
    return watched.release
  }, [edits, path])
  function open() {
    const { hunks = [], fresh = -1 } = edit?.get() ?? {}, hunk = hunks[fresh] ?? hunks[0]
    void editor.open({ path, line: hunk && changedLine(hunk) })
  }
  return (
    <div className="change">
      <button type="button" className="link" onClick={open}>{path}</button>
      {edit && <Hunks edit={edit} path={path} />}
    </div>
  )
}

function Hunks({ edit, path }: { edit: Readable<Edit>; path: string }) {
  const shown = useStore(edit)
  if (!shown) return null
  if (shown.problem) return <p className="quiet">{shown.problem}</p>
  if (!shown.hunks.length) return <p className="quiet">No change is left in this file.</p>
  return <div className="hunks" role="region" aria-label={"Changes to " + path} tabIndex={0}><Diff {...shown} /></div>
}
