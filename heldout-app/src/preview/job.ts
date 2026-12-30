// What the Orchestrator and the agents of a scripted chat can do. The scripts in `chats/` say what and when.
import type { Item, Step as PlanStep, TurnRow } from "@app/bridge/data"
import { lead, type Agent, type AgentRow } from "@app/state/members"
import { Chat, type Head, type Question } from "@app/state/chat"
import type { Playback } from "./playback"
import { Stage, type Script } from "./stage"

// One step of an agent. It takes seconds of the replay.
export interface Work {
  says: string
  takes: number
}

// The command that decides, what it prints, and what it finds at a first attempt that is not good enough.
export interface Check {
  run: string
  evidence: string
  failed?: string
}

// What only the user can decide: why, for the conversation, and in one sentence with answers to choose from.
export interface Asked {
  why: string
  text: string
  options: readonly string[]
  // The agent has failed, and the answer starts it again.
  failed?: boolean
}

// What the Orchestrator says to an answer. If the user leaves the agent as it is, it does not go on.
export interface Reply {
  says: string
  leaves?: boolean
}

// How long a message is on its way to whoever gets it.
export const arrival = 700

// Characters per second of a reply.
const speed = 190
const ending = "This is where the scripted preview ends, because no model stands behind it. In the app, I would start on this now."

interface Turn {
  // Only a turn about the work of an agent has a cause.
  start: Partial<TurnRow>
  body: () => Script
}

interface Running {
  turn: Turn
  since: number
  // It is about the work of an agent, so with it the whole job can end.
  whole: boolean
  stop: () => void
}

export class Job {
  readonly stage: Stage
  readonly chat: Chat
  // What the Orchestrator says to a message that the script does not expect.
  heard: (text: string) => () => Script = () => () => this.say(this.open ? "Noted. I check the open tasks against it." : ending)
  // What comes next: a turn that was interrupted, then the answers to the user in the order of the messages, then the results
  // of the agents.
  private readonly turns: Turn[] = []
  private running: Running | null = null
  private halted = false
  private serial = 0

  constructor(id: string, head: Pick<Head, "title" | "project">, readonly playback: Playback, readonly pace = 1) {
    const { clock, beat } = playback, from = playback.now(), past = (time: number) => (time - from) * pace
    this.stage = new Stage(playback)
    this.chat = new Chat(id, head, { clock, timers: playback, now: () => past(playback.now()), beat: { get: () => past(beat.get()), subscribe: beat.subscribe } })
    this.chat.react = { send: (text) => this.hear(text), stop: () => this.stop(), resume: () => this.resume() }
  }

  private get rows() {
    return this.chat.agents.all.map(({ row }) => row.get())
  }

  private get open() {
    return this.chat.agents.running.get().some(({ open }) => open)
  }

  // The Orchestrator does one thing at a time.
  think(start: Partial<TurnRow>, body: () => Script) {
    this.turns.push({ start, body })
    this.next()
  }

  // The user wrote something. A turn that still runs goes on, and the answer comes after it. Until then, the message stands
  // in the conversation without one.
  hear(text: string, body = this.heard(text)) {
    const place = this.turns.findLastIndex(({ start }) => start.from !== "agent") + 1, waits = !!this.running || place > 0
    if (waits) this.chat.conversation.draw({ type: "said", id: this.id("said"), text, images: 0 })
    this.turns.splice(place, 0, { start: waits ? { from: "fern", text: "" } : { from: "user", text }, body })
    this.resume()
  }

  private resume() {
    this.halted = false
    this.next()
  }

  private next() {
    if (this.running || this.halted) return
    const turn = this.turns.shift()
    if (!turn) {
      this.update()
      return
    }
    const { conversation, choice, time } = this.chat, { model, effort } = choice.get()
    conversation.draw({ type: "turn", id: this.id("turn"), text: "", images: 0, model, effort, ...turn.start })
    conversation.setPhase("turn", { driver: "Codex" })
    const running: Running = { turn, since: time.now(), whole: this.open || !!turn.start.cause, stop: () => {} }
    this.running = running
    this.update()
    const job = this
    running.stop = this.stage.play((function* () {
      yield* turn.body()
      job.finish(running, "completed")
    })())
  }

  private finish({ since, whole }: Running, status: "completed" | "interrupted") {
    const { conversation, time, finished } = this.chat, now = time.now()
    conversation.draw({ type: "done", status, ms: now - since })
    conversation.setPhase("")
    this.running = null
    const ended = conversation.live.get().at(-1)
    if (ended && status === "completed" && !this.open) finished.set(new Map([...finished.get(), [ended.key, whole ? now : now - since]]))
    this.next()
  }

  // What was interrupted comes again once the user continues or writes something.
  private stop() {
    const { running } = this
    if (!running) return
    const { start, body } = running.turn
    running.stop()
    this.halted = true
    this.turns.unshift({ start: { ...start, from: "fern", text: "" }, body })
    this.finish(running, "interrupted")
    this.update()
  }

