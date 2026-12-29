import { CaretRightIcon } from "@phosphor-icons/react"
import { memo } from "react"
import type { CallStatus } from "@app/bridge/data"
import { duration } from "@app/lib/activity"
import type { Conversation, ToolCall } from "@app/state/conversation"
import { useStore } from "@app/state/use"
import type { AgentState } from "../lib/words"
import { Printed, Sign } from "../parts/Sign"

const states: Partial<Record<CallStatus, AgentState>> = { inProgress: "working", failed: "failed", declined: "queued", interrupted: "queued" }
const ends: Partial<Record<CallStatus, string>> = { failed: "failed", declined: "stopped", interrupted: "stopped" }

// One tool call of the Orchestrator. Its line says what it did, and what it printed opens below.
export const Call = memo(function Call({ conversation, call }: { conversation: Conversation; call: ToolCall }) {
  const { operation: { label, detail }, status, open, call: { report, durationMs: ms = 0 } } = useStore(call.state)
  const state = states[status] ?? "finished"
  const row = <><Sign state={state} /><span className="call-name">{label}</span>{status === "inProgress" ? <Printed text={detail} /> : <span className="cut">{detail}</span>}<span className="call-end number state" data-state={state}>{ends[status] ?? (ms < 1000 ? "" : duration(ms))}</span></>
  if (!report) return <div className="fold call">{row}</div>
  return (
    <>
      <button type="button" className="fold call" aria-expanded={open} onClick={() => conversation.toggle(call, !open)}>
        {row}<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <pre className="output" role="group" aria-label="Output" tabIndex={0}>{report}</pre>}
    </>
  )
})
