import {
  CaretRightIcon, FileTextIcon, GlobeIcon, MagnifyingGlassIcon, PencilSimpleIcon, TerminalIcon, TreeStructureIcon, WrenchIcon, type Icon,
} from "@phosphor-icons/react"
import { memo } from "react"
import type { CallStatus } from "@app/bridge/data"
import { duration } from "@app/lib/activity"
import type { Conversation, ToolCall } from "@app/state/conversation"
import { useStore } from "@app/state/use"

const icons: Record<string, Icon> = {
  read: FileTextIcon, write: PencilSimpleIcon, edit: PencilSimpleIcon, fileChange: PencilSimpleIcon, grep: MagnifyingGlassIcon,
  glob: MagnifyingGlassIcon, commandExecution: TerminalIcon, webSearch: GlobeIcon, webfetch: GlobeIcon, collabAgentToolCall: TreeStructureIcon,
}

const ends: Partial<Record<CallStatus, string>> = { failed: "Failed", declined: "Stopped", interrupted: "Stopped" }

// One tool call of the Orchestrator. Its row says what it did, and what it printed opens below. The line at the end of the
// conversation says that it still runs.
export const Call = memo(function Call({ conversation, call }: { conversation: Conversation; call: ToolCall }) {
  const { operation: { icon, label, detail }, status, open, call: { report, durationMs: ms = 0 } } = useStore(call.state), Sign = icons[icon] ?? WrenchIcon
  const row = <><Sign /><span className="call-name">{label}</span><span className="mono cut">{detail}</span><span className="call-end small number">{ends[status] ?? (ms < 1000 ? "" : duration(ms))}</span></>
  if (!report) return <div className="fold call" data-status={status}>{row}</div>
  return (
    <>
      <button type="button" className="fold call" data-status={status} aria-expanded={open} onClick={() => conversation.toggle(call, !open)}>
        {row}<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <pre className="output" role="group" aria-label="Output" tabIndex={0}>{report}</pre>}
    </>
  )
})
