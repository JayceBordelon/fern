// The agents of one run, from the rows and messages of the daemon. Only confirmed messages count.
import type { AgentMessage, LiveStatus, QueueRow, RosterRow, TaskRow } from "../bridge/data"
import { modelName, roleName } from "./models"
import { clean, line, safeText } from "./text"

const maxText = 8000, maxHistory = 60
const finals: ReadonlySet<string | null> = new Set(["done", "failed", "stopped"])
const kinds = new Set(["note", "question", "answer", "done"])
const ended: Record<string, AgentState> = { idle: "done", failed: "failed", stopped: "stopped" }

export type AgentState = "starting" | "working" | "waiting" | "offline" | "done" | "failed" | "stopped"

export interface Entry {
  seq?: number
  at?: number
  kind: string
  text: string
  re?: number | null
  status?: string | null
  escalated_from?: number
  asked?: number
  task?: string
  replies_to?: number[]
  by?: string
  answered?: boolean
  // "in" came from the agent, "out" went to it.
  dir?: "in" | "out"
  peer?: string
  to?: string
}

// A message on its way between agents. One without a number is a task or a result that the roster shows.
export interface Exchange extends Omit<Entry, "to"> {
  from: string
  to: string | string[]
  replay?: boolean
}

export interface OpenQuestion extends Entry {
  seq: number
  // Another agent was asked. Without it the Orchestrator was.
  peer?: string
  // The Orchestrator passed the question on to the user.
  referred?: boolean
}

export interface Agent {
  id: string
  alias: string
  name: string
  title: string
  model: string
  effort: string
  effortSource?: string
  full: boolean
  access?: string
  harness?: string
  workspace?: string
  parent?: string
  task?: string
  state: AgentState | null
  say: string
  reason: string
  step: string
  progress: [done: number, total: number] | null
  cost: number | null
  unpriced: boolean
  questions: Map<number, OpenQuestion>
  readonly question: OpenQuestion | null
  answers: Map<number, { question: OpenQuestion; replies: Set<number> }>
  note: { seq: number; text: string; at: number } | null
  reply: Entry | null
  end: { seq: number; replay: boolean } | null
  // Its worker ended and took it along.
  orphan?: boolean
  history: Entry[]
  seq: number
  // When it started first, and when its state changed last.
  since: number | null
  changed: number
  order: number
}

export interface AskedQuestion {
  id: string
  alias: string
  name: string
  model: string
  question: OpenQuestion
}

export interface CrewView {
  run: string
  connection: LiveStatus
  workers: Agent[]
  questions: AskedQuestion[]
  tasks: Map<string, TaskRow>
  queue: QueueRow | null
  traffic: Exchange[]
}

interface Moment {
  now?: number
  replay?: boolean
  // The rows describe a run that this window has not followed before.
  initialRoster?: boolean
}

const workerId = /^w\d{1,9}$/
const original = (message: { escalated_from?: number | null; seq?: number }) => message.escalated_from ?? message.seq!
const answeredId = (agent: Agent, message: AgentMessage) =>
  message.asked ?? agent.history.find((entry) => entry.seq === message.re)?.escalated_from ?? message.re!

function resetSignals(agent: Agent) {
  Object.assign(agent, { reason: "", say: "", step: "", progress: null })
}

function beginAttempt(agent: Agent) {
  resetSignals(agent)
  // An agent can restart while its other questions are still open.
  agent.state = agent.question ? "waiting" : "working"
  agent.reply = null
  agent.end = null
}

export class Crew {
  readonly workers = new Map<string, Agent>()
  readonly tasks = new Map<string, TaskRow>()
  queue: QueueRow | null = null
  traffic: Exchange[] = []
  // The newest message to and from the Orchestrator, and the newest event of an agent.
  received = -1
  sent = -1
  private after = -1
  private joined = 0
  private subagents = 0

  constructor(readonly run = "", private readonly onMessage?: (message: Exchange) => void) {}

