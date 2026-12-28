// One chat: the conversation with the Orchestrator, its agents, what waits for the user, and what is open beside it.
import type { Timers } from "@app/lib/clock"
import type { Clock } from "@app/lib/stream"
import { Conversation } from "@app/state/conversation"
import { Store, type Readable } from "@app/state/store"
import { Agents, type Agent } from "./agents"

export interface Time {
  clock: Clock
  timers: Timers
  // The time of the job. A session that plays faster than life moves it faster.
  now: () => number
  // Changes a few times a second, for whoever shows how long something takes.
  beat: Readable<number>
}

export type Tab = "activity" | "changes" | "checks"

export interface View {
  agent: string
  tab: Tab
  file?: string
}

interface Panel {
  view: View | null
  past: readonly View[]
  last: View | null
  // Goes up when the keyboard has to move into the panel.
  opened: number
}

export interface Question {
  agent: string
  kind: "question" | "failure"
  text: string
  why: string
  // The first one is what the agent suggests.
  options: readonly string[]
}

export interface Head {
  title: string
  project: string
  state: "" | "working" | "asks" | "failed" | "finished"
  // When it ended. A chat at work shows how long it has been.
  ended: string
  startedAt: number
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
  readonly draft = new Store("")
  readonly choice = new Store<Choice>({ model: "Astra 6.3", effort: "High" })
  // What the panel shows, the views that lead there, and what it showed before it was closed.
  readonly panel = new Store<Panel>({ view: null, past: [], last: null, opened: 0 })
  // Whether the window shows this chat, and whether it has a question that the user has not seen.
  readonly shown = new Store(false)
  readonly news = new Store(false)
  // The end of the turn that finished the job. The changed files stand there.
  readonly outcome = new Store("")
  react: Reactions = { send: () => {}, answer: () => {}, stop: () => {} }

  constructor(readonly id: string, head: Partial<Head> & Pick<Head, "title" | "project">, lead: Agent, readonly time: Time) {
    this.head = new Store<Head>({ state: "", ended: "", startedAt: 0, ...head })
    // Durations are those of the job, but nothing waits longer or shorter for that.
    this.conversation = new Conversation({ clock: time.clock, timers: { now: time.now, later: (ms, act) => time.timers.later(ms, act) } })
    this.agents = new Agents(lead, time.clock, time.timers)
  }

  // The row of agents leads to one directly. A link inside a view can be taken back.
  show(view: View, link = false) {
    const { view: now, past, opened } = this.panel.get()
    this.panel.patch({ view, past: link && now ? [...past, now] : [], opened: opened + 1 })
  }

  // Another tab of the same agent, or one file of it.
  turn(tab: Tab, file?: string) {
    const { view } = this.panel.get()
    if (view) this.panel.patch({ view: { ...view, tab, file } })
  }

  // One step back, and from the first view to the conversation.
  readonly back = () => {
    const { past, opened } = this.panel.get()
    if (!past.length) return this.close()
    this.panel.patch({ view: past.at(-1), past: past.slice(0, -1), opened: opened + 1 })
  }

  readonly close = () => {
    const { view, last } = this.panel.get()
    this.panel.patch({ view: null, past: [], last: view ?? last })
  }

  ask(question: Question) {
    this.question.set(question)
    this.news.set(!this.shown.get())
  }

  answer(text: string) {
    this.question.set(null)
    this.react.answer(text)
  }

  // The window opens this chat or leaves it.
  setShown(shown: boolean) {
    this.agents.setShown(shown)
    this.shown.set(shown)
    if (shown) this.news.set(false)
  }
}
