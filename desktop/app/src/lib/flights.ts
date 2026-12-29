// When a message between agents shows, and for how long. It travels, rests so that it can be read, and
// leaves. This decides about all of that and draws nothing: a screen reads `current` and gives each phase
// its own look.
import { pageTimers, type Timers } from "./clock"
import type { Exchange } from "./crew"
import { route, type Node, type Route } from "./outline"

export const travel = 640, rest = 1000, leave = 360
// Each further level of the tree gets a broadcast this much later.
export const levelDelay = 160
// How many travel at once, how many show, and from how many on they are grouped.
const busy = 3, shown = 4, individual = 5

export interface Letter {
  from: string
  to: string | string[]
  kind: string
  seq?: number
  // The messages that one flight stands for.
  batch?: { seq?: number; to: string | string[] }[]
}

export interface Flight {
  id: number
  message: Letter
  phase: "moving" | "resting" | "leaving"
  // It shows at its place without traveling, for reduced motion.
  still: boolean
  startedAt: number
  // Where it goes, for the rows that are on screen. None if a row at either end is unknown.
  route: Route | null
  // When it reaches each row, counted from its start.
  arrivals: Map<string, number>
  // A reply came, or the same two agents exchanged a newer message in the same direction.
  answered: boolean
  superseded: boolean
  // Above one it carries several messages. A newer message of the same sender hides the number.
  count: number
}

// Keep the first position of each route. A reply has its own direction, and a question stays distinct from
// a note between the same two agents.
function group(messages: Letter[]) {
  if (messages.length <= individual) return messages
  const groups = new Map<string, Letter & { batch: NonNullable<Letter["batch"]> }>()
  for (const { from, to, kind, seq, batch } of messages) {
    const key = JSON.stringify([from, Array.isArray(to) ? to.toSorted() : to, kind])
    const known = groups.get(key) ?? { from, to, kind, batch: [] }
    groups.set(key, known)
    known.batch.push(...(batch ?? [{ seq, to }]))
  }
  return [...groups.values()]
}

// What is left of a message once the daemon took recipients back. Corrections use the original number. A
// broadcast can lose a recipient while the other messages in the same burst still reach that agent.
function delivered(message: Letter, rejections: ReadonlyMap<number, string[]>): Letter | null {
  if (message.batch) {
    const batch = message.batch.flatMap((item) => delivered({ ...message, ...item, batch: undefined }, rejections) ?? [])
      .map(({ seq, to }) => ({ seq, to }))
    const to = Array.isArray(message.to) ? [...new Set(batch.flatMap((item) => item.to))] : message.to
    return batch.length ? { ...message, to, batch } : null
  }
  const rejected = rejections.get(message.seq!)
  if (!rejected) return message
  if (!Array.isArray(message.to)) return rejected.includes(message.to) ? null : message
  const to = message.to.filter((id) => !rejected.includes(id))
  return to.length ? { ...message, to } : null
}

const ends = ({ from, to }: Letter) => [from, to].flat()

interface Active extends Flight {
  // Cancels the next step.
  land?: () => void
  end?: () => void
}

type Roster = ReadonlyMap<string, Pick<Node, "key" | "parent" | "depth">>

export class Flights {
  private active = new Set<Active>()
  private leaving = new Set<Active>()
  private traveling = new Set<Active>()
  private waiting: Letter[] = []
  private agents: Roster | null = null
  private visible: { has(key: string): boolean } = new Set<string>()
  private serial = 0

  // `changed` runs after every change of `current`. `animated` says whether messages may travel.
  constructor(
    private readonly changed: () => void = () => {},
    private readonly animated: () => boolean = () => true,
    private readonly timers: Timers = pageTimers,
  ) {}

  // The messages on screen, oldest first. Every change makes new objects, so a screen can compare them.
  get current(): Flight[] {
    return [...this.active, ...this.leaving].sort((a, b) => a.id - b.id).map(({ land: _, end: __, ...flight }) => flight)
  }

  // The rows on screen changed. Messages follow them, and nothing shows before the first call.
  place(agents: Roster, visible: { has(key: string): boolean }) {
    this.agents = agents
    this.visible = visible
    for (const flight of [...this.active, ...this.leaving]) this.trace(flight)
    if (this.active.size + this.leaving.size) this.changed()
  }

