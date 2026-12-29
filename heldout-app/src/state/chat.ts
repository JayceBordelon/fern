// One chat: the conversation with the Orchestrator, the agents that work for it, and what waits for the user.
import type { Timers } from "@app/lib/clock"
import type { Clock } from "@app/lib/stream"
import { Conversation, Message } from "@app/state/conversation"
import { Store, type Readable } from "@app/state/store"
import { Agents } from "./agents"

interface Time {
  clock: Clock
  timers: Timers
  // The time of the job. A session that plays faster than life moves it faster.
  now: () => number
  // The same a few times a second, for whoever shows how long something takes.
  beat: Readable<number>
}

// What only the user can decide, in one sentence. The Orchestrator asks it, also for an agent, and explains it in the
// conversation.
export interface Question {
  text: string
  // The first one is what the Orchestrator suggests.
  options: readonly string[]
  answer: (text: string) => void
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

// What the user has not sent yet: the text, the names of the files that go with it, and in a new chat whether they chose the
// project.
interface Draft {
  text: string
  files: readonly string[]
  chosen?: boolean
}

// A question that the user has answered. It stays in the conversation, above the answer.
export class Answered extends Message {
  constructor(key: string, question: string) {
    super(key, "assistant", "Orchestrator")
    const text = `**${question}**`
    this.document.update(text)
    this.document.format()
    this.state.patch({ text, shown: text })
  }
}

// What the Orchestrator does when the user does something.
interface Reactions {
  send: (text: string) => void
  stop: () => void
  // Goes on with what was stopped.
  resume: () => void
}

export class Chat {
  readonly conversation: Conversation
  readonly agents: Agents
  readonly head: Store<Head>
  // The oldest one first.
  readonly questions = new Store<readonly Question[]>([])
  // How long the work took, by each ending after which nothing was left to do.
  readonly finished = new Store<ReadonlyMap<string, number>>(new Map())
  readonly draft = new Store<Draft>({ text: "", files: [] })
  readonly choice = new Store<Choice>({ model: "Astra 6.3", effort: "High" })
  // Whether the window shows this chat.
  readonly shown = new Store(false)
  react: Reactions = { send: () => {}, stop: () => {}, resume: () => {} }

  constructor(readonly id: string, head: Pick<Head, "title" | "project">, readonly time: Time) {
    this.head = new Store<Head>({ state: "", ended: "", ...head })
    // Durations are those of the job, but nothing waits longer or shorter for that.
    this.conversation = new Conversation({ clock: time.clock, timers: { now: time.now, later: (ms, act) => time.timers.later(ms, act) } })
    this.agents = new Agents(time.clock, time.timers)
    // Once nobody waits for an agent any more, they take their place in the conversation.
    this.agents.running.subscribe(() => {
      const running = this.agents.running.get(), last = this.conversation.live.get().at(-1)
      if (last && running.length && !running.some(({ open }) => open)) this.agents.settle(last.key)
    })
  }

  // What the user writes goes to whoever asked the oldest open question.
  send(text: string) {
    const [question] = this.questions.get()
    if (question) question.answer(text)
    else this.react.send(text)
  }

  // Whoever asked has got the answer.
  close(question: Question) {
    this.conversation.add(new Answered(this.conversation.nextKey("message"), question.text))
    this.questions.set(this.questions.get().filter((other) => other !== question))
  }

  // The window opens this chat or leaves it.
  setShown(shown: boolean) {
    this.agents.setShown(shown)
    this.shown.set(shown)
  }
}
