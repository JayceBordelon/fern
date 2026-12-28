import { memo, useMemo, useRef, type KeyboardEvent } from "react"
import type { Flight } from "@app/lib/flights"
import { useStore } from "@app/state/use"
import { arrange, disc, small, type Spot } from "../lib/rail"
import { letterWords, span } from "../lib/words"
import { Mark } from "../parts/Mark"
import { State } from "../parts/State"
import { useElapsed, useStreamed, useWidth } from "../parts/hooks"
import { useApp } from "../state/app"
import type { Agent } from "../state/agents"
import type { Chat } from "../state/chat"
import { Wires } from "./Wires"
import "./agents.css"

// Everybody who works on this chat, joined by the lines on which their messages travel.
export function Agents({ chat }: { chat: Chat }) {
  const app = useApp(), list = useStore(chat.agents.list), flights = useStore(chat.agents.flights), { view } = useStore(chat.panel)
  const box = useRef<HTMLDivElement>(null), width = useWidth(box)
  const rail = useMemo(() => arrange(list.map(({ key, row }) => ({ key, parent: row.get().parent })), width), [list, width])
  const order = useMemo(() => [...rail.spots.values()].sort((a, b) => a.top - b.top || a.left - b.left), [rail])
  const focused = view && rail.spots.has(view.agent) ? view.agent : "lead"

  // The row is one stop for Tab. The arrow keys move inside it.
  function move(event: KeyboardEvent) {
    const cells = [...box.current!.querySelectorAll<HTMLElement>("[role=treeitem]")], at = cells.indexOf(document.activeElement as HTMLElement)
    const now = order[at]
    if (!now) return
    const near = (below: boolean) => order.filter(({ top }) => (below ? top > now.top : top < now.top))
      .sort((a, b) => Math.abs(a.top - now.top) - Math.abs(b.top - now.top) || Math.abs(a.x - now.x) - Math.abs(b.x - now.x))[0]
    const next = { ArrowRight: order[at + 1], ArrowLeft: order[at - 1], ArrowDown: near(true), ArrowUp: near(false), Home: order[0], End: order.at(-1) }[event.key]
    if (!(event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End")) return
    event.preventDefault()
    if (next) cells[order.indexOf(next)]!.focus()
  }

  return (
    <div ref={box} className="agents" data-tight={rail.tight || undefined} style={{ height: rail.height }} role="tree" aria-label="Agents" aria-orientation="horizontal" onKeyDown={move}>
      <Wires rail={rail} flights={flights} />
      {order.map((spot) => {
        const agent = chat.agents.get(spot.key)!
        return <Cell key={spot.key} agent={agent} chat={chat} spot={spot} open={view?.agent === spot.key} stop={focused === spot.key}
          news={spot.depth > 1 ? landed(flights, spot.key) : ""} show={app.show} />
      })}
    </div>
  )
}

// The word of a message that has just reached an agent below another one. Its line is too short to carry it.
const landed = (flights: readonly Flight[], key: string) => {
  const flight = flights.findLast(({ phase, message: { to } }) => phase !== "moving" && to === key)
  return flight ? letterWords[flight.message.kind]! : ""
}

interface CellProps {
  agent: Agent
  chat: Chat
  spot: Spot
  open: boolean
  stop: boolean
  news: string
  show: (agent: string) => void
}

const Cell = memo(function Cell({ agent, chat, spot, open, stop, news, show }: CellProps) {
  const row = useStore(agent.row), { room } = spot, child = spot.depth > 1, say = useStreamed(news || row.say, chat.time), time = useElapsed(row, chat.time, span)
  const { title, model } = row
  return (
    <button type="button" role="treeitem" className="cell" aria-level={spot.depth + 1} aria-selected={open} tabIndex={stop ? 0 : -1}
      data-child={child || undefined} data-holds={spot.holds || undefined} data-room={room} data-sign={row.sign || undefined} data-state={row.state}
      style={{ width: spot.width, height: spot.height, transform: `translate(${spot.left}px, ${spot.top}px)` }} onClick={() => show(agent.key)}>
      <Mark row={row} size={child ? small : disc} />
      <span className="cell-text">
        <span className="cell-name"><b title={`${title}, ${model}`}>{title}</b>{room === "wide" && <span className="quiet">{model}</span>}</span>
        <State row={row} time={agent === chat.agents.lead ? "" : time} />
        <span className="cell-say cut" title={row.say}>{say}</span>
        {room === "tall" && <span className="quiet cut">{model}</span>}
      </span>
    </button>
  )
})
