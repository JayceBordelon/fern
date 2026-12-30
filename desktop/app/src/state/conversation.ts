// The conversation: turns with their messages, tool calls, plans and commands. A stored row and a live event
// go through the same code. Every entry has a store of its own, so while text streams in, only the store of
// that message changes.
import type { CallStatus, Cause, CommandRow, Item, OutputEvent, Row, SaidRow, Step, TurnRow } from "../bridge/data"
import {
  callDetails, callPreview, duration, imageCount, nextStatus, operation, outcomes, preview, summarize, updateCall, usageText,
  type Call, type Detail, type Operation,
} from "../lib/activity"
import { grow } from "../lib/command"
import { pageTimers, type Timers } from "../lib/clock"
import { Markdown } from "../lib/markdown"
import { effortName, family, modelName, type Family } from "../lib/models"
import { Stream, pageClock, type Clock } from "../lib/stream"
import { cleanTerminal } from "../lib/text"
import type { Turn } from "../lib/work"
import { product } from "../product"
import type { HandoffResult } from "./handoffs"
import type { Inquiry } from "./approvals"
import type { Receipt } from "./recall"
import { Store } from "./store"

export interface MessageState {
  // All of the text so far, and what of it is on screen.
  text: string
  shown: string
  // Goes up with every change of `Message.document`.
  version: number
  // The formatting failed, so `shown` appears as it is.
  plain: boolean
}

export class Message {
  readonly type = "message"
  readonly document = new Markdown()
  readonly state = new Store<MessageState>({ text: "", shown: "", version: 0, plain: false })

  // `label` says who speaks.
  constructor(readonly key: string, readonly role: "user" | "assistant", readonly label: string, readonly sent?: Sent) {}
}

// A message as the daemon knows it: its id, and what it did to earlier ones.
export interface Sent {
  id: string
  about: string
}

export interface CallState {
  call: Call
  operation: Operation
  preview: string
  status: CallStatus
  // What the row says about the state: its progress, a decision it waits for, or how it ended.
  result: string
  details: Detail[]
  open: boolean
}

export class ToolCall {
  readonly state: Store<CallState>
  progress = ""
  elapsed = ""

  constructor(readonly key: string, readonly group: ToolGroup, id: string, readonly startedAt: number) {
    const call = { id }, act = operation(call)
    this.state = new Store({ call, operation: act, preview: "", status: "unknown", result: "", details: [], open: false })
  }
}

export interface GroupState {
  calls: readonly ToolCall[]
  // The summary, and the short form that is visible.
  title: string
  caption: string
  icon: string
  bad: number
  open: boolean
}

// Tool calls without anything between them.
export class ToolGroup {
  readonly type = "tools"
  readonly state = new Store<GroupState>({ calls: [], title: "", caption: "", icon: "tools", bad: 0, open: true })
  done = 0
  // The reader opened or closed something here, so the end of the turn leaves it alone.
  touched = false

  constructor(readonly key: string) {}
}

export class Plan {
  readonly type = "plan"
  readonly state = new Store<{ steps: readonly Step[]; done: number; open: boolean }>({ steps: [], done: 0, open: true })
  touched = false

  constructor(readonly key: string) {}
}

export class Command {
  readonly type = "command"
  readonly state: Store<{ row: CommandRow; open: boolean }>

  constructor(readonly key: string, row: CommandRow) {
    this.state = new Store({ row, open: true })
  }
}

// The line above a turn.
export interface Heading {
  type: "heading"
  key: string
  model: string
  family: Family
  effort: string
  // Whether the user started the turn, and otherwise the messages of agents that did.
  own: boolean
  cause: readonly Cause[]
  // When it began, on the clock of the daemon.
  at: number
  settled: Store<boolean>
}

export interface Ending {
  type: "ending"
  key: string
  status: "completed" | "failed" | "interrupted"
  at: number
  // How long the turn took.
  ms: number
  text: string
  usage: string
  // The replies as Markdown, and what the user sent if it can be tried again.
  copy: string
  prompt: string
  reason: string
}

