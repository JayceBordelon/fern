import { memo } from "react"
import type { Flight } from "../lib/flights"
import type { AgentRow, GroupRow, TreeRow } from "../state/agents"
import { useStore } from "../state/use"
import { useApp } from "./app"

export function Agents() {
  const { agents } = useApp(), rows = useStore(agents.rows), { running, queued, finished, foldable, folded, history } = useStore(agents.totals)
  return (
    <aside aria-label="Agents">
      <h2>Agents</h2>
      <p>{running} running · {queued} queued · {finished} finished</p>
      <button type="button" disabled={!foldable} onClick={() => agents.toggleAll()}>{folded ? "Unfold all" : "Fold all"}</button>
      <button type="button" disabled={!finished} onClick={() => agents.toggleHistory()}>{history ? "Hide finished" : "Show finished"}</button>
      <ul id="agents">{rows.map((row) => <Row key={row.key} row={row} />)}</ul>
      <Messages />
      <Details />
      <p role="status" className="quiet">{useStore(agents.announcement)}</p>
    </aside>
  )
}

const Row = memo(function Row({ row }: { row: TreeRow }) {
  return <li data-key={row.key} style={{ marginInlineStart: row.depth + "rem" }}>{row.type === "row" ? <Agent row={row} /> : <Group row={row} />}</li>
})

function Agent({ row }: { row: AgentRow }) {
  const { agents } = useApp(), { key, branch, folded, title, id, role, model, status, progress, step, say, sign, extra, rollup, description } = row
  return (
    <>
      {branch && <button type="button" aria-expanded={!folded} aria-label={"Tasks of " + title} onClick={() => agents.toggle(row)}>{folded ? "+" : "−"}</button>}
      <button type="button" className="link" aria-label={description} data-sign={sign} onClick={() => agents.show(key)}>{title}</button>{" "}
      <small>{[id, role, model, status, extra, progress, step, say, rollup].filter(Boolean).join(" · ")}</small>
    </>
  )
}

function Group({ row }: { row: GroupRow }) {
  const { agents } = useApp()
  return <button type="button" aria-expanded={row.expanded} onClick={() => agents.toggle(row)}>{[row.title, row.recheck].filter(Boolean).join(" · ")}</button>
}

// The messages on their way right now.
function Messages() {
  const flights = useStore(useApp().agents.flights)
  return <ul id="messages" aria-label="Messages between agents">{flights.map((flight) => <Message key={flight.id} flight={flight} />)}</ul>
}

const Message = ({ flight: { phase, count, message: { from, to, kind } } }: { flight: Flight }) =>
  <li data-phase={phase}>{from} → {[to].flat().join(", ")} · {kind}{count > 1 && " × " + count} <small>{phase}</small></li>

function Details() {
  const { agents, viewer } = useApp(), details = useStore(agents.details)
  if (!details) return null
  const { row, brief, result, cost, access, messages } = details
  return (
    <section aria-label={"Details of " + row.title}>
      <h3>{row.title}</h3>
      <button type="button" onClick={agents.close}>Close</button>
      {row.agent && row.agent !== "lead" && <button type="button" onClick={() => void viewer.open({ agent: row.agent, view: "diff", title: row.title })}>Changes</button>}
      <p>{[row.status, access, cost].filter(Boolean).join(" · ")}</p>
      {row.grade && <p>{row.grade.label} · {row.grade.words}</p>}
      {brief && <p className="plain">{brief}</p>}
      {result && <p className="plain">{result}</p>}
      <ul>{messages.map(({ kind, from, to, text }, i) => <li key={i}><small>{kind} · {from} → {to}</small> <span className="plain">{text}</span></li>)}</ul>
    </section>
  )
}
