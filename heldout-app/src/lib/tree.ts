// The agents that one message started, as a tree: who stands below whom, and the way of a message along the lines
// between them.
interface Member {
  key: string
  // Whoever started it.
  parent: string
}

// A place on the lines.
export interface Spot {
  key: string
  // 0 for the Orchestrator, 1 for its agents, more for what those started.
  depth: number
  // How many rows stand above it. The message of the Orchestrator lies over the first one, so it has -1.
  above: number
  parent?: Spot
}

export interface Branch<M> extends Spot {
  member: M
  below: readonly Branch<M>[]
}

// `root` is the key of the Orchestrator, which has a place but no row.
export function grow<M extends Member>(root: string, members: readonly M[]) {
  const top: Spot = { key: root, depth: 0, above: -1 }, spots = new Map([[root, top]])
  const place = (parent: Spot): Branch<M>[] => members.filter((member) => member.parent === parent.key).map((member) => {
    const branch = { key: member.key, member, depth: parent.depth + 1, above: spots.size - 1, parent, below: [] as Branch<M>[] }
    spots.set(member.key, branch)
    branch.below = place(branch)
    return branch
  })
  return { branches: place(top), spots: spots as ReadonlyMap<string, Spot> }
}

// Pixels: the height of a row, where the line below the Orchestrator stands, how far each level moves in, how round the
// corners of the lines are, and how far a message stays away from the middle of the signs at its ends.
export const row = 28, first = 7.5, step = 20, corner = 6
const gap = 11

type Point = readonly [x: number, y: number]

// The way along the lines over the rows in `keys`, as the path of an SVG. It is empty if one of its ends is not here.
export function way(spots: ReadonlyMap<string, Spot>, keys: readonly string[]) {
  const stops = keys.flatMap((key) => spots.get(key) ?? []), points: Point[] = []
  if (stops.length < keys.length) return ""
  stops.forEach((stop, i) => {
    const [x, y] = middle(stop), before = stops[i - 1], after = stops[i + 1]
    if (before) points.push(stop.parent === before ? [middle(before)[0], y] : [x, middle(before)[1]])
    // From one agent to its neighbor, a message does not go up to the one above them.
    if (!(before?.parent === stop && after?.parent === stop)) points.push([x, y])
  })
  const [start, next] = points, end = points.at(-1), last = points.at(-2)
  if (!start || !next || !end || !last) return ""
  return draw([toward(start, next, gap), ...points.slice(1, -1), toward(end, last, gap)])
}

const middle = ({ depth, above }: Spot): Point => [first + depth * step, above * row + row / 2]
const toward = ([x, y]: Point, [toX, toY]: Point, by: number): Point => [x + Math.sign(toX - x) * by, y + Math.sign(toY - y) * by]

const draw = (points: readonly Point[]) => points.map((point, i) => {
  const before = points[i - 1], after = points[i + 1]
  if (!before) return "M" + point.join(" ")
  return after ? `L${toward(point, before, corner).join(" ")}Q${point.join(" ")} ${toward(point, after, corner).join(" ")}` : "L" + point.join(" ")
}).join("")