  // Heldout workers keep their id. Other agents, such as Claude subagents, get s1, s2, ... as they join.
  worker(id: string) {
    const known = this.workers.get(id)
    if (known) return known
    const number = /^w(\d{1,9})$/.exec(id)
    const agent: Agent = {
      id, alias: /^w\d+$/.test(id) ? id : "s" + ++this.subagents, name: "Agent", title: "", model: "", effort: "", full: false,
      state: null, say: "", reason: "", step: "", progress: null, cost: null, unpriced: false,
      questions: new Map(), answers: new Map(), note: null, reply: null, end: null,
      get question() {
        return this.questions.values().next().value ?? null
      },
      history: [], seq: -1, since: null, changed: 0, order: number ? Number(number[1]) : 1e9 + this.joined++,
    }
    this.workers.set(id, agent)
    return agent
  }

  // One row of the roster. Tells what changed, or nothing if nothing did.
  row(row: RosterRow | null, { now = Date.now(), replay = false, initialRoster = true }: Moment = {}) {
    const item = row && Object.values(row)[0]
    if (!item || item.run_id !== this.run) return null
    if (row.queue) {
      this.queue = row.queue
      return { queue: true }
    }
    if (row.task) return this.task(row.task, replay)
    const id = line((item as { agent_id?: string }).agent_id, 64)
    if (!id || id === "main" || id === "lead") return null
    if (row.agent) {
      const agent = this.worker(id), { agent: next } = row
      agent.name = roleName(next, agent.name)
      agent.parent = next.parent_id || "lead"
      agent.task = next.task_id
      agent.access = next.access
      agent.harness = next.harness
      agent.workspace = next.workspace
      if (next.model != null) agent.model = line(next.model, 64)
      if (next.effort != null) agent.effort = line(next.effort, 64)
      if (next.title != null) agent.title = line(next.title, maxText)
      if (Object.hasOwn(next, "effort_source"))
        agent.effortSource = ["default", "explicit"].includes(next.effort_source!) ? next.effort_source! : ""
      if (Object.hasOwn(next, "access")) agent.full = next.access === "full"
      return { id }
    }
    const { ts_ms } = item as { ts_ms?: number }
    const time = Number.isFinite(ts_ms) ? ts_ms! : now
    if (row.event) return this.event(id, row.event, time, replay, initialRoster)
    const agent = this.workers.get(id)
    if (!agent) return null
    if (row.milestone) {
      const { done, total, label } = row.milestone
      agent.step = line(label)
      agent.progress = Number.isSafeInteger(done) && done! >= 0 && Number.isSafeInteger(total) && total! > 0 && done! <= total! ?
        [done!, total!] : null
      return { id }
    }
    if ((agent.state !== "working" && agent.state !== "waiting") || time < agent.changed) return null
    const state = row.worker_state?.state
    if (state === "waiting" || state === "working") {
      if (agent.question) return null
      agent.state = state
      agent.changed = time
      agent.reason = state === "waiting" ? line(row.worker_state!.reason) : ""
      return { id }
    }
    if (row.speech && line(row.speech.text)) {
      agent.say = line(row.speech.text)
      return { id }
    }
    return null
  }

  private task(item: TaskRow, replay: boolean) {
    const id = line(item.task_id, 64)
    if (!id) return null
    const old = this.tasks.get(id)
    this.tasks.set(id, item)
    const agent = item.claimed_by, creator = item.created_by || "lead"
    const owner = agent ? this.workers.get(agent) : undefined
    if (owner && (!owner.task || owner.task === id) && (finals.has(item.state) || item.state === "cancelled")) this.closeAll(owner)
    if (agent && agent !== creator && old?.state !== item.state && !replay) {
      // A message that wakes a finished agent does not hand its task out again.
      const handed = old?.claimed_by !== agent || old.state === "queued"
      if (item.state === "in_progress" && handed)
        this.record({ from: creator, to: agent, kind: "brief", text: clean(item.brief, 16384) || line(item.title) })
      if (item.state === "done" && !this.worker(agent).reply)
        this.record({ from: agent, to: creator, kind: "done", text: clean(item.result, 16384) || line(item.title), task: id })
    }
    // A new attempt can reuse an existing agent, even after a finished result.
    if (old && old.state !== "in_progress" && item.state === "in_progress" && owner?.end) beginAttempt(owner)
    return { task: id }
  }