  private trace(flight: Active) {
    const { message } = flight, broadcast = Array.isArray(message.to)
    flight.route = route(message, this.agents!, this.visible)
    const depths = new Map([...this.agents!.values()].map(({ key, depth }) => [key, depth]))
    flight.arrivals = new Map(flight.route?.paths.map(({ keys }) =>
      [keys.at(-1)!, travel + (broadcast ? levelDelay * (depths.get(keys[0]!) ?? 0) : 0)]))
  }

  send(messages: Letter[] | Exchange[], rejections: ReadonlyMap<number, string[]> = new Map()) {
    if (!this.agents || !(messages.length || rejections.size)) return
    let letters: Letter[] = messages.map(({ from, to, kind, seq }) => ({ from, to, kind, seq }))
    if (rejections.size) {
      const left = (list: Letter[]) => list.flatMap((message) => delivered(message, rejections) ?? [])
      for (const flight of this.active) {
        const message = delivered(flight.message, rejections)
        if (!message) {
          this.dismiss(flight)
          continue
        }
        flight.message = message
        if (flight.count > 1) flight.count = message.batch?.length ?? 1
        if (Array.isArray(message.to)) this.trace(flight)
      }
      this.waiting = left(this.waiting)
      letters = left(letters)
    }
    this.waiting = group([...this.waiting, ...letters])
    this.pump()
    this.changed()
  }

  // Unrelated messages can overlap. One agent sends or gets one at a time, in the order they were sent. With
  // reduced motion a still question keeps the same time for reading.
  private pump() {
    const taken = new Set([...this.traveling].flatMap(({ message }) => ends(message)))
    this.waiting = this.waiting.filter((message) => {
      const ready = this.traveling.size < busy && !ends(message).some((id) => taken.has(id))
      for (const id of ends(message)) taken.add(id)
      if (ready) this.launch(message)
      return !ready
    })
  }

  private launch(message: Letter) {
    const { from, to } = message
    for (const earlier of this.active) {
      const sent = earlier.message
      if (sent.from === to && sent.to === from) earlier.answered = true
      if (sent.from === from) earlier.count = 1
      if (sent.from === from && sent.to === to) earlier.superseded = true
    }
    const still = !this.animated()
    const flight: Active = {
      id: ++this.serial, message, phase: still ? "resting" : "moving", still, startedAt: this.timers.now(),
      route: null, arrivals: new Map(), answered: false, superseded: false, count: message.batch?.length ?? 1,
    }
    this.trace(flight)
    this.active.add(flight)
    this.traveling.add(flight)
    const duration = Math.max(travel, ...flight.arrivals.values())
    flight.land = this.timers.later(duration, () => {
      this.traveling.delete(flight)
      flight.phase = "resting"
      this.pump()
      this.changed()
    })
    flight.end = this.timers.later(duration + rest, () => {
      this.dismiss(flight)
      this.changed()
    })
    if (this.active.size > shown) this.dismiss([...this.active].find((item) => !this.traveling.has(item)))
  }

  private dismiss(flight: Active | undefined) {
    if (!flight || !this.active.delete(flight)) return
    flight.land?.()
    flight.end?.()
    this.traveling.delete(flight)
    this.leaving.add(flight)
    flight.phase = "leaving"
    flight.end = this.timers.later(leave, () => {
      this.leaving.delete(flight)
      this.changed()
    })
  }

  // A row stays until the message at its side has left.
  holds(key: string) {
    return [...this.active, ...this.leaving].some(({ route }) => route?.ends.has(key)) ||
      this.waiting.some((message) => ends(message).some((id) => this.agents?.get(id)?.key === key))
  }

  // A window in the background slows its timers. Drop what is on its way, so that it cannot play on top of
  // newer messages when the window or the list of agents is back.
  hide() {
    for (const flight of [...this.active, ...this.leaving]) {
      flight.land?.()
      flight.end?.()
    }
    this.waiting = []
    this.active.clear()
    this.leaving.clear()
    this.traveling.clear()
    this.agents = null
    this.changed()
  }
}
