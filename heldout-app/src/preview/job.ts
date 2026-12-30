// What the Orchestrator and the agents of a scripted chat can do. The scripts in `chats/` say what and when, and all of it
// reaches the window as events of the daemon.
import type { Criterion, Item, Step as PlanStep, TaskRow, TurnRow } from "@app/bridge/data"
import { Store } from "@app/state/store"
import type { Host } from "./host"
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
}

// What the Orchestrator says to an answer. If the user leaves the agent as it is, it does not go on.
export interface Reply {
  says: string
  leaves?: boolean
}

export type State = "queued" | "working" | "reported" | "returned" | "failed" | "finished"
const states: Record<State, string> = { queued: "queued", working: "in_progress", reported: "done", returned: "in_progress", failed: "failed", finished: "done" }

export class Agent {
  state: State = "queued"
  now = ""
  // How much of its work is done, from 0 to 1.
  share = 0
  // Its number for the daemon, once somebody has started it.
  id = ""
  criteria: Criterion[] = []
  sent = 0

  // `parent` started it, if that was not the Orchestrator, and those in `after` have to finish first.
  constructor(readonly key: string, readonly title: string, readonly parent = "", readonly after: readonly string[] = [], readonly model = "claude-opus-5-6") {}
}

// How long a message is on its way to whoever gets it.
export const arrival = 700

// Characters per second of a reply.
const speed = 190
const ending = "This is where the scripted preview ends, because no model stands behind it. In the app, I would start on this now."

type Start = Partial<TurnRow>
interface Turn {
  start: Start
  body: () => Script
}

const words = (from: string) => new Set(from.toLowerCase().match(/[a-z]{3,}/g))

// The offered answer that a text means: the same words, or a word that only this one has.
function choice(text: string, options: readonly string[]) {
  const said = words(text)
  const meant = options.filter((option) => [...words(option)].some((word) => said.has(word) && options.every((other) => other === option || !words(other).has(word))))
  return options.find((option) => option === text) ?? (meant.length === 1 ? meant[0] : undefined)
}

export class Job {
  readonly stage: Stage
  readonly agents: Agent[] = []
  // Everything is accepted, and nobody works any more.
  readonly finished = new Store(false)
  // What the Orchestrator says to a message that the script does not expect.
  heard: (text: string) => () => Script = () => () => this.say(this.open ? "Noted. I check the open tasks against it." : ending)
  // What comes next: a turn that was stopped, and then the results of the agents.
  private readonly turns: Turn[] = []
  private running: (Turn & { stop: () => void }) | null = null
  private halted = false
  // What the Orchestrator does with an answer, by the agent that waits for it, and which requests wait for an offered answer.
  private readonly asking = new Map<string, (text: string) => () => Script>()
  private readonly requests = new Map<number, (text: string) => void>()
  private serial = 0

  constructor(private readonly host: Host) {
    this.stage = new Stage(host.playback)
  }

  get open() {
    return this.agents.some(({ state }) => !["finished", "failed"].includes(state))
  }

  // Whether the user has to answer something.
  get asks() {
    return this.asking.size + this.requests.size > 0
  }

  // The Orchestrator does one thing at a time.
  think(agent: Agent, kind: string, body: () => Script) {
    this.turns.push({ start: { from: "agents", text: "", cause: [{ from: agent.id, kind, status: agent.state === "failed" ? "failed" : "idle" }] }, body })
    this.next()
  }