export type Entry =
  | Message | ToolGroup | Plan | Command | Heading | Ending
  | { type: "note"; key: string; text: string }
  | { type: "switch"; key: string; from: string; to: string; text: string; why: string }
  | { type: "receipt"; key: string; receipt: Receipt }
  | { type: "handoff"; key: string; result: HandoffResult }
  | { type: "inquiry"; key: string; inquiry: Inquiry }

type Phase = "" | "turn" | "stop" | "replace"

export interface Status {
  phase: Phase
  // What the client does right now.
  label: string
  elapsed: string
  metrics: string
  // It waits for a decision of the user.
  waiting: boolean
  canStop: boolean
  // It has been silent for so long that a restart may help.
  silent: boolean
}

const phases: Record<string, string> = {
  thinking: "Thinking", writing: "Writing", planning: "Planning", compacting: "Compacting context", retrying: "Retrying",
}
const idle: Status = { phase: "", label: "", elapsed: "", metrics: "", waiting: false, canStop: false, silent: false }

interface Running {
  prefix: string
  model: string
  prompt: string
  heading: Heading
  answers: Message[]
  groups: ToolGroup[]
  plan?: Plan
  phase: string
  why: string
  steps: string
  usage?: { input?: number; output?: number }
}

// Where rows go: the running conversation, or one stored turn that is not on screen yet.
class Track {
  readonly entries: Entry[] = []
  readonly items = new Map<string, Message | ToolCall>()
  readonly active = new Map<string, ToolCall>()
  readonly stream: Stream
  turn: Running | null = null
  lastGroup: ToolGroup | null = null
  startedAt = 0

  // Playback measures no time.
  constructor(paint: (track: Track, key: string, text: string) => void, readonly playing: boolean, clock?: Clock) {
    this.stream = new Stream((key, text) => paint(this, key, text), clock)
  }
}

// A note between two turns belongs to the one before it.
function split(rows: readonly Row[]) {
  const turns: Row[][] = []
  for (const row of rows) {
    if (row.type === "turn" || !turns.length) turns.push([])
    turns.at(-1)!.push(row)
  }
  return turns
}

const bad = (status?: CallStatus) => Number(status === "failed" || status === "declined" || status === "interrupted")

export interface Options {
  // The reader gets close to the oldest turn that is here. Rejects if the daemon does not answer.
  older?: () => Promise<{ rows: Row[]; more: boolean }>
  // A text could not be formatted.
  formatError?: () => void
  clock?: Clock
  timers?: Timers
}

const sentAs = ({ id = "", corrects, joined }: TurnRow | SaidRow): Sent => ({
  id, about: [corrects && "Corrects “" + preview(corrects) + "”", joined && "Joined from " + joined + " follow-ups"].filter(Boolean).join(" · "),
})

export class Conversation {
  // What was already there when the window opened, and what has arrived since. A screen reader announces only
  // the second.
  readonly past = new Store<readonly Entry[]>([])
  readonly live = new Store<readonly Entry[]>([])
  readonly status = new Store<Status>(idle)
  // How many stored turns are not on screen yet, and whether the daemon has more.
  readonly older = new Store({ waiting: 0, more: false, asked: false })
  // Goes up whenever another conversation takes the place of this one.
  readonly opened = new Store(0)
  // Runs four times a second during a turn, also when the window is covered and draws no frames.
  readonly beats = new Set<() => void>()

  private track: Track
  private playback: Track | null = null
  private waitingTurns: Row[][] = []
  private commands = new Map<string, Command>()
  private early = { phase: "", why: "" }
  private quietSince: number | null = null
  private startedAt = 0
  private driver = ""
  private stopLater = false
  private stopTimer?: () => void
  private generation = 0
  private serial = 0
  private readonly timers: Timers

  constructor(private readonly options: Options = {}) {
    this.timers = options.timers ?? pageTimers
    this.track = this.liveTrack()
  }

  private liveTrack() {
    return new Track(this.paint, false, this.options.clock ?? pageClock)
  }

  get running() {
    return !!this.track.turn
  }

