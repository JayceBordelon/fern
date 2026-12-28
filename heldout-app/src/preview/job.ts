// What the Orchestrator and the agents of a scripted chat can do. The scripts in `chats/` say what and when.
import type { Criterion, Item, Step as PlanStep, TurnRow } from "@app/bridge/data"
import { Agent, type AgentRow, type FileChange } from "../state/agents"
import { Chat, type Head, type Question } from "../state/chat"
import { count } from "../lib/words"
import { grow, patch, type Change } from "./change"
import type { Playback } from "./playback"
import { Stage, type Script } from "./stage"

// One step of an agent. It takes seconds of the replay.
export interface Work {
  says: string
  kind: "read" | "edit" | "grep" | "commandExecution"
  on: string
  takes: number
  output?: string
  fails?: boolean
  change?: Change
}

export interface Check extends Criterion {
  // The command that decides, what it prints, and what it finds at a first attempt that is not good enough.
  run: string
  failed?: string
}

// Characters per second of a reply, and how often a step shows its progress.
const speed = 190, tick = 120
const ending = "This is where the scripted preview ends, because no model stands behind it. In the app, I would start on this now."

interface Turn {
  start: Partial<TurnRow>
  says: string
  body: () => Script
}

export class Job {
  readonly stage: Stage
  readonly lead: Agent
  readonly chat: Chat
  // What the Orchestrator says to a message that the script does not expect.
  heard: (text: string) => () => Script = () => () => this.say(this.open.length ? "Noted. I check the open tasks against it." : ending)
  private turns: Turn[] = []
  private running: { turn: Turn; stop: () => void; since: number } | null = null
  private halted = false
  private serial = 0

  constructor(id: string, head: Pick<Head, "title" | "project"> & Partial<Head>, readonly playback: Playback, readonly pace = 1) {
    const from = playback.now()
    this.stage = new Stage(playback)
    this.lead = new Agent("lead", { title: "Orchestrator", model: "Astra 6.3", parent: null, state: "idle", startedAt: 0 })
    this.chat = new Chat(id, head, this.lead, {
      clock: playback.clock, timers: playback, beat: playback.beat, now: () => (playback.now() - from) * pace,
    })
    this.chat.react = { send: (text) => this.hear(text), answer: (text) => this.answered(text), stop: () => this.stop() }
  }

  get now() {
    return this.chat.time.now()
  }

  private get others() {
    return this.chat.agents.list.get().slice(1).map(({ row }) => row.get())
  }

  private get open() {
    return this.others.filter(({ sign }) => sign !== "ok" && sign !== "stopped")
  }

  // The Orchestrator does one thing at a time.
  think(start: Partial<TurnRow>, says: string, body: () => Script) {
    this.turns.push({ start, says, body })
    this.next()
  }

  // The user wrote something. A turn that still runs goes on, and the answer comes after it.
  hear(text: string, body = this.heard(text)) {
    const { conversation } = this.chat, turn = { start: { from: "user", text }, says: "Reading message", body }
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
    const { conversation, choice } = this.chat, { model, effort } = choice.get()
    conversation.draw({ type: "turn", id: this.id("turn"), text: "", images: 0, model, effort, ...turn.start })
    conversation.setPhase("turn", { driver: "Codex" })
    const running = (this.running = { turn, stop: () => {}, since: this.now })
    this.lead.row.patch({ state: "working", sign: "", say: turn.says })
    this.update()
    const job = this
    running.stop = this.stage.play((function* () {
      yield* turn.body()
      job.finish("completed")
    })())
  }