  // The state of the whole chat follows from everybody in it.
  private update() {
    const { questions, head } = this.chat, { rows, open, running } = this
    const state = rows.some((row) => row.state === "failed") ? "failed" : questions.get().length ? "asks" : running || open ? "working" : rows.length ? "finished" : ""
    head.patch({ state, ended: rows.length && !running && !open ? head.get().ended || "Just now" : "" })
  }

  // A tool call of the Orchestrator.
  *call(item: Omit<Item, "id" | "role">, takes: number, report = "", failed = false): Script {
    const { conversation } = this.chat, id = this.id("call")
    const draw = (more: Partial<Item>) => conversation.draw({ type: "item", item: { id, role: "activity", ...item, ...more } })
    draw({ status: "inProgress" })
    yield takes * 1000
    draw({ status: failed ? "failed" : "completed", report, durationMs: Math.round(takes * 1000 * this.pace) })
  }

  plan(steps: readonly string[], done: number) {
    const status = (i: number): PlanStep["status"] => (i < done ? "completed" : i === done ? "inProgress" : "pending")
    this.chat.conversation.draw({ type: "plan", steps: steps.map((step, i) => ({ step, status: status(i) })) })
  }

  // A reply arrives in uneven pieces, as a model sends it.
  *say(text: string): Script {
    const id = this.id("text")
    let dice = text.length
    for (let at = 0; at < text.length; ) {
      dice = (dice * 37 + 11) % 97
      const size = 8 + (dice % 11)
      this.chat.conversation.draw({ type: "delta", id, text: text.slice(at, at + size) })
      at += size
      yield (size / speed) * 1000 * (0.8 + (dice % 5) / 10)
    }
    yield 160
  }

  add(...agents: readonly Agent[]) {
    this.chat.agents.add(...agents)
    this.update()
  }

  change(agent: Agent, fields: Partial<AgentRow>) {
    agent.row.patch(fields)
    this.update()
    this.stage.look()
  }

  start(agent: Agent) {
    this.chat.agents.send(agent.parent, agent.key, "task")
    this.change(agent, { state: "working", now: "Reading its task" })
  }

  // An agent works through its steps. `from` and `to` say which part of the whole work that is. What was sent back stays so
  // until the next result.
  *work(agent: Agent, steps: readonly Work[], from = 0, to = 1): Script {
    for (const [i, { says, takes }] of steps.entries()) {
      this.change(agent, { now: says })
      yield takes * 1000
      agent.row.patch({ share: from + ((to - from) * (i + 1)) / steps.length })
    }
  }

  // The agent is done with its work. The Orchestrator checks it next.
  handIn(agent: Agent, body: () => Script) {
    this.chat.agents.send(agent.key, lead, "done")
    this.change(agent, { state: "working", now: "Waiting for its check", share: 1 })
    this.think({ from: "agent", cause: [{ from: agent.key, kind: "done" }] }, body)
  }

  // Runs the checks of an agent one after another. Returns how many pass.
  *check(agent: Agent, checks: readonly Check[], again = true): Script<number> {
    let passed = 0
    this.change(agent, { now: "Being checked" })
    for (const { run, evidence, failed } of checks) {
      const fails = !!failed && !again
      yield* this.call({ kind: "commandExecution", text: run }, 0.8, fails ? failed : evidence, fails)
      if (!fails) passed++
    }
    return passed
  }

  accept(agent: Agent) {
    this.change(agent, { state: "finished" })
  }

  sendBack(agent: Agent) {
    this.chat.agents.send(lead, agent.key, "returned")
    this.change(agent, { state: "returned", now: "Reading what is missing", share: 0 })
  }

  // The agent cannot go on alone, so the Orchestrator asks the user. It passes the answer on, with what `reply` says to it.
  // The script goes on only from the offered answers, so any other text leaves the question open. Returns whether the agent
  // goes on.
  *ask(agent: Agent, { why, text, options, failed = false }: Asked, reply: (text: string) => Reply): Script<boolean> {
    const { chat } = this, { agents, questions } = chat, job = this
    let told = false, left = false
    const question: Question = { text, options, answer: (said) => {
      if (!options.includes(said)) {
        this.hear(said, () => this.say("This preview only knows the offered answers."))
        return
      }
      const { says, leaves = false } = reply(said)
      chat.close(question)
      if (!leaves) this.change(agent, { state: failed ? "queued" : "working" })
      this.hear(said, function* () {
        yield 400
        yield* job.say(says)
        told = true
        left = leaves
        if (leaves) {
          agents.leave(agent)
          return
        }
        agents.send(lead, agent.key, failed ? "note" : "answer")
        job.change(agent, { state: "working", now: "Reading your answer" })
      })
    } }
    agents.send(agent.key, lead, "question")
    this.change(agent, failed ? { state: "failed" } : { now: "Waiting for an answer" })
    this.think({ from: "agent", cause: [{ from: agent.key, kind: failed ? "failed" : "question" }] }, function* () {
      yield 500
      yield* job.say(why)
      questions.set([...questions.get(), question])
      job.change(agent, failed ? {} : { state: "asks" })
    })
    yield () => told
    return !left
  }

  private id(kind: string) {
    return kind + "-" + ++this.serial
  }
}
