// Which agents stand beside the chat, and below which reply the others are logged. Everything comes from the times of the agents
// and of the turns, so the log is the same live and after a reload.
import { closed, type Node } from "./outline"

export interface Turn {
  // The user started it or wrote in it.
  own: boolean
  from: number
  // Its end, and the entry of the conversation that says so. A turn that still runs has neither.
  until: number | null
  ending: string
}

export interface Placed {
  // Whoever is at work, waits, needs the user or has to be checked. As long as somebody is at work, also whoever is done and has
  // no line in the chat yet.
  running: readonly Node[]
  // Those who were done, by the ending below which the chat says so.
  settled: ReadonlyMap<string, readonly Node[]>
  // How long the work took, by each ending after which nothing was left to do.
  took: ReadonlyMap<string, number>
}

const reported = ({ state }: Node) => state === "reported"

// When an agent was over and done with. The Orchestrator takes a result when it accepts it. A failure stays open until whoever
// queued the task has ended, because nobody can try it again after that.
function doneAt({ state, ended, task, parent }: Node) {
  if (state === "failed") return parent && (closed(parent) || reported(parent) || parent.state === "failed") ? Math.max(ended, parent.ended) : Infinity
  if (!closed({ state })) return Infinity
  return state === "done" ? Math.max(ended, task?.rubric?.graded_ms ?? 0) : ended
}

// `whole` says that no older turn is missing from the list.
export function placeWork(nodes: readonly Node[], turns: readonly Turn[], whole: boolean): Placed {
  const first = whole ? -Infinity : turns[0]?.from ?? Infinity
  const places = nodes.toSorted((a, b) => a.since - b.since).map((node) => {
    const at = doneAt(node), failed = node.state === "failed"
    // The user knows about a failure once they have written since and have a reply.
    const turn = turns.find(({ own, from, until }) => until !== null && (until >= at || (failed && own && from > node.ended)))
    const since = failed ? node.ended : at
    // It can belong to a turn that is not on screen yet, and then its line comes with that turn.
    if (since < first && (turn || at < Infinity)) return { node, at, until: since, ending: "" }
    return { node, at, until: turn?.until ?? Infinity, ending: turn?.ending ?? "" }
  })
  const settled = new Map<string, Node[]>(), took = new Map<string, number>()
  for (const { node, ending } of places) if (ending) settled.set(ending, [...settled.get(ending) ?? [], node])
  let since: number | null = null
  for (const { from, until, ending } of turns) {
    since ??= from
    if (until === null) break
    if (places.some((place) => place.node.since <= until && place.until > until)) continue
    took.set(ending, until - since)
    since = null
  }
  const open = places.filter(({ at, until }) => at === Infinity && until === Infinity), busy = open.some(({ node }) => !reported(node))
  const running = busy ? places.filter(({ node, at, until }) => until === Infinity && (at === Infinity || closed(node))) : open
  return { running: running.map(({ node }) => node), settled, took }
}