  clear() {
    this.generation++
    this.track.stream.clear()
    this.track = this.liveTrack()
    this.playback = null
    this.waitingTurns = []
    this.commands.clear()
    this.past.set([])
    this.live.set([])
    this.older.set({ waiting: 0, more: false, asked: false })
    this.opened.set(this.generation)
    this.setPhase("")
  }

  // Shows a stored conversation. The newest turns are there at once, the rest follows with `reveal`.
  open(rows: readonly Row[], more: boolean) {
    this.clear()
    this.waitingTurns = split(rows)
    const last = this.waitingTurns.at(-1)
    const running = last?.[0]!.type === "turn" && !last.some((row) => row.type === "done") ? this.waitingTurns.pop()! : []
    this.older.set({ waiting: this.waitingTurns.length, more, asked: false })
    for (const row of running) this.play(this.track, row)
    this.live.set([...this.track.entries])
  }

  // Older turns, for the space above the ones on screen.
  private prepend(rows: readonly Row[], more: boolean) {
    this.waitingTurns.unshift(...split(rows))
    this.older.set({ waiting: this.waitingTurns.length, more, asked: false })
  }

  // Asks for older turns. The next call asks again if nobody answers.
  async askOlder() {
    const { more, asked } = this.older.get(), { generation } = this
    if (!more || asked || !this.options.older) return
    this.older.patch({ asked: true })
    try {
      const page = await this.options.older()
      if (generation === this.generation) this.prepend(page.rows, page.more)
    } catch {
      if (generation === this.generation) this.older.patch({ asked: false })
    }
  }

  // Puts stored turns on top while `go` allows it, newest first and only complete ones. A long turn can take
  // several calls.
  reveal(go: () => boolean = () => true) {
    const ready: Entry[] = []
    while (this.waitingTurns.length && go()) {
      const turn = this.waitingTurns.at(-1)!
      this.playback ??= new Track(this.paint, true, this.options.clock ?? pageClock)
      do this.play(this.playback, turn.shift()!)
      while (turn.length && go())
      if (turn.length) break
      this.waitingTurns.pop()
      ready.unshift(...this.playback.entries)
      this.playback = null
    }
    if (ready.length) this.past.set([...ready, ...this.past.get()])
    this.older.patch({ waiting: this.waitingTurns.length })
  }

  // A live event.
  draw(row: Row) {
    this.play(this.track, row)
  }

  // Shows something of another part of the app at the end of the conversation.
  add(entry: Entry) {
    this.track.lastGroup = null
    this.push(this.track, entry)
  }

  remove(key: string) {
    for (const list of [this.past, this.live]) {
      const left = list.get().filter((entry) => entry.key !== key)
      if (left.length !== list.get().length) list.set(left)
    }
    this.track.entries.splice(0, Infinity, ...this.live.get())
  }

  removeAll(type: Entry["type"]) {
    for (const entry of [...this.past.get(), ...this.live.get()]) if (entry.type === type) this.remove(entry.key)
  }

  // When the turns on screen began and ended, the oldest one first. A message of the user can also arrive while one runs.
  get turns() {
    const turns: Turn[] = []
    for (const entry of [...this.past.get(), ...this.live.get()]) {
      if (entry.type === "heading") turns.push({ own: entry.own, from: entry.at, until: null, ending: "" })
      const last = turns.at(-1)
      if (entry.type === "message" && entry.role === "user" && last?.until === null) last.own = true
      if (entry.type === "ending" && last) Object.assign(last, { until: entry.at, ending: entry.key })
    }
    return turns
  }

  nextKey(type: string) {
    return type + "-" + ++this.serial
  }

  private push(track: Track, entry: Entry) {
    track.entries.push(entry)
    if (track === this.track) this.live.set([...track.entries])
  }

  private note(track: Track, text: string) {
    track.lastGroup = null
    this.push(track, { type: "note", key: this.nextKey("note"), text })
  }