  // The user wrote something. The daemon passes it on once nothing else runs. An answer quotes the question of the agent.
  hear(text: string, body = this.heard(text), id = this.id("said"), about: Partial<TurnRow> = {}) {
    const [, agent = ""] = /^> .* (\w+) asks \(#\d+\)\n/.exec(text) ?? [], own = text.replace(/^(> .*\n)+\n/, "")
    this.halted = false
    this.begin({ start: { id, from: "user", text, ...about }, body: this.asking.get(agent)?.(own) ?? body })
  }

  // The daemon calls this whenever nothing runs any more.
  next() {
    if (this.running || this.halted || this.host.switching) return
    const turn = this.turns.shift()
    if (turn) this.begin(turn)
    else this.finished.set(this.agents.length > 0 && !this.open)
  }

  private begin(turn: Turn) {
    this.host.begin({ id: this.id("turn"), ...turn.start })
    this.run(turn)
  }

  // Another model leads now, and its first turn has begun. What was stopped comes after that.
  lead() {
    this.halted = false
    this.run({ start: { from: "switch" }, body: () => this.say("I have read the briefing and go on from there. The open tasks and the agents are the same.") })
  }

  private run(turn: Turn) {
    const { host } = this, running = { ...turn, stop: () => {} }
    this.running = running
    running.stop = this.stage.play((function* () {
      yield* running.body()
      host.finish()
    })())
  }

  // What was stopped comes again after the next message of the user.
  ended(status: string) {
    const { running } = this
    this.running = null
    if (!running || status === "completed") return
    running.stop()
    this.halted = true
    this.turns.unshift({ body: running.body, start: { from: "agents", text: "", cause: running.start.cause ?? [] } })
  }

  // The chat is closed, so nothing of its script goes on.
  end() {
    this.halted = true
    this.stage.close()
  }

  // A tool call of the Orchestrator.
  *call(item: Omit<Item, "id" | "role">, takes: number, report = "", failed = false): Script {
    const { host } = this, id = this.id("call"), draw = (more: Partial<Item>) => host.store({ type: "item", item: { id, role: "activity", ...item, ...more } })
    draw({ status: "inProgress" })
    yield takes * 1000
    draw({ status: failed ? "failed" : "completed", report, durationMs: Math.round(takes * 1000 * host.pace) })
  }

  plan(steps: readonly string[], done: number) {
    const status = (i: number): PlanStep["status"] => (i < done ? "completed" : i === done ? "inProgress" : "pending")
    this.host.store({ type: "plan", steps: steps.map((step, i) => ({ step, status: status(i) })) })
  }

  // A reply arrives in uneven pieces, as a model sends it.
  *say(text: string): Script {
    const id = this.id("text")
    let dice = text.length
    for (let at = 0; at < text.length; ) {
      dice = (dice * 37 + 11) % 97
      const size = 8 + (dice % 11)
      this.host.delta(id, text.slice(at, at + size))
      at += size
      yield (size / speed) * 1000 * (0.8 + (dice % 5) / 10)
    }
    yield 160
  }

  add(...agents: readonly Agent[]) {
    this.agents.push(...agents)
    for (const agent of agents) this.show(agent)
  }

  // Tells the window what an agent does. The daemon keeps it for a window that opens later.
  change(agent: Agent, fields: Partial<Pick<Agent, "state" | "now" | "share" | "criteria">>) {
    const { host } = this, before = agent.state
    Object.assign(agent, fields)
    const { state, id, title, now, share } = agent, starts = state !== before && ["working", "returned"].includes(state)
    if (now) host.steps[id] = [Math.round(share * 100), 100, now]
    if (starts) host.row("agent", { agent_id: id, task_id: agent.key, parent_id: this.who(agent.parent)?.id ?? "lead", role: "implementer", model: agent.model, effort: "high", title, access: "full", workspace: "own" })
    if (state !== before || fields.criteria) this.show(agent)
    if (starts) host.row("event", { agent_id: id, kind: "agent_start", seq: ++host.seq, ts_ms: host.now() })
    if (state === "failed") host.row("event", { agent_id: id, kind: "agent_end", ok: false, seq: ++host.seq, ts_ms: host.now() })
    if (now) host.row("milestone", { agent_id: id, done: Math.round(share * 100), total: 100, label: now })
    this.stage.look()
  }

  private show(agent: Agent) {
    const { host } = this, { key, title, state, id, after, criteria, sent } = agent, over = ["reported", "failed", "finished"].includes(state), known = host.tasks.get(key)
    const task: Omit<TaskRow, "run_id"> = {
      ...known, task_id: key, title, state: states[state], position: this.agents.indexOf(agent), claimed_by: id || null, created_by: this.who(agent.parent)?.id ?? "lead",
      parent_task_id: agent.parent || null, after: [...after], role: "implementer", model: agent.model, effort: "high", workspace: "own", full_access: true,
      created_ms: known?.created_ms ?? host.now(), finished_ms: over ? host.now() : null, attempt: sent + 1,
      rubric: agent.parent ? null : {
        state: state === "finished" ? "accepted" : state === "reported" ? "grading" : "open", passed: criteria.filter(({ result }) => result === "pass").length, total: criteria.length,
        criteria, returns: Array.from({ length: sent }, () => ({ agent: id, failed: criteria.filter(({ result }) => result === "fail").map((check) => ({ id: check.id })) })), changes: [],
      },
    }
    host.tasks.set(key, task)
    host.row("task", task)
  }

  private who(key: string) {
    return this.agents.find((agent) => agent.key === key)
  }

  // A message between two agents, or an agent and the Orchestrator, who has no name here.
  send(from: Agent | null, to: Agent | null, kind: string, text = "", more = {}) {
    const { host } = this, msg = { seq: ++host.seq, from: from?.id ?? "lead", to: to?.id ?? "lead", kind, text, re: null, ts_ms: host.now(), ...more }
    host.emit?.("live-msg", { run: host.run, replay: false, msg })
    return msg
  }

  start(agent: Agent) {
    agent.id ||= "w" + (this.agents.indexOf(agent) + 1)
    this.change(agent, { state: "working", now: "Reading its task" })
  }

  // An agent works through its steps. `from` and `to` say which part of the whole work that is.
  *work(agent: Agent, steps: readonly Work[], from = 0, to = 1): Script {
    for (const [i, { says, takes }] of steps.entries()) {
      this.change(agent, { now: says })
      yield takes * 1000
      this.change(agent, { share: from + ((to - from) * (i + 1)) / steps.length })
    }
  }

  // The agent waits for another one until something is true. It tells the daemon so, which keeps that for a window that opens later.
  *wait(agent: Agent, other: Agent, ready: () => boolean): Script {
    const { host } = this, tell = (state: string, reason: string) => {
      host.waits[agent.id] = reason
      host.row("worker_state", { agent_id: agent.id, state, reason, ts_ms: host.now() })
    }
    tell("waiting", other.title)
    yield ready
    tell("working", "")
  }

  // The agent is done with its work. The Orchestrator checks it next.
  handIn(agent: Agent, body: () => Script) {
    this.send(agent, null, "done", "Ready for the checks.", { status: "idle", task: agent.key })
    this.change(agent, { state: "reported", share: 1 })
    this.think(agent, "done", body)
  }

  // Runs the checks of an agent one after another. Returns how many pass.
  *check(agent: Agent, checks: readonly Check[], again = true): Script<number> {
    let passed = 0
    for (const [i, { run, evidence, failed }] of checks.entries()) {
      const fails = !!failed && !again, found = fails ? failed : evidence, id = "C" + (i + 1)
      yield* this.call({ kind: "commandExecution", text: run }, 0.8, found, fails)
      this.change(agent, { criteria: [...agent.criteria.filter((one) => one.id !== id), {
        id, pass: run + " passes", evidence: found, result: fails ? "fail" : "pass", confirmed: fails ? { by: "lead", evidence: found } : null,
      }] })
      if (!fails) passed++
    }
    return passed
  }

  accept(agent: Agent) {
    this.change(agent, { state: "finished" })
  }

  sendBack(agent: Agent) {
    this.send(null, agent, "note", "Some checks fail.")
    agent.sent++
    this.change(agent, { state: "returned", now: "Reading what is missing", share: 0 })
  }

  // The agent cannot decide this, so the Orchestrator passes its question on. The next message of the user answers it, and
  // `reply` says what comes of it. Meanwhile the others go on.
  *ask(agent: Agent, { why, text, options }: Asked, reply: (text: string) => Reply): Script {
    const { host } = this, job = this, question = this.send(agent, null, "question", text)
    let told = false
    host.mail.push(question)
    this.change(agent, { now: "Waiting for an answer" })
    const answer = (said: string) => {
      const option = choice(said, options)
      if (!option) return () => job.say(`This preview only knows two answers: “${options.join("” and “")}”.`)
      this.asking.delete(agent.id)
      host.mail = host.mail.filter((mail) => mail !== question)
      return function* () {
        yield 400
        yield* job.say(reply(option).says)
        job.send(null, agent, "answer", option, { re: question.seq })
        told = true
        job.change(agent, { now: "Reading your answer" })
      }
    }
    this.think(agent, "question", function* () {
      yield 500
      yield* job.say(why)
      Object.assign(question, { referred: true })
      host.emit?.("live-msg", { run: host.run, replay: false, msg: question })
      job.asking.set(agent.id, answer)
      job.stage.look()
    })
    yield () => told
  }

  // The agent has failed. The Orchestrator asks whether it tries again and waits for that. Returns whether it does.
  *askAgain(agent: Agent, { why, text, options }: Asked, reply: (text: string) => Reply): Script<boolean> {
    const { host } = this, job = this
    let left: boolean | undefined
    this.change(agent, { state: "failed" })
    this.think(agent, "done", function* () {
      const said: string[] = []
      yield 500
      yield* job.say(why)
      const request = ++host.seq
      job.requests.set(request, (answer) => void said.push(answer))
      host.request({ type: "questions", claude: true, request, questions: [{ id: "0", question: text, options: options.map((label) => ({ label })) }] })
      yield () => said.length > 0
      // Any other answer leaves the agent alone.
      const { says, leaves = false } = reply(choice(said.join(), options) ?? options.at(-1) ?? "")
      yield 400
      yield* job.say(says)
      left = leaves
      if (!leaves) job.change(agent, { state: "working", now: "Reading your answer" })
    })
    yield () => left !== undefined
    return !left
  }

  // The user chose an answer or wrote another one. Without a text, they skipped the question.
  answered(request: number, answers: Record<string, string>) {
    const answer = this.requests.get(request)
    this.requests.delete(request)
    answer?.(answers["0"] ?? "")
    this.stage.look()
  }

  private id(kind: string) {
    return kind + "-" + ++this.serial
  }
}
