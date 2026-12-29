// The agents of one chat: who takes part in the work right now, where in the conversation the others were done, and the
// messages between them. A change of what an agent does reaches only its row.
import type { Timers } from "@app/lib/clock"
import { Flights, type Flight } from "@app/lib/flights"
import type { Clock } from "@app/lib/stream"
import { Store } from "@app/state/store"
import { grow } from "../lib/tree"
import { agentWords, type AgentState } from "../lib/words"

export interface AgentRow {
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
  readonly row = new Store<AgentRow>({ state: "queued", now: "", share: 0 })

  // `parent` is whoever started it.
  constructor(readonly key: string, readonly title: string, readonly parent = lead) {}
}

// An agent and its state, for everything that depends on more than one of them.
export interface Member {
  key: string
  parent: string
  state: AgentState
  agent: Agent
}

const member = (agent: Agent): Member => ({ key: agent.key, parent: agent.parent, state: agent.row.get().state, agent })

export class Agents {
  // Everybody until the last one is done. They stand above the message box.
  readonly running = new Store<readonly Member[]>([])
  // The names of those who were done together, by the entry of the conversation after which that was.
  readonly settled = new Store<ReadonlyMap<string, readonly string[]>>(new Map())
  readonly flights = new Store<readonly Flight[]>([])
  // The latest changes of state in words, for a screen reader.
  readonly news = new Store("")
  private readonly known = new Map<string, Agent>()
  private readonly schedule: Flights
  private readonly changed = new Set<Agent>()
  private shown = false

  constructor(clock: Clock, private readonly timers: Timers) {
    this.schedule = new Flights(() => this.flights.set(this.schedule.current), () => !clock.reducedMotion(), timers)
  }

  get all() {
    return [...this.known.values()]
  }

  name(key: string) {
    return this.known.get(key)?.title ?? key
  }

  add(...agents: readonly Agent[]) {
    this.running.set([...this.running.get(), ...agents.map(member)])
    for (const agent of agents) {
      this.known.set(agent.key, agent)
      this.tell(agent)
      let { state } = agent.row.get()
      agent.row.subscribe(() => {
        const now = agent.row.get().state
        if (now === state) return
        state = now
        this.tell(agent)
        this.running.set(this.running.get().map((other) => (other.agent === agent ? member(agent) : other)))
      })
    }
    this.place()
  }

  settle(entry: string) {
    this.settled.set(new Map([...this.settled.get(), [entry, this.running.get().map(({ agent }) => agent.title)]]))
    this.running.set([])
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
    const { spots } = grow(lead, this.running.get())
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Flights is typed for the rows of the app, but it reads only the key, the depth and the parent of one.
    this.schedule.place(spots as unknown as Parameters<Flights["place"]>[0], spots)
  }

  private tell(agent: Agent) {
    if (!this.changed.size) this.timers.later(together, () => {
      const names = new Map<AgentState, string[]>()
      for (const { title, row } of this.changed) {
        const { state } = row.get()
        names.set(state, [...(names.get(state) ?? []), title])
      }
      this.changed.clear()
      this.news.set([...names].map(([state, titles]) => `${titles.join(", ")}: ${agentWords[state]}.`).join(" "))
    })
    this.changed.add(agent)
  }
}