  private play(track: Track, row: Row) {
    switch (row.type) {
      case "turn": {
        const own = row.from === "user", text = own ? row.text || imageCount(row.images) : ""
        if (own) this.put(track, { id: "user-" + row.id, role: "user", text }, false, sentAs(row))
        const from = { background: "after background work", command: "after your command", switch: "after the briefing" }[row.from as string]
        this.begin(track, own, own ? row.text : "", row.model, [effortName(row.effort), from].filter(Boolean).join(" · "), row.cause ?? [], row.at_ms ?? Date.now())
        track.startedAt = this.timers.now() - Math.max(0, Date.now() - (row.at_ms ?? Date.now()))
        if (!track.playing) this.startedAt = track.startedAt
        break
      }
      case "said":
        if (row.from === "command") this.note(track, "Added the result of " + preview(row.text) + " to this reply.")
        else this.put(track, { id: "said-" + row.id, role: "user", text: row.text || imageCount(row.images) }, false, sentAs(row))
        break
      case "item": this.put(track, row.item); break
      case "delta": this.put(track, { id: row.id, text: row.text, role: "assistant" }, true); break
      case "done": this.finish(track, row.status, row.message, row.ms); break
      case "command":
      case "output": this.command(track, row); break
      case "note": this.note(track, row.text); break
      case "switch":
        track.lastGroup = null
        this.push(track, { type: "switch", key: this.nextKey("switch"), from: modelName(row.from), to: modelName(row.to), text: row.text, why: row.why ?? "" })
        break
      default: this.update(track, row)
    }
  }

  // A command outlives the turn it started in. Its row can still wait for its place on the page.
  private command(track: Track, event: CommandRow | OutputEvent) {
    const known = this.commands.get(event.id)
    if (known) {
      const { row } = known.state.get()
      known.state.patch({ row: event.type === "output" ? grow(row, event) : { ...row, ...event } })
      return
    }
    for (const turn of this.waitingTurns) {
      const at = turn.findIndex((row) => row.type === "command" && row.id === event.id)
      if (at < 0) continue
      const row = turn[at] as CommandRow
      turn[at] = event.type === "output" ? grow(row, event) : { ...row, ...event }
      return
    }
    if (event.type === "output") return
    const command = new Command(this.nextKey("command"), event)
    this.commands.set(event.id, command)
    track.lastGroup = null
    this.push(track, command)
  }

  // What the session does. `later` means that Stop waits for a compaction to finish.
  setPhase(phase: Phase, { waiting = false, driver = this.driver, later = false } = {}) {
    const decided = waiting !== this.status.get().waiting
    this.driver = driver
    this.stopLater = later
    if (!phase) {
      this.early = { phase: "", why: "" }
      this.quietSince = null
      this.stopTimer?.()
      this.stopTimer = undefined
      this.status.set(idle)
    } else {
      this.status.patch({ phase, waiting })
      if (waiting) this.track.stream.flush()
      if (!this.stopTimer) {
        if (!this.track.turn) this.startedAt = this.timers.now()
        this.beat()
      }
      this.tick()
    }
    if (decided) for (const call of this.track.active.values()) this.showResult(call)
  }

  // A covered window can lose its frames and the events of its layout, but it keeps its timers.
  private beat = () => {
    this.stopTimer = this.timers.later(250, () => {
      this.beat()
      this.tick()
      for (const act of this.beats) act()
    })
  }

  private tick() {
    const { phase, waiting } = this.status.get()
    if (!phase) return
    this.track.stream.flushIfStalled()
    const { turn, active } = this.track, { stopLater: later, driver } = this
    const now = this.timers.now(), step = turn ? turn.phase : this.early.phase
    const [call] = active.values()
    const label =
      phase === "stop" ? (later ? "Stopping once the context is compacted" : "Stopping") :
      waiting ? "Waiting for your answer" :
      phase === "replace" ? "Restarting " + driver :
      step === "connecting" ? "Connecting to " + driver :
      step === "retrying" ? phases.retrying! :
      call ? call.state.get().operation.verb + (active.size > 1 ? " +" + (active.size - 1) : "") :
      phases[step] || "Working"
    const why =
      phase === "stop" ? (later ? "Stop waits for the compaction, so its summary is kept. Stop again to interrupt now." : "") :
      step === "compacting" ? "This can take a minute or two." :
      step === "retrying" ? (turn ?? this.early).why : ""
    const silent = this.quietSince != null && phase === "turn" && !waiting && !active.size
    const quiet = silent && "No update from " + driver + " for " + duration(now - this.quietSince!)
    this.status.patch({
      label: label + "…", elapsed: duration(now - this.startedAt), silent, canStop: phase === "turn" || later,
      metrics: why || [quiet, turn?.steps, usageText(turn?.usage)].filter(Boolean).join(" · "),
    })
  }

