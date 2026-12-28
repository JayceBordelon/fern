// The agents of one chat: who works for whom, what each one does right now, and the messages between them. A change
// reaches only the agent it is about.
import type { CallStatus, Criterion } from "@app/bridge/data"
import type { Call } from "@app/lib/activity"
import type { Timers } from "@app/lib/clock"
import { Flights, type Flight } from "@app/lib/flights"
import type { Clock } from "@app/lib/stream"
import type { AgentRow as AppRow } from "@app/state/agents"
import { Store } from "@app/state/store"

// The row of the app, with its progress as a share and the time it has worked.
export interface AgentRow extends Pick<AppRow, "key" | "parent" | "title" | "model" | "state" | "sign" | "say"> {
  effort: string
  share: number
  startedAt: number | null
  endedAt: number | null
  cost: number
}

export interface FileChange {
  path: string
  // Added, modified or deleted, as Git says it.
  kind: "A" | "M" | "D"
  patch: string
}

interface CallState {
  call: Call
  status: CallStatus
  output: string
}

// One step of an agent, or a message that it sent or got.
export type Activity =
  | { type: "call"; key: string; state: Store<CallState> }
  | { type: "letter"; key: string; kind: string; from: string; to: string; text: string }

export class Agent {
  readonly row: Store<AgentRow>
  readonly activity = new Store<readonly Activity[]>([])
  readonly files = new Store<readonly FileChange[]>([])
  readonly checks = new Store<readonly Criterion[]>([])
  private serial = 0

  constructor(readonly key: string, row: Partial<AgentRow> & Pick<AgentRow, "title" | "model">) {
    this.row = new Store<AgentRow>({
      key, parent: "lead", state: "queued", sign: "", say: "", effort: "High", share: 0, startedAt: null, endedAt: null, cost: 0,
      ...row,
    })
  }

  // Shows a step at the end of the activity, and gives back what changes it.
  step(call: Omit<Call, "id">, status: CallStatus = "inProgress", output = "") {
    const key = this.nextKey(), state = new Store<CallState>({ call: { ...call, id: key }, status, output })
    this.activity.set([...this.activity.get(), { type: "call", key, state }])
    return state
  }

  letter(kind: string, from: string, to: string, text: string) {
    this.activity.set([...this.activity.get(), { type: "letter", key: this.nextKey(), kind, from, to, text }])
  }

  private nextKey() {
    return this.key + "-" + ++this.serial
  }
}

interface Place {
  key: string
  parent?: Place
  depth: number
}

export class Agents {
  // The Orchestrator first, then everybody in the order of their start.
  readonly list: Store<readonly Agent[]>
  readonly flights = new Store<readonly Flight[]>([])
  private readonly schedule: Flights
  private shown = false

  constructor(readonly lead: Agent, clock: Clock, timers: Timers) {
    this.list = new Store<readonly Agent[]>([lead])
    this.schedule = new Flights(() => this.flights.set(this.schedule.current), () => !clock.reducedMotion(), timers)
  }

  get(key: string) {
    return this.list.get().find((agent) => agent.key === key)
  }

  name(key: string) {
    return key === "you" ? "You" : (this.get(key)?.row.get().title ?? key)
  }

  add(...agents: Agent[]) {
    this.list.set([...this.list.get(), ...agents])
    this.place()
  }

  // A message shows on the line only while somebody can see it.
  send(from: string, to: string, kind: string) {
    if (this.shown) this.schedule.send([{ from, to, kind }])
  }

  setShown(shown: boolean) {
    this.shown = shown
    if (shown) this.place()
    else this.schedule.hide()
  }

  private place() {
    if (!this.shown) return
    const places = new Map<string, Place>()
    for (const { key, row } of this.list.get()) {
      const parent = places.get(row.get().parent ?? "")
      places.set(key, { key, parent, depth: parent ? parent.depth + 1 : 0 })
    }
    this.schedule.place(places as Parameters<Flights["place"]>[0], places)
  }
}