  private event(id: string, item: NonNullable<RosterRow["event"]>, time: number, replay: boolean, initialRoster: boolean) {
    if (Number.isSafeInteger(item.seq)) {
      if (item.seq! <= this.after) return null
      this.after = item.seq!
    }
    // Claude Code also reports the end of helpers that it never announced. Nobody has seen them work, so they are no agents.
    if (item.kind === "agent_end" && !workerId.test(id) && this.workers.get(id)?.since == null) return null
    const agent = this.worker(id), seq = Number.isSafeInteger(item.seq) ? item.seq! : agent.seq
    if (item.kind === "usage") {
      const usd = item.estimated_usd
      if (!Number.isFinite(usd) || usd! < 0) agent.unpriced = true
      agent.cost = agent.unpriced ? null : (agent.cost ?? 0) + usd!
      return { id }
    }
    const start = item.kind === "agent_start"
    // A queued resume can have an end and start with no final message between them. When mail ran ahead,
    // keep questions and results but drop the old turn's signals.
    if (seq < agent.seq) {
      if (!start && item.kind !== "agent_end") return null
      if (start) {
        resetSignals(agent)
        agent.changed = Math.max(agent.changed, time)
      }
      if (!agent.question && agent.state === "waiting") agent.state = "working"
      return { id }
    }
    agent.seq = seq
    agent.changed = time
    if (start) {
      agent.since ??= time
      // A resume already has a message from its sender.
      const first = !agent.end
      beginAttempt(agent)
      return { id, started: first }
    }
    if (item.kind !== "agent_end") return null
    // An end can be followed by an immediate restart with the same open questions. Only the result or an
    // explicit closure settles them.
    if (!agent.question && (!finals.has(agent.state) || agent.orphan))
      this.finish(agent, item.ok === false || item.ok === 0 ? "failed" : "done", seq, replay, initialRoster)
    return { id }
  }

  private remember(agent: Agent, entry: Entry) {
    if (entry.seq != null && agent.history.some((known) => known.seq === entry.seq)) return
    agent.history.push(entry)
    agent.history.sort((a, b) => a.at! - b.at! || (a.seq ?? Infinity) - (b.seq ?? Infinity))
    if (agent.history.length > maxHistory) agent.history.splice(0, agent.history.length - maxHistory)
  }

  // Both numbers refer to one question. It keeps its place when it passes up to the Orchestrator.
  private close(agent: Agent, id: number) {
    const question = agent.questions.get(id)
    if (!question) return
    agent.questions.delete(id)
    if (!agent.question && agent.state === "waiting") agent.state = "working"
    return question
  }

  private closeAll(agent: Agent) {
    for (const id of agent.questions.keys()) this.close(agent, id)
    agent.answers.clear()
  }

  private ask(agent: Agent, message: AgentMessage, entry: Entry) {
    const id = original(message)
    if (message.closed || agent.answers.has(id) || (message.escalated_from != null && agent.reply)) return
    const question: OpenQuestion = { ...entry, seq: message.seq }
    if (message.to !== "lead") question.peer = message.to
    if (message.referred || agent.questions.get(id)?.referred) question.referred = true
    agent.questions.set(id, question)
    agent.state = "waiting"
    agent.reason = ""
  }

  private markAnswer(agent: Agent, id: number, answered: boolean) {
    for (const entry of agent.history) {
      if (entry.kind !== "question" || original(entry) !== id) continue
      entry.answered = answered
      const other = entry.peer && this.workers.get(entry.peer)?.history.find((known) => known.seq === entry.seq)
      if (other) other.answered = answered
    }
  }

  private answer(agent: Agent, message: AgentMessage, at: number) {
    const id = answeredId(agent, message), question = this.close(agent, id)
    if (question) {
      // A rejection can arrive after the question has left the recent history.
      agent.answers.set(id, { question, replies: new Set() })
      agent.changed = Math.max(agent.changed, at)
    }
    agent.answers.get(id)?.replies.add(message.seq)
    this.markAnswer(agent, id, true)
  }

