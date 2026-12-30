// The agents as the lines of a terminal: who stands below whom, the way of a message along the connectors between them, and
// who waits for whom.
import type { AgentState } from "./words"

interface Member {
  key: string
  // Whoever started it.
  parent: string
  state: AgentState
  // The keys of those who have to finish first.
  after: readonly string[]
  // What stands in its second line: its model, and what it does right now.
  model: string
  now: string
}

// Everything stands on the grid of the monospace font. These are the pixels of one character and of one line.
export const cell = 7.2, line = 18

// Whom an agent still waits for.
export const awaited = <M extends Member>({ state, after }: M, members: readonly M[]) =>
  (state === "queued" ? members.filter((other) => after.includes(other.key) && other.state !== "finished") : [])

// A place in the tree.
export interface Spot {
  key: string
  // 0 for the Orchestrator, 1 for its agents, more for what those started.
  depth: number
  // How many lines stand above it. The Orchestrator stands over the first one, so it has -1.
  above: number
  // How many lines it has.
  lines: number
  parent?: Spot
}

export interface Branch<M> extends Spot {
  member: M
  // How many lines up the one before it with the same parent stands, or 0 if it is the first.
  reach: number
  below: readonly Branch<M>[]
}

// `root` is the key of the Orchestrator, which is no member. Those whose work waits for its check share the last line.
export function grow<M extends Member>(root: string, members: readonly M[]) {
  const top: Spot = { key: root, depth: 0, above: -1, lines: 1 }, spots = new Map([[root, top]]), needed = new Set(members.flatMap((member) => awaited(member, members))), rows: Branch<M>[] = []
  let above = 0
  const checks = members.filter(({ state }) => state === "reported")
  const place = (parent: Spot): Branch<M>[] => {
    let before = above
    return members.filter((member) => member.parent === parent.key && !checks.includes(member)).map((member) => {
      // The second line is for its model and what it does. Between two others that wait, one connector arrives above and one leaves below.
      const lines = member.model || member.now || (needed.has(member) && awaited(member, members).length) ? 2 : 1
      const branch = { key: member.key, member, depth: parent.depth + 1, above, lines, parent, reach: above - before, below: [] as Branch<M>[] }
      before = above
      above += lines
      rows.push(branch)
      spots.set(member.key, branch)
      branch.below = place(branch)
      return branch
    })
  }
  const branches = place(top)
  for (const { key } of checks) spots.set(key, { key, depth: 1, above, lines: 1, parent: top })
  if (checks.length) above++
  // `rows` are all of the branches, from the top to the bottom.
  return { branches, rows, checks, spots: spots as ReadonlyMap<string, Spot>, lines: above }
}

type Point = readonly [x: number, y: number]

// The way along the connectors over the agents in `keys`, as the path of an SVG. It is empty if one of them does not show. It
// ends beside the signs, not on them.
export function way(spots: ReadonlyMap<string, Spot>, keys: readonly string[]) {
  const stops = keys.flatMap((key) => spots.get(key) ?? []), points: Point[] = []
  if (stops.length < keys.length) return ""
  stops.forEach((stop, i) => {
    const [x, y] = sign(stop), before = stops[i - 1], after = stops[i + 1]
    if (before) points.push(stop.parent === before ? [sign(before)[0], y] : [x, sign(before)[1]])
    // From one agent to its neighbor, a message does not go up to the one above them.
    if (!(before?.parent === stop && after?.parent === stop)) points.push([x, y])
  })
  const [start, next] = points, end = points.at(-1), last = points.at(-2)
  if (!start || !next || !end || !last) return ""
  return "M" + [toward(start, next), ...points.slice(1, -1), toward(end, last)].map((point) => point.map((n) => +n.toFixed(1)).join(" ")).join("L")
}

const middle = (at: number) => (at + 0.5) * line
const sign = ({ depth, above }: Spot): Point => [(3 * depth + 0.5) * cell, middle(above)]
const toward = ([x, y]: Point, [toX, toY]: Point): Point => [x + Math.sign(toX - x) * line / 2, y + Math.sign(toY - y) * line / 2]

// The middle of a line in pixels, and whose line that is.
interface End {
  key: string
  y: number
}

// A connector at the end of the lines, from the last line of those who are waited for to the first one of those who wait for them.
export interface Wait {
  key: string
  from: readonly End[]
  to: readonly End[]
  // Where the highest one of them is, and the lowest one.
  top: number
  bottom: number
  // Those that would cover each other stand side by side, and 0 is the outermost.
  place: number
}

export function waits(members: readonly Member[], spots: ReadonlyMap<string, Spot>) {
  const groups = new Map<string, Pick<Wait, "from" | "to">>(), found: Wait[] = []
  for (const member of members) {
    const { above = 0 } = spots.get(member.key) ?? {}, others = awaited(member, members), key = others.map((other) => other.key).join(" ")
    const from = others.flatMap((other) => spots.get(other.key) ?? []).map((spot) => ({ key: spot.key, y: middle(spot.above + spot.lines - 1) }))
    if (key) groups.set(key, { from, to: [...(groups.get(key)?.to ?? []), { key: member.key, y: middle(above) }] })
  }
  for (const [key, { from, to }] of groups) {
    const ends = [...from, ...to].map(({ y }) => y), top = Math.min(...ends), bottom = Math.max(...ends)
    const taken = new Set(found.filter((other) => other.top <= bottom && other.bottom >= top).map(({ place }) => place))
    let place = 0
    while (taken.has(place)) place++
    found.push({ key, from, to, top, bottom, place })
  }
  // The outer ones are drawn last, because they cross the others.
  return found.toSorted((a, b) => b.place - a.place)
}