  private finish(status: "completed" | "interrupted") {
    const { conversation } = this.chat, ms = this.now - this.running!.since
    conversation.draw({ type: "done", status, ms })
    this.lead.row.patch({ cost: this.lead.row.get().cost + ms * 2e-6 })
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

  // The Orchestrator's own state and that of the whole chat follow from everybody else.
  update() {
    const { question, head, outcome, conversation } = this.chat, { open, others } = this, asked = question.get()
    const failed = others.some(({ sign }) => sign === "bad"), over = !this.running && !open.length
    head.patch({ state: asked?.kind === "question" ? "asks" : failed ? "failed" : !over ? "working" : others.length ? "finished" : "" })
    if (this.running) return
    // The first end is the one that lists what changed.
    const last = conversation.live.get().at(-1)
    if (over && others.length && !outcome.get() && last?.type === "ending") {
      outcome.set(last.key)
      head.patch({ ended: "Just now" })
    }
    const busy = open.filter(({ state, sign }) => state === "working" && !sign || sign === "returned").length
    if (this.halted) this.lead.row.patch({ state: "waiting", sign: "stopped", say: "Until you write" })
    else if (asked) this.lead.row.patch({ state: "waiting", sign: "", say: asked.kind === "failure" ? "For your decision" : "For your answer" })
    else if (open.length) this.lead.row.patch({ state: "waiting", sign: "", say: busy ? "For " + count(busy, "agent") : "For an agent" })
    else this.lead.row.patch({ state: "done", sign: "ok", say: others.length ? count(others.filter(({ parent }) => parent === "lead").length, "task") + " accepted" : "", endedAt: this.now })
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

  add(...agents: Agent[]) {
    this.chat.agents.add(...agents)
    this.update()
  }

  tell(from: string, to: string, kind: string, text: string) {
    const { agents } = this.chat
    agents.send(from, to, kind)
    for (const key of new Set([from, to])) if (key !== "lead") agents.get(key)?.letter(kind, from, to, text)
  }

  change(agent: Agent, fields: Partial<AgentRow>) {
    agent.row.patch(fields)
    this.update()
    this.stage.look()
  }

  start(agent: Agent, brief: string) {
    this.tell(agent.row.get().parent!, agent.key, "task", brief)
    this.change(agent, { state: "working", say: "Reading its task", startedAt: this.now })
  }

  // An agent works through its steps. `from` and `to` say which part of the whole work that is.
  *work(agent: Agent, steps: readonly Work[], from = 0, to = 1, burn = 0.02): Script {
    for (const [i, step] of steps.entries()) {
      yield* this.step(agent, step, burn)
      agent.row.patch({ share: from + ((to - from) * (i + 1)) / steps.length })
    }
  }

  private *step(agent: Agent, { says, kind, on, takes, output = "", fails, change }: Work, burn: number): Script {
    this.change(agent, { state: "working", say: says })
    const command = kind === "commandExecution", since = this.now, lines = output.split("\n")
    const call = agent.step({ kind, ...(command ? { text: on } : { target: on }) })
    const before = change && this.written.get(agent.key + change.path), pieces = Math.max(1, Math.round((takes * 1000) / tick))
    for (let i = 1; i <= pieces; i++) {
      yield (takes * 1000) / pieces
      const share = i / pieces
      if (command) call.patch({ output: lines.slice(0, Math.floor(lines.length * share)).join("\n") })
      if (change) this.write(agent, grow(before, change, share))
    }
    call.patch({
      status: fails ? "failed" : "completed", output,
      call: { ...call.get().call, durationMs: Math.round(this.now - since), ...(command && { exitCode: fails ? 1 : 0 }) },
    })
    agent.row.patch({ cost: agent.row.get().cost + burn * takes })
  }

  // The last state of each file, to know what the next edit adds.
  private written = new Map<string, Change>()

  write(agent: Agent, change: Change) {
    this.written.set(agent.key + change.path, change)
    const file = patch(change), files = agent.files.get()
    agent.files.set(files.some(({ path }) => path === file.path) ?
      files.map((known): FileChange => (known.path === file.path ? file : known)) : [...files, file])
  }

  // The agent is done with its work. The Orchestrator checks it next.
  handIn(agent: Agent, result: string, says: string, body: () => Script) {
    this.tell(agent.key, "lead", "done", result)
    this.change(agent, { state: "reported", sign: "grading", say: "Waits for its turn", share: 1, endedAt: this.now })
    this.think({ from: "agent", cause: [{ from: agent.key, kind: "done" }] }, says, body)
  }

  // Runs the checks of an agent one after another. Returns how many pass.
  *check(agent: Agent, checks: readonly Check[], again = true): Script<number> {
    let passed = 0
    for (const { run, failed, ...check } of checks) {
      const fails = !!failed && !again
      agent.row.patch({ say: `Check ${passed + 1} of ${checks.length}` })
      yield* this.call({ kind: "commandExecution", text: run }, 0.8, fails ? failed : check.evidence ?? "", fails)
      this.settle(agent, { ...check, result: fails ? "fail" : "pass", evidence: fails ? failed : check.evidence })
      if (!fails) passed++
    }
    return passed
  }

  private settle(agent: Agent, check: Criterion) {
    agent.checks.set(agent.checks.get().map((known) => (known.id === check.id ? { ...known, ...check } : known)))
  }

  accept(agent: Agent) {
    this.change(agent, { state: "done", sign: "ok", say: count(agent.checks.get().length, "check") + " passed" })
  }

  sendBack(agent: Agent, reason: string, followUp: string) {
    this.tell("lead", agent.key, "returned", followUp)
    this.change(agent, { state: "working", sign: "returned", say: reason, share: 0, endedAt: null })
  }

  // An agent stops with an error that only the user can decide about. `short` stands in the row of agents.
  fail(agent: Agent, short: string, question: Omit<Question, "agent" | "kind">) {
    this.change(agent, { state: "failed", sign: "bad", say: short, endedAt: this.now })
    this.chat.ask({ agent: agent.key, kind: "failure", ...question })
    this.update()
  }

  // `short` stands in the row of agents.
  ask(question: Question, short: string) {
    this.chat.ask(question)
    this.change(this.chat.agents.get(question.agent)!, { state: "waiting", sign: "ask", say: short })
  }

  // The script of the chat decides what an answer means.
  answered: (text: string) => void = () => {}

  private id(kind: string) {
    return kind + "-" + ++this.serial
  }
}