  // The daemon could not deliver a message after all.
  private reject(message: AgentMessage) {
    const { from, to, seq } = message, rejected = message.rejected ?? []
    for (const id of to === "*" ? rejected : [...rejected, from]) {
      const agent = this.workers.get(id)
      if (agent) agent.history = agent.history.filter((entry) => entry.seq !== seq)
    }
    const index = this.traffic.findIndex((sent) => sent.seq === seq), sent = this.traffic[index]
    if (sent) {
      if (Array.isArray(sent.to)) sent.to = sent.to.filter((id) => !rejected.includes(id))
      if (!Array.isArray(sent.to) || !sent.to.length) this.traffic.splice(index, 1)
    }
    if (message.kind === "question") {
      const agent = this.workers.get(from)
      if (agent) this.close(agent, original(message))
    }
    const asker = message.kind === "answer" && this.workers.get(to)
    if (!asker) return
    const id = answeredId(asker, message), saved = asker.answers.get(id)
    if (!saved?.replies.delete(seq) || saved.replies.size) return
    asker.answers.delete(id)
    asker.questions.set(id, saved.question)
    this.markAnswer(asker, id, false)
    asker.state = "waiting"
    asker.reason = ""
  }

  // The end in the roster and the final reply describe the same attempt, even on separate frames. Claude
  // sends no end for helpers cut off with their worker. Its process has ended, so they have too, and a late
  // end can still correct the outcome.
  private finish(agent: Agent, state: AgentState, seq: number, replay: boolean, initialRoster: boolean) {
    // New failures in a reconnect snapshot still need attention, without replaying traffic.
    if (!agent.end || agent.reply) agent.end = { seq, replay: replay && (initialRoster || state !== "failed") }
    agent.state = state
    agent.reason = ""
    agent.orphan = false
    for (const helper of this.workers.values()) {
      if (helper.parent !== agent.id || helper.task || !helper.alias.startsWith("s") || !helper.state || finals.has(helper.state)) continue
      helper.changed = Math.max(helper.changed, agent.changed)
      this.finish(helper, "stopped", seq, replay, initialRoster)
      helper.orphan = true
    }
  }

  private record(exchange: Exchange) {
    if (!exchange.replay) this.onMessage?.(exchange)
    this.traffic.push(exchange)
    if (this.traffic.length > maxHistory) this.traffic.shift()
  }

  // One message. A replayed one changes the state but never travels, so only new ones come back.
  message(message: AgentMessage, { replay = false, initialRoster = true, now = Date.now() }: Moment = {}): Exchange[] {
    const { seq, kind, from, to, status } = message ?? {}
    if (!Number.isSafeInteger(seq) || !kinds.has(kind)) return []
    if ((from !== "lead" && !workerId.test(from)) || (kind === "done" && !Object.hasOwn(ended, status!))) return []
    // The inbox still delivers peer copies to the Orchestrator. Only the original travels.
    if (message.copy_of != null || (message.run && message.run !== this.run)) return []
    if (to === "*" && !Array.isArray(message.recipients)) return []
    const peer = from !== "lead" && to !== "lead"
    if (peer && (!workerId.test(to) || from === to)) return []
    const cursor = to === "lead" ? "received" : "sent"
    const update = seq <= this[cursor]
    this[cursor] = Math.max(this[cursor], seq)
    if (message.rejected?.includes(to) || (update && message.rejected?.length)) {
      this.reject(message)
      return []
    }
    if (update) {
      const agent = kind === "question" && this.workers.get(from)
      if (!agent) return []
      const id = original(message), open = agent.questions.get(id)
      if (message.closed) {
        this.close(agent, id)
        agent.answers.delete(id)
      } else if (open) open.referred = message.referred === true
      return []
    }
    const at = Number.isFinite(message.ts_ms) ? message.ts_ms! : now
    const text = kind === "question" ? safeText(message.text) : clean(message.text)
    const entry: Entry = { seq, at, kind, text, re: message.re ?? null, status: status ?? null }
    if (message.escalated_from != null) entry.escalated_from = message.escalated_from
    if (message.asked != null) entry.asked = message.asked
    if (kind === "done" || kind === "note") {
      if (message.task) entry.task = message.task
      if (Array.isArray(message.replies_to)) entry.replies_to = message.replies_to
    }
    const targets = to === "*" ?
      [...new Set(message.recipients)].filter((id) => workerId.test(id) && !message.rejected?.includes(id)) : [to]
    if (!targets.length) return []
    const exchange: Exchange = { ...entry, from, to: to === "*" ? targets : to, replay }
    // task_done and the first result describe one delivery, even several frames apart. Later results name
    // their own mail and travel separately.
    const result = kind === "done" && this.traffic.findLast((sent) =>
      sent.task && sent.seq == null && sent.from === from && (!message.task || sent.task === message.task))
    if (result) Object.assign(result, exchange)
    else this.record(exchange)
    if (peer) {
      const sender = this.worker(from), reader = this.worker(to)
      if (kind === "question" && seq >= sender.seq) this.ask(sender, message, entry)
      this.remember(sender, { ...entry, dir: "in", peer: reader.id })
      this.remember(reader, { ...entry, dir: "out", peer: sender.id })
      if (kind === "answer" && message.re != null) this.answer(reader, message, at)
      if (kind === "done" && seq >= sender.seq) {
        sender.seq = seq
        this.closeAll(sender)
        this.finish(sender, ended[status!]!, seq, replay, initialRoster)
        sender.reply = entry
      }
    } else if (from === "lead") {
      if (kind === "answer" && message.by === "user") entry.by = "you"
      for (const id of targets) {
        const agent = this.worker(id)
        this.remember(agent, { ...entry, dir: "out", to })
        if (kind === "answer" && message.re != null) this.answer(agent, message, at)
      }
    } else this.report(this.worker(from), message, entry, at, replay, initialRoster)
    return replay ? [] : [exchange]
  }