  private begin(track: Track, own: boolean, prompt: string, model: string, effort: string, cause: readonly Cause[], at: number) {
    track.stream.clear()
    track.lastGroup = null
    track.active.clear()
    const heading: Heading = {
      type: "heading", key: this.nextKey("turn"), model: modelName(model), family: family(model), effort, own, cause, at, settled: new Store(false),
    }
    track.turn = { prefix: heading.key + "/", model: heading.model, prompt, heading, answers: [], groups: [], phase: "", why: "", steps: "" }
    this.push(track, heading)
    if (!track.playing) this.tick()
  }

  private update(track: Track, event: Row) {
    const { turn } = track
    if (event.type === "quiet") this.quietSince = event.seconds ? this.timers.now() - event.seconds * 1000 : null
    else if (event.type === "progress") {
      const { id, phase = "", detail = "" } = event
      const call = id && track.active.get(id)
      if (call) {
        call.progress = preview(detail)
        this.showResult(call)
      } else if (!id && turn) Object.assign(turn, { phase, why: detail })
      // A client can report what it is doing before it accepts the message.
      else if (!id) this.early = { phase, why: detail }
    } else if (turn && event.type === "plan") this.plan(track, turn, event.steps)
    else if (turn && event.type === "usage") turn.usage = event
    if (!track.playing) this.tick()
  }

  private plan(track: Track, turn: Running, steps: readonly Step[]) {
    if (!turn.plan) {
      turn.plan = new Plan(this.nextKey("plan"))
      track.lastGroup = null
      this.push(track, turn.plan)
    }
    const { state, touched } = turn.plan, done = steps.filter(({ status }) => status === "completed").length
    turn.steps = steps.length ? done + "/" + steps.length + " steps" : ""
    state.set({ steps, done, open: touched ? state.get().open : done < steps.length })
  }

  private put(track: Track, item: Item, append = false, sent?: Sent) {
    const { turn } = track, key = (turn?.prefix || "past/") + item.role + "/" + item.id
    if (item.role === "activity") return this.tool(track, key, item)
    let message = track.items.get(key) as Message | undefined
    if (!message) {
      const user = item.role === "user"
      message = new Message(this.nextKey("message"), user ? "user" : "assistant", user ? "You" : turn?.model || product, sent)
      track.items.set(key, message)
      track.lastGroup = null
      if (!user) turn?.answers.push(message)
      this.push(track, message)
    }
    const text = (append ? message.state.get().text : "") + (item.text || "")
    if (message.role === "user") {
      message.state.patch({ text, shown: text })
      return
    }
    // Nobody renders for this alone. What is on screen changes with `paint`.
    message.state.get().text = text
    if (turn && !turn.phase) {
      turn.phase = "writing"
      if (!track.playing) this.tick()
    }
    if (append) track.stream.append(key, item.text ?? "")
    else track.stream.replace(key, text)
  }

  private paint = (track: Track, key: string, shown: string) => {
    const { state, document } = track.items.get(key) as Message, { version, plain } = state.get()
    let failed = plain
    try {
      document.update(cleanTerminal(shown))
      if (!track.turn) document.format()
    } catch {
      failed = true
      if (!plain) this.options.formatError?.()
    }
    state.patch({ shown, version: version + 1, plain: failed })
  }

  private showResult(call: ToolCall) {
    const { status } = call.state.get()
    call.state.patch({
      result: status !== "inProgress" ? outcomes[status] : this.status.get().waiting ? "Awaiting decision…" : call.progress || outcomes.inProgress,
    })
  }

