// What the Orchestrator and the agents of a scripted chat can do. The scripts in `chats/` say what and when.
import type { Item, Step as PlanStep, TurnRow } from "@app/bridge/data"
import { family } from "@app/lib/models"
import { Message, type Heading } from "@app/state/conversation"
import { Store } from "@app/state/store"
import { lead, type Agent, type AgentRow } from "../state/agents"
import { Chat, type Head } from "../state/chat"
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

// Characters per second of a reply.
const speed = 190
const ending = "This is where the scripted preview ends, because no model stands behind it. In the app, I would start on this now."

interface Turn {
  start: Partial<TurnRow>
  body: () => Script
}

export class Job {
  readonly stage: Stage
  readonly chat: Chat
  // What the Orchestrator says to a message that the script does not expect.
  heard: (text: string) => () => Script = () => () => this.say(this.open ? "Noted. I check the open tasks against it." : ending)
  // The script of the chat decides what an answer means.
  answered: (text: string) => void = () => {}
  private turns: Turn[] = []
  private running: { turn: Turn; stop: () => void; since: number } | null = null
  private halted = false
  private serial = 0

  constructor(id: string, head: Pick<Head, "title" | "project">, readonly playback: Playback, readonly pace = 1) {
    const from = playback.now()
    this.stage = new Stage(playback)
    this.chat = new Chat(id, head, { clock: playback.clock, timers: playback, beat: playback.beat, now: () => (playback.now() - from) * pace })
    this.chat.react = { send: (text) => this.hear(text), answer: (text) => this.answered(text), stop: () => this.stop() }
  }

  private get rows() {
    return this.chat.agents.all.map(({ row }) => row.get())
  }

  private get open() {
    return this.rows.some(({ state }) => state !== "finished")
  }

  get thinks() {
    return !!this.running
  }

  // The Orchestrator does one thing at a time.
  think(start: Partial<TurnRow>, body: () => Script) {
    this.turns.push({ start, body })
    this.next()
  }

  // The user wrote something. A turn that still runs goes on, and the answer comes after it.
  hear(text: string, body = this.heard(text)) {
    const { conversation } = this.chat, turn = { start: { from: "user", text }, body }
    this.halted = false
    if (this.running) {
      conversation.draw({ type: "said", id: this.id("said"), text, images: 0 })
      turn.start = { from: "fern", text: "" }
    }
    this.turns.unshift(turn)
    this.next()
    this.stage.look()
  }

  private next() {
    if (this.running || this.halted) return
    const turn = this.turns.shift()
    if (!turn) return this.update()
    const { conversation, choice, time } = this.chat, { model, effort } = choice.get()
    conversation.draw({ type: "turn", id: this.id("turn"), text: "", images: 0, model, effort, ...turn.start })
    conversation.setPhase("turn", { driver: "Codex" })
    const running = (this.running = { turn, stop: () => {}, since: time.now() })
    this.update()
    const job = this
    running.stop = this.stage.play((function* () {
      yield* turn.body()
      job.finish("completed")
    })())
  }

  private finish(status: "completed" | "interrupted") {
    const { conversation, time } = this.chat
    conversation.draw({ type: "done", status, ms: time.now() - this.running!.since })
    conversation.setPhase("")
    this.running = null
    this.next()
  }

  // What was interrupted comes again once the user writes something.
  private stop() {
    if (!this.running) return
    const { turn, stop } = this.running
    stop()
    this.halted = true
    this.turns.unshift({ ...turn, start: { ...turn.start, from: "fern", text: "" } })
    this.finish("interrupted")
    this.update()
  }

  // The state of the whole chat follows from everybody in it.
  private update() {
    const { question, head, busy } = this.chat, { rows, open, running } = this
    const state = rows.some(({ state }) => state === "failed") ? "failed" : question.get() ? "asks" : running || open ? "working" : rows.length ? "finished" : ""
    busy.set(rows.some(({ state }) => state === "working" || state === "returned"))
    head.patch({ state, ended: state === "finished" ? head.get().ended || "Just now" : "" })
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

  // The last thing that the Orchestrator said starts these agents.
  add(...agents: readonly Agent[]) {
    const message = this.chat.conversation.live.get().findLast((entry) => entry.type === "message" && entry.role === "assistant")
    if (message) this.chat.agents.add(message.key, ...agents)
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

  // An agent works through its steps. `from` and `to` say which part of the whole work that is.
  *work(agent: Agent, steps: readonly Work[], from = 0, to = 1): Script {
    for (const [i, { says, takes }] of steps.entries()) {
      this.change(agent, { state: "working", now: says })
      yield takes * 1000
      agent.row.patch({ share: from + ((to - from) * (i + 1)) / steps.length })
    }
  }

  // The agent is done with its work. The Orchestrator checks it next.
  handIn(agent: Agent, body: () => Script) {
    this.chat.agents.send(agent.key, lead, "done")
    this.change(agent, { now: "Waiting for its check", share: 1 })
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
    this.change(agent, { state: "returned", share: 0 })
  }

  // The Orchestrator asks the user, because the agent cannot go on alone.
  ask(agent: Agent, text: string, options: readonly string[], state: "asks" | "failed" = "asks") {
    const { conversation, choice, question } = this.chat, { model, effort } = choice.get()
    const heading: Heading = {
      type: "heading", key: conversation.nextKey("turn"), model, family: family(model), effort, cause: [{ from: agent.key, kind: "question" }], settled: new Store(true),
    }
    const message = new Message(conversation.nextKey("message"), "assistant", model)
    message.document.update(text)
    message.document.format()
    message.state.patch({ text, shown: text })
    question.set({ entries: [heading, message], options })
    this.change(agent, { state })
  }

  private id(kind: string) {
    return kind + "-" + ++this.serial
  }
}