  // What an agent tells the Orchestrator.
  private report(agent: Agent, message: AgentMessage, entry: Entry, at: number, replay: boolean, initialRoster: boolean) {
    const { seq, kind } = message
    this.remember(agent, { ...entry, dir: "in" })
    if (seq < agent.seq) return
    agent.seq = seq
    // Status signals have no number, so compare state changes on the daemon's clock. A note on its own
    // says nothing about whether the agent is still waiting.
    if (kind === "question" || kind === "done") agent.changed = Math.max(agent.changed, at)
    // The mailbox can pass the roster. A message newer than a final result belongs to the next attempt even
    // if its agent_start is still in the other stream.
    if (kind !== "done" && message.escalated_from == null && finals.has(agent.state)) beginAttempt(agent)
    if (kind === "question") this.ask(agent, message, entry)
    else if (kind === "done") {
      this.closeAll(agent)
      this.finish(agent, ended[message.status!]!, seq, replay, initialRoster)
      agent.reply = entry
    } else {
      agent.note = { seq, text: entry.text, at }
      agent.state ??= "working"
    }
  }

  // The name a person reads for an agent. Lookups and routes keep the real id. An agent that the roster has
  // not shown yet keeps its id until it joins.
  alias(id: string) {
    return this.workers.get(id)?.alias ?? id
  }

  describe(id: string) {
    const agent = this.workers.get(id)
    return [agent?.alias ?? id, agent?.name !== "Agent" && agent?.name, modelName(agent?.model)].filter(Boolean).join(" · ")
  }

  // What is known without the daemon: an agent that worked may have ended since, and a question newer than
  // `liveThrough` may be closed again by a later row of the replay.
  view(connection: LiveStatus = "live", liveThrough = Math.max(this.received, this.sent)): CrewView {
    // Claude reports usage for its web-fetch helper but never a start or an end.
    const workers = [...this.workers.values()].filter((agent) => agent.state || agent.task).sort((a, b) => a.order - b.order)
      .map((agent): Agent => {
        if (connection === "live") return agent
        if (agent.question) {
          const questions = new Map([...agent.questions].filter(([, { seq }]) => seq <= liveThrough))
          const state = !questions.size && agent.state === "waiting" ? "offline" : agent.state
          return { ...agent, state, questions, question: questions.values().next().value ?? null }
        }
        if (agent.state !== "working") return agent
        return { ...agent, state: connection === "connecting" && agent.seq < 0 ? "starting" : "offline" }
      })
    const questions = workers.flatMap(({ id, alias, name, model, questions }) =>
      [...questions.values()].filter((question) => !question.peer || question.referred)
        .map((question) => ({ id, alias, name, model, question })))
      .sort((a, b) => a.question.seq - b.question.seq)
    return { run: this.run, connection, workers, questions, tasks: this.tasks, queue: this.queue, traffic: this.traffic }
  }
}
