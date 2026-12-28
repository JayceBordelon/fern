import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon } from "@phosphor-icons/react"
import type { Flight } from "@app/lib/flights"
import { disc, small, trace, type Rail, type Side, type Spot } from "../lib/rail"
import { letterWords } from "../lib/words"

const radius = 9, air = 4
const arrows = { left: ArrowRightIcon, right: ArrowLeftIcon, above: ArrowDownIcon, below: ArrowUpIcon } satisfies Record<Side, unknown>

// The lines between the agents. A message draws over them from its sender to its receiver and rests there with a word.
export function Wires({ rail: { spots, lines, height }, flights }: { rail: Rail; flights: readonly Flight[] }) {
  const ways = flights.flatMap((flight) => (flight.route?.paths ?? []).flatMap(({ keys }) => {
    const from = spots.get(keys[0]!), to = spots.get(keys.at(-1)!)
    if (!from || !to || from === to) return []
    return { flight, to, ...trace(from, to, (to.depth > 1 ? small : disc) / 2 + air + radius) }
  }))
  return (
    <div className="wires" aria-hidden>
      <svg width="100%" height={height}>
        {lines.map(({ key, x, y, path }) => <path key={key} className="line" d={path} style={{ transform: `translate(${x}px, ${y}px)` }} />)}
        {ways.map(({ flight, path }) => <path key={flight.id} className="way" data-phase={flight.phase} data-still={flight.still || undefined} pathLength={1} d={path} />)}
      </svg>
      {ways.map((way, i) => {
        const { flight, to, path } = way, newest = !ways.slice(i + 1).some((later) => later.to === to && later.flight.phase !== "moving")
        if (flight.phase === "moving" || to.depth > 1)
          return <span key={flight.id} className="puck" data-phase={flight.phase} data-still={flight.still || undefined} style={{ offsetPath: `path("${path}")` }}><ArrowRightIcon size={12} /></span>
        return newest && <Letter key={flight.id} to={to} side={way.side} flight={flight} />
      })}
    </div>
  )
}

function Letter({ to, side, flight }: { to: Spot; side: Side; flight: Flight }) {
  const Arrow = arrows[side], word = letterWords[flight.message.kind], edge = disc / 2 + air
  return (
    <span className="letter" data-side={side} data-phase={flight.phase} style={{ left: to.x + (side === "left" ? -edge : edge), top: to.y - radius }}>
      <Arrow size={12} />{word}
    </span>
  )
}
