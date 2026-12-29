// One chat: the conversation with the Orchestrator, the agents that work for it, and what waits for the user.
import type { Timers } from "@app/lib/clock"
import type { Clock } from "@app/lib/stream"
import { Conversation, type Entry } from "@app/state/conversation"
import { Store, type Readable } from "@app/state/store"
import { Agents } from "./agents"

export interface Time {
  clock: Clock
  timers: Timers
  // The time of the job. A session that plays faster than life moves it faster.
  now: () => number
  // Changes a few times a second, for whoever shows how long something takes.
  beat: Readable<number>
}

// What only the user can decide. The Orchestrator asks it, also for an agent.
export interface Question {
  // Its heading and text. They stand below everything else until the answer comes, and then stay in the conversation.
  entries: readonly Entry[]
  // The first one is what the Orchestrator suggests.
  options: readonly string[]
}

export interface Head {
  title: string
  project: string
  state: "" | "working" | "asks" | "failed" | "finished"
  // When it ended. A chat at work shows how long it has been.
  ended: string
}

export interface Choice {
  model: string
  effort: string
}

// What the Orchestrator does when the user does something.
interface Reactions {
  send: (text: string) => void
  answer: (text: string) => void
  stop: () => void
}

export class Chat {
  readonly conversation: Conversation
  readonly agents: Agents
  readonly head: Store<Head>
  readonly question = new Store<Question | null>(null)
  // Whether an agent works. The Orchestrator may wait for it meanwhile.
  readonly busy = new Store(false)
  readonly draft = new Store("")
  readonly choice = new Store<Choice>({ model: "Astra 6.3", effort: "High" })
  // Whether the window shows this chat.
  readonly shown = new Store(false)
  react: Reactions = { send: () => {}, answer: () => {}, stop: () => {} }

  constructor(readonly id: string, head: Pick<Head, "title" | "project">, readonly time: Time) {
    this.head = new Store<Head>({ state: "", ended: "", ...head })
    // Durations are those of the job, but nothing waits longer or shorter for that.
    this.conversation = new Conversation({ clock: time.clock, timers: { now: time.now, later: (ms, act) => time.timers.later(ms, act) } })
    this.agents = new Agents(time.clock, time.timers)
  }

  // What the user writes answers an open question.
  send(text: string) {
    const question = this.question.get()
    if (!question) return this.react.send(text)
    for (const entry of question.entries) this.conversation.add(entry)
    this.question.set(null)
    this.react.answer(text)
  }

  // The window opens this chat or leaves it.
  setShown(shown: boolean) {
    this.agents.setShown(shown)
    this.shown.set(shown)
  }
}