  private tool(track: Track, key: string, item: Item) {
    const { turn } = track
    let known = track.items.get(key) as ToolCall | undefined
    const added = !known
    if (!known) {
      if (!track.lastGroup) {
        track.lastGroup = new ToolGroup(this.nextKey("tools"))
        turn?.groups.push(track.lastGroup)
        this.push(track, track.lastGroup)
      }
      known = new ToolCall(this.nextKey("call"), track.lastGroup, item.id, this.timers.now())
      track.items.set(key, known)
    }
    const { group } = known, before = known.state.get(), previous = added ? undefined : before.status
    const call = updateCall(before.call, item), act = operation(call), status = nextStatus(previous, item.status, !!turn)
    if (turn && !track.playing && previous === "inProgress" && status !== "inProgress") {
      const elapsed = this.timers.now() - known.startedAt
      if (elapsed >= 1000) known.elapsed = duration(elapsed)
    }
    known.state.set({
      ...before, call, operation: act, preview: callPreview(call, act), status, details: callDetails(call, act, known.elapsed),
    })
    if (turn && status === "inProgress") {
      track.active.set(item.id, known)
      if (turn.phase === "retrying") turn.phase = ""
    } else track.active.delete(item.id)
    this.showResult(known)
    group.done += Number(status === "completed") - Number(previous === "completed")
    const state = group.state.get(), calls = added ? [...state.calls, known] : state.calls, failures = state.bad + bad(status) - bad(previous)
    const sample = calls.slice(0, 3).map((call) => call.state.get())
    group.state.patch({
      calls, bad: failures, icon: calls.length === 1 ? sample[0]!.operation.icon : "tools", ...summarize(sample, calls.length, failures),
    })
    if (turn && !track.playing) this.tick()
  }

  private finish(track: Track, status: "completed" | "failed" | "interrupted", reason?: string | null, ms = this.timers.now() - track.startedAt) {
    track.stream.flush(true)
    track.stream.clear()
    const { turn } = track
    if (!turn) return
    const failed = status === "failed", stopped = status === "interrupted"
    for (const { state, document } of turn.answers) {
      const { text, version, plain } = state.get()
      if (!plain) document.format()
      state.patch({ shown: text, version: version + 1 })
    }
    for (const { state } of [...track.active.values()]) {
      const { id } = state.get().call
      this.tool(track, turn.prefix + "activity/" + id, { id, status: stopped || failed ? "interrupted" : "unknown" })
    }
    for (const { state, touched, done } of turn.groups)
      if (!touched && !failed && !stopped && done === state.get().calls.length) state.patch({ open: false })
    const elapsed = ms < 1000 ? "<1s" : duration(ms)
    this.push(track, {
      type: "ending", key: this.nextKey("ending"), status, at: turn.heading.at + ms, ms,
      text: failed ? "Failed after " + elapsed : stopped ? "Stopped after " + elapsed : "Worked for " + elapsed,
      usage: usageText(turn.usage), copy: turn.answers.map(({ state }) => state.get().text).join("\n\n"),
      prompt: failed || stopped ? turn.prompt : "", reason: reason || "",
    })
    turn.heading.settled.set(true)
    const plan = turn.plan?.state
    plan?.patch({ steps: plan.get().steps.map((step) => (step.status === "inProgress" ? { ...step, status: "pending" } : step)) })
    track.turn = null
    track.lastGroup = null
  }

  // The reader opens or closes something. A single call opens with its group.
  toggle(entry: ToolGroup | Plan | Command | ToolCall, open: boolean) {
    if (entry instanceof ToolCall) entry.group.touched = true
    else if (!(entry instanceof Command)) entry.touched = true
    if (entry instanceof ToolGroup && open) {
      const { calls } = entry.state.get()
      if (calls.length === 1) calls[0]!.state.patch({ open })
    }
    ;(entry.state as Store<{ open: boolean }>).patch({ open })
  }

  // Opens everything, or closes it if all of it is open.
  expand() {
    const entries = [...this.past.get(), ...this.live.get()].flatMap((entry): (ToolGroup | Plan | Command | ToolCall)[] => {
      if (entry instanceof ToolGroup) return [entry, ...entry.state.get().calls]
      return entry instanceof Plan || entry instanceof Command ? [entry] : []
    })
    const open = entries.some((entry) => !entry.state.get().open)
    for (const entry of entries) this.toggle(entry, open)
  }
}
