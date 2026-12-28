// Where the agents stand above the message field, and the lines between them. The Orchestrator comes first, its agents
// follow on the same line, and a second line opens below when they do not fit. What an agent started hangs below it.
export const disc = 26, small = 20

interface Member {
  key: string
  parent: string | null
}

export interface Spot {
  key: string
  // The middle of its mark.
  x: number
  y: number
  left: number
  top: number
  width: number
  height: number
  // 0 for the Orchestrator, 1 for its agents, more for what those started.
  depth: number
  parent?: Spot
  // A line goes down from its mark, so its text stands to the right of that line.
  holds: boolean
  // What there is room for: the model beside the name, below it or not at all.
  room: "wide" | "tall" | "short"
}

// It starts at the middle of a mark and moves with that mark.
export interface Line {
  key: string
  x: number
  y: number
  path: string
}

export interface Rail {
  spots: ReadonlyMap<string, Spot>
  lines: readonly Line[]
  height: number
  // Not enough room for the sign of a state beside its word and the time.
  tight: boolean
}

const narrowest = 104, signed = 113, inline = 150, widest = 220
// How much more a column takes when a line goes down beside its text.
const indent = 22
const heights = { wide: 82, tall: 98, short: 82 }
// A line of its own for each agent that another one started.
const lane = 28, laneWide = 400, step = 28, between = 10, corner = 8

export function arrange(members: readonly Member[], width: number): Rail {
  const [lead] = members, below = new Map<string, Member[]>()
  const spots = new Map<string, Spot>()
  if (!lead || width <= 0) return { spots, lines: [], height: 0, tight: false }
  for (const member of members) if (member.parent) below.set(member.parent, [...(below.get(member.parent) ?? []), member])
  const row = [lead, ...(below.get(lead.key) ?? [])], most = Math.max(2, Math.floor(width / narrowest))
  const rows = Math.ceil(row.length / most), columns = Math.ceil(row.length / rows)
  const holds = row.map(({ key }, i) => (i ? below.has(key) : rows > 1))
  const more = Array.from({ length: columns }, (_, column) => (holds.some((held, i) => held && i % columns === column) ? indent : 0))
  const cell = Math.min(widest, (width - more.reduce<number>((sum, one) => sum + one, 0)) / columns)
  const room = cell >= inline ? "wide" : rows > 1 ? "short" : "tall"
  const lines: Line[] = [], middle = disc / 2, edges = [0]
  for (const one of more) edges.push(edges.at(-1)! + cell + one)
  let top = 0

  // Everything below one agent, one lane each. Returns how many lanes that takes.
  function hang(parent: Spot, from: number, right: number, used = 0): number {
    for (const { key } of below.get(parent.key) ?? []) {
      const x = parent.x + step, y = from + used * lane + lane / 2, left = x - small / 2, width = right - left
      const spot: Spot = {
        key, x, y, left, top: y - lane / 2, width, height: lane, depth: parent.depth + 1, parent, holds: false,
        room: width < laneWide ? "short" : "wide",
      }
      spots.set(key, spot)
      const down = y - parent.y
      lines.push({ key, x: parent.x, y: parent.y, path: `M0 0V${down - corner}Q0 ${down} ${corner} ${down}H${step}` })
      used = hang(spot, from, right, used + 1)
    }
    return used
  }

  for (let first = 0; first < row.length; first += columns) {
    const part = row.slice(first, first + columns), y = top + middle, text = top + heights[room]
    const placed = part.map(({ key }, i): Spot => {
      const left = Math.round(edges[i]!), width = Math.round(edges[i + 1]!) - left
      return { key, x: left + middle, y, left, top, width, height: heights[room], depth: first + i ? 1 : 0, holds: holds[first + i]!, room }
    })
    for (const spot of placed) spots.set(spot.key, spot)
    if (part.length > 1) lines.push({ key: "row " + first, x: middle, y, path: `M0 0H${placed.at(-1)!.x - middle}` })
    let lanes = 0
    placed.forEach((spot, i) => {
      if (!spot.depth) return
      const next = placed.slice(i + 1).find(({ holds }) => holds)
      lanes = Math.max(lanes, hang(spot, text, next?.left ?? width))
    })
    top = text + lanes * lane + between
    if (first + columns >= row.length && rows > 1) lines.push({ key: "down", x: middle, y: middle, path: `M0 0V${y - middle}` })
  }
  return { spots, lines, height: top - between, tight: cell < signed }
}

type Point = [x: number, y: number]
export type Side = "left" | "right" | "above" | "below"

// Up from an agent to the line of the Orchestrator.
const climb = (spot: Spot): Spot[] => (spot.depth > 1 ? [spot, ...climb(spot.parent!)] : [spot])

// The way of a message along the lines, and the side on which it reaches the receiver. It stops `gap` before the middle
// of the mark.
export function trace(from: Spot, to: Spot, gap: number): { path: string; side: Side } {
  const up = climb(from), down = climb(to), shared = up.find((spot) => down.includes(spot))
  const points: Point[] = [[from.x, from.y]]
  const go = (x: number, y: number) => {
    const [lastX, lastY] = points.at(-1)!
    if (x !== lastX || y !== lastY) points.push([x, y])
  }
  for (const spot of up.slice(0, shared ? up.indexOf(shared) : -1)) {
    go(spot.parent!.x, spot.y)
    go(spot.parent!.x, spot.parent!.y)
  }
  if (!shared) {
    const start = up.at(-1)!, end = down.at(-1)!
    if (start.y !== end.y) {
      go(disc / 2, start.y)
      go(disc / 2, end.y)
    }
    go(end.x, end.y)
  }
  for (const spot of down.slice(0, shared ? down.indexOf(shared) : -1).reverse()) {
    go(spot.parent!.x, spot.y)
    go(spot.x, spot.y)
  }
  const [x, y] = points.at(-1)!, [beforeX, beforeY] = points.at(-2) ?? [x, y]
  const side: Side = beforeY < y ? "above" : beforeY > y ? "below" : beforeX < x ? "left" : "right"
  points[points.length - 1] = [
    x + (side === "left" ? -gap : side === "right" ? gap : 0),
    y + (side === "above" ? -gap : side === "below" ? gap : 0),
  ]
  return { path: round(points), side }
}

// The same corners as the lines between the agents.
function round(points: readonly Point[]) {
  let path = `M${points[0]![0]} ${points[0]![1]}`
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i]!, next = points[i + 1]
    if (!next) return path + `L${x} ${y}`
    const [beforeX, beforeY] = points[i - 1]!
    const cut = Math.min(corner, Math.hypot(x - beforeX, y - beforeY) / 2, Math.hypot(next[0] - x, next[1] - y) / 2)
    const toward = ([toX, toY]: Point): Point => [x + Math.sign(toX - x) * cut, y + Math.sign(toY - y) * cut]
    const [inX, inY] = toward([beforeX, beforeY]), [outX, outY] = toward(next)
    path += `L${inX} ${inY}Q${x} ${y} ${outX} ${outY}`
  }
  return path
}
