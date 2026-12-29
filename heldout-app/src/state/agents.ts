// The agents of one chat: which message started them, what each one does at this moment, and the messages between them.
// A change reaches only the row it is about.
import type { Timers } from "@app/lib/clock"
import { Flights, type Flight } from "@app/lib/flights"
import type { Clock } from "@app/lib/stream"
import { Store } from "@app/state/store"
import { grow } from "../lib/tree"
import { agentWords } from "../lib/words"

export type AgentState = "queued" | "working" | "asks" | "returned" | "failed" | "finished"

export interface AgentRow {
  title: string
  state: AgentState
  // What it does right now. Only an agent at work shows it.
  now: string
  // How much of its work is done, from 0 to 1.
  share: number
}

// Stands for the Orchestrator wherever an agent has a key.
export const lead = "lead"
// Changes that come this close together are told in one go.
const together = 800

export class Agent {
  readonly row: Store<AgentRow>

  // `parent` is whoever started it.
  constructor(readonly key: string, title: string, readonly parent = lead) {
    this.row = new Store<AgentRow>({ title, state: "queued", now: "", share: 0 })
  }
}

export class Agents {
  // By the message that started them. An agent that was started by another one is where that one is.
  readonly crews = new Store<ReadonlyMap<string, readonly Agent[]>>(new Map())
  readonly flights = new Store<readonly Flight[]>([])
  // The latest changes of state in words, for a screen reader.
  readonly news = new Store("")
  private readonly schedule: Flights
  private readonly changed = new Set<Agent>()
  private shown = false

  constructor(clock: Clock, private readonly timers: Timers) {
    this.schedule = new Flights(() => this.flights.set(this.schedule.current), () => !clock.reducedMotion(), timers)
  }

  get all() {
    return [...this.crews.get().values()].flat()
  }

  name(key: string) {
    return this.all.find((agent) => agent.key === key)?.row.get().title ?? key
  }

  // `message` is the key of the message that starts them.
  add(message: string, ...agents: readonly Agent[]) {
    const crews = new Map(this.crews.get())
    for (const agent of agents) {
      const [home = message] = [...crews].find(([, crew]) => crew.some(({ key }) => key === agent.parent)) ?? []
      crews.set(home, [...(crews.get(home) ?? []), agent])
      this.watch(agent)
    }
    this.crews.set(crews)
    this.place()
  }

  // A message shows on the lines only while somebody can see it.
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
    const { spots } = grow(lead, this.all)
    this.schedule.place(spots as Parameters<Flights["place"]>[0], spots)
  }

  private watch(agent: Agent) {
    let state: AgentState | undefined
    const look = () => {
      const now = agent.row.get().state
      if (now === state) return
      state = now
      if (!this.changed.size) this.timers.later(together, this.tell)
      this.changed.add(agent)
    }
    agent.row.subscribe(look)
    look()
  }

  private readonly tell = () => {
    const names = new Map<AgentState, string[]>()
    for (const { row } of this.changed) {
      const { title, state } = row.get()
      names.set(state, [...(names.get(state) ?? []), title])
    }
    this.changed.clear()
    this.news.set([...names].map(([state, titles]) => `${titles.join(", ")}: ${agentWords[state]}.`).join(" "))
  }
}
