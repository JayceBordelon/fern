// When work with agents began and ended, seen from the conversation. Agents whose times overlap belong to one piece of work. It
// ends with the turn in which the Orchestrator took the last result, so its line stands below that reply, live and after a reload.
import { closed, type Node } from "./outline"

export interface Turn {
  // The user started it, and nobody else.
  own: boolean
  from: number
  // Its end, and the entry of the conversation that says so. A turn that still runs has neither.
  until: number | null
  ending: string
}

export interface Work {
  from: number
  until: number
  nodes: readonly Node[]
}

export interface Placed {
  // What goes on right now.
  running: readonly Node[]
  // Those who were done together, by the ending after which that was.
  settled: ReadonlyMap<string, readonly Node[]>
  // How long the work took, by each ending after which nothing was left to do.
  took: ReadonlyMap<string, number>
}

// `whole` says that no older turn is missing from the list.
export function placeWork(nodes: readonly Node[], turns: readonly Turn[], whole: boolean): Placed {
  const first = turns[0]?.from ?? 0
  // One that has failed stays until the user has written about it and has a reply.
  const until = (node: Node) => {
    const { ended } = node, failed = node.state === "failed"
    if (!failed && !closed(node)) return Infinity
    const turn = turns.find(({ own, from, until }) => until !== null && (failed ? own && from > ended : until >= ended))
    return turn?.until ?? (!whole && ended < first ? ended : Infinity)
  }
  const works: { from: number; until: number; nodes: Node[] }[] = []
  for (const node of nodes.toSorted((a, b) => a.since - b.since)) {
    const work = works.at(-1), end = until(node)
    if (work && node.since <= work.until) {
      work.nodes.push(node)
      work.until = Math.max(work.until, end)
    } else works.push({ from: node.since, until: end, nodes: [node] })
  }
  const settled = new Map<string, readonly Node[]>(), took = new Map<string, number>()
  let since: number | null = null
  for (const { from, until, ending } of turns) {
    since ??= from
    if (until === null) break
    const done = works.find((work) => work.until === until)
    if (done) settled.set(ending, done.nodes)
    if (works.some((work) => work.from <= until && work.until > until)) continue
    took.set(ending, until - since)
    since = null
  }
  return { running: works.find((work) => work.until === Infinity)?.nodes ?? [], settled, took }
}
