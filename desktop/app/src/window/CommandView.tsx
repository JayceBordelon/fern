import { ArrowsOutSimpleIcon, CaretRightIcon } from "@phosphor-icons/react"
import { commandOutcome, commandSigns, linked } from "../lib/command"
import { IconButton } from "../parts/Button"
import { Sign } from "../parts/Sign"
import type { Command, Conversation } from "../state/conversation"
import { useStore } from "../state/use"
import { useApp } from "./app"
import { Link } from "./Call"

// A command that the user ran after a "!", with what it printed so far.
export function CommandView({ conversation, command }: { conversation: Conversation; command: Command }) {
  const { screens, session } = useApp(), { row, open } = useStore(command.state), { status, outcome, note } = commandOutcome(row)
  const state = commandSigns[status], folds = !!row.output || !!note
  const stop = () => void session.stopCommand(row.id)
  const line = <><Sign state={state} /><span className="cut">{row.command}</span><span className="call-end state" data-state={state}>{outcome}</span></>
  return (
    <div className="tools command">
      <h2 className="unseen">Command</h2>
      <div className="command-line">
        {folds ? <button type="button" className="fold call" aria-expanded={open} onClick={() => conversation.toggle(command, !open)}>{line}<CaretRightIcon size={12} className="caret" /></button> : <div className="fold call">{line}</div>}
        {row.status === "running" && <button type="button" className="button" onClick={stop}>Stop command</button>}
        {row.output && <IconButton label="Open the output" icon={ArrowsOutSimpleIcon} side="top" tabIndex={0} onClick={() => screens.open("output", { command: command.state, stop })} />}
      </div>
      {open && row.output && <pre className="output" role="group" aria-label="Output" tabIndex={0}>{linked(row.output).map((piece, i) => (
        typeof piece === "string" ? piece : <Link key={i} href={piece.href}>{piece.href}</Link>
      ))}</pre>}
      {open && note && <p className="quiet">{note}</p>}
    </div>
  )
}
