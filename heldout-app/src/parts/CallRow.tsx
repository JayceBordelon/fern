import {
  CaretRightIcon, FileTextIcon, GlobeIcon, MagnifyingGlassIcon, PencilSimpleIcon, TerminalIcon, TreeStructureIcon, WrenchIcon, type Icon,
} from "@phosphor-icons/react"
import type { CallStatus } from "@app/bridge/data"
import { duration, type Operation } from "@app/lib/activity"

const icons: Record<string, Icon> = {
  read: FileTextIcon, write: PencilSimpleIcon, edit: PencilSimpleIcon, fileChange: PencilSimpleIcon, grep: MagnifyingGlassIcon,
  glob: MagnifyingGlassIcon, commandExecution: TerminalIcon, webSearch: GlobeIcon, webfetch: GlobeIcon, collabAgentToolCall: TreeStructureIcon,
}

interface CallRowProps {
  operation: Operation
  status: CallStatus
  output: string
  ms?: number
  open: boolean
  onToggle: (open: boolean) => void
  // Shows what the call changed. Such a row has no output of its own.
  onShow?: () => void
}

// One tool call. Its row says what it did, and what it printed opens below.
export function CallRow({ operation: { icon, label, detail }, status, output, ms, open, onToggle, onShow }: CallRowProps) {
  const Icon = icons[icon] ?? WrenchIcon, bad = status === "failed" || status === "declined" || status === "interrupted"
  const result = bad ? (status === "failed" ? "Failed" : "Stopped") : status === "inProgress" ? "Running" : ms && ms >= 1000 ? duration(ms) : ""
  const row = <><Icon /><span className="call-name">{label}</span><span className="mono cut">{detail}</span><span className="call-end small number">{result}</span></>
  if (onShow) return <button type="button" className="fold call" data-status={status} title="Show the change" onClick={onShow}>{row}<CaretRightIcon size={12} /></button>
  if (!output) return <div className="fold call" data-status={status} data-plain>{row}</div>
  return (
    <>
      <button type="button" className="fold call" data-status={status} aria-expanded={open} onClick={() => onToggle(!open)}>
        {row}<CaretRightIcon size={12} className="caret" />
      </button>
      {open && <pre className="output">{output}</pre>}
    </>
  )
}
