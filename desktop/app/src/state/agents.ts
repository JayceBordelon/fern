// The agents of the run: who works for whom, what each one does and the messages between them. The daemon
// streams rows and messages, and at most one refresh per frame turns them into what a screen shows. A member that
// did not change stays the same object.
import type { Bridge, Events } from "../bridge/bridge"
import type { FileRow, LiveStatus } from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import { Crew, type AskedQuestion, type Exchange } from "../lib/crew"
import { Flights, type Flight } from "../lib/flights"
import type { Family } from "../lib/models"
import { closed, outline, type Lead, type Node, type Outline, type Stop } from "../lib/outline"
import { pageClock, type Clock } from "../lib/stream"
import { grow, type Branch } from "../lib/tree"
import { agentStates, agentWords, type AgentState } from "../lib/words"
import { placeWork, type Turn } from "../lib/work"
import type { Questions } from "./questions"
import { Store } from "./store"

// Stands for the Orchestrator wherever an agent has a key.
export const lead = "lead"

export interface Member {
  key: string
  // Whoever started it, or who stands above that one if it has left the panel. Then the keys of those who have to finish first.
  parent: string
  after: readonly string[]
  state: AgentState
  title: string
  // The short name of its model, or nothing if that is not known.
  model: string
  // What it does right now, or nothing if nobody knows more than that it works.
  now: string
  // How much of its work is done, from 0 to 1. Nobody knows it before the agent has said so.
  share: number | undefined
  // Whether it is at work this moment. Whoever waits for others or cannot be reached has the state of work without that.
  works: boolean
  // When it turned to what it does, on the clock of this window, or nothing if nobody knows.
  since: number | undefined
}

// How long a text stays, so that a quick series of them can be read, and how long a line takes to close.
const reading = 1000, closing = 240

function stateOf({ key, state, grade }: Node, asking: ReadonlySet<string>): AgentState {
  if (asking.has(key)) return "asks"
  if (state === "failed" || state === "queued" || state === "reported") return state
  if (state === "done") return "finished"
  if (closed({ state })) return "stopped"
  return grade?.tone === "return" ? "returned" : "working"
}

// The sign already says that it works, and those it waits for stand below it.
const said = /^(working|in progress|waiting on \d+ child tasks?)\W*$/i

function doing({ state, status, asked, step, say }: Node) {
  if (asked) return "Waiting for an answer"
  if (state === "offline") return "No connection"
  if (state === "waiting") return said.test(status) ? "" : status
  return [step, say].find((text) => text && !said.test(text)) ?? (state === "starting" ? "Starting" : "")
}

function memberOf(node: Node, asking: ReadonlySet<string>, parent = lead, since?: number): Member {
  const [done = 0, total = 0] = node.progress?.split("/").map(Number) ?? [], state = stateOf(node, asking), works = node.state === "working" || node.state === "starting"
  return {
    key: node.key, parent, after: node.task?.after ?? [], state, title: node.title, model: node.runs,
    now: state === "working" || state === "returned" ? doing(node) : "", share: total ? done / total : undefined, works, since: works ? since : undefined,
  }
}

// The most urgent one first. Work that was sent back is work like any other, so going on with it moves nobody.
const rank = ({ state }: Member) => agentStates.indexOf(state === "returned" ? "working" : state)

// Keeps every member, and the list itself, that is the same as before.
function share(previous: readonly Member[], next: Member[]) {
  const known = new Map(previous.map((member) => [member.key, member]))
  const members = next.map((member) => {
    const old = known.get(member.key)
    return old && JSON.stringify(old) === JSON.stringify(member) ? old : member
  })
  return members.length === previous.length && members.every((member, i) => member === previous[i]) ? previous : members
}

const same = <T>(known: T, next: T) => (JSON.stringify(known) === JSON.stringify(next) ? known : next)

const messageKinds: Record<string, string> = { done: "Result", note: "Note", answer: "Answer", question: "Question", brief: "Task" }

export interface Letter {
  kind: string
  from: string
  to: string
  text: string
}

export interface AgentOptions {
  bridge: Bridge
  questions: Questions
  // An agent changed a file, live or while this window caught up.
  file: (file: FileRow, live: boolean) => void
  // The daemon is back, so what depends on the run may have changed.
  reconnected: () => void
  reducedMotion?: () => boolean
  // Whether the window is in the background.
  hidden?: () => boolean
  clock?: Clock
  timers?: Timers
}

export class Agents {
  // Those who stand beside the chat, as `placeWork` says, in the order of their lines.
  readonly running = new Store<readonly Member[]>([])
  // Whoever had a line until now, where it was, for as long as it takes to close.
  readonly leaving = new Store<readonly Branch<Member>[]>([])
  // The clock of this window, once a second while somebody works.
  readonly time = new Store(0)
  // Those who were done, by the entry of the conversation after which the chat says so.
  readonly settled = new Store<ReadonlyMap<string, readonly Member[]>>(new Map())
  // How long the work took, by each ending after which nothing was left to do.
  readonly took = new Store<ReadonlyMap<string, number>>(new Map())
  readonly connection = new Store<LiveStatus>("connecting")
  readonly flights = new Store<readonly Flight[]>([])
  // What changed, for a screen reader.
  readonly announcement = new Store("")
  // The task of each agent by the id of the agent, for a turn that one of them started.
  readonly names = new Store<Record<string, { key: string; title: string }>>({})
  // Everything about every agent, for whoever reads about one of them.
  readonly outline = new Store<Outline | null>(null)

  private crew = new Crew()
  private run = ""
  private generation = 0
  private turns: readonly Turn[] = []
  private whole = true
  private lead: Lead = { state: "idle" }
  private shown = true
  private replay = true
  private initialRoster = true
  private liveThrough = -1
  // Whether this run was live before, so that the next time is a reconnect.
  private seen = false
  private frame: number | null = null
  private arrivals: Exchange[] = []
  private rejections = new Map<number, string[]>()
  private announced = new Set<number>()
  // The keys of the rows whose question waits for the user.
  private asking: ReadonlySet<string> = new Set()
  // What each agent turned to last, and when. By key, until when its text stays, and how to stop waiting for the first of them.
  private turned = new Map<string, { to: string; at: number | undefined }>()
  private stays = new Map<string, number>()
  private stopWait: (() => void) | undefined
  private stopTime: (() => void) | undefined
  private readonly schedule: Flights
  private readonly clock: Clock
  private readonly timers: Timers
  private readonly hidden: () => boolean

  constructor(private readonly options: AgentOptions) {
    const { clock = pageClock, timers = pageTimers, hidden = () => document.hidden } = options
    this.clock = clock
    this.timers = timers
    this.hidden = hidden
    this.schedule = new Flights(() => this.flights.set(this.schedule.current), () => !clock.reducedMotion(), timers)
  }

  async start() {
    const { bridge } = this.options
    await bridge.listen("live-connection", (event) => this.connect(event))
    await bridge.listen("live-row", (row) => {
      if (row.file) {
        if (row.file.run_id === this.run) this.options.file(row.file, this.connection.get() === "live")
        return
      }
      const replay = this.connection.get() !== "live", [item] = Object.values(row) as { ts_ms?: number }[]
      if (!this.crew.row(row, { replay, initialRoster: this.initialRoster })) return
      this.noteTurns(item?.ts_ms, replay)
      this.refresh()
    })
    await bridge.listen("live-msg", (event) => this.message(event))
  }

  async follow(run: string) {
    if (run === this.run) return
    const token = ++this.generation
    this.run = run
    this.arrivals = []
    this.rejections.clear()
    this.crew = new Crew(run, (message) => {
      if (this.connection.get() === "live" && this.visible) this.arrivals.push(message)
    })
    this.liveThrough = -1
    this.connection.set("connecting")
    this.seen = false
    this.initialRoster = this.replay = true
    this.options.questions.reset()
    this.announced.clear()
    this.turned.clear()
    this.schedule.hide()
    this.outline.set(null)
    this.arrange()
    this.refresh()
    try {
      await this.options.bridge.invoke("follow", { run })
    } catch {
      if (token !== this.generation) return
      this.connection.set("disconnected")
      this.refresh()
    }
  }

  // The Orchestrator is the session itself, so the session tells what it does.
  setLead(lead: Lead) {
    if (JSON.stringify(lead) === JSON.stringify(this.lead)) return
    this.lead = lead
    this.refresh()
  }

  // The turns of the conversation say when a piece of work was over. `whole` means that none is missing.
  setTurns(turns: readonly Turn[], whole: boolean) {
    this.turns = turns
    this.whole = whole
    this.arrange()
  }

  private connect({ run, status }: Events["live-connection"]) {
    if (run !== this.run) return
    this.connection.set(status)
    if (status === "live") {
      this.initialRoster = false
      this.replay = true
      if (this.seen) this.options.reconnected()
      this.seen = true
    }
    this.refresh()
  }

  private message({ run, replay, msg }: Events["live-msg"]) {
    if (run !== this.run) return
    if (msg.rejected?.length && !replay) this.rejections.set(msg.seq, msg.rejected)
    this.crew.message(msg, { replay, initialRoster: this.initialRoster })
    this.noteTurns(msg.ts_ms, replay)
    this.options.questions.settle(msg)
    this.refresh()
  }

  // This cannot wait for the next refresh, because a window in the background gets none. The daemon repeats a step without its
  // time, so nobody knows how old that is.
  private noteTurns(ts_ms: number | undefined, replay: boolean) {
    const now = this.timers.now(), at = ts_ms ? now - Math.max(0, Date.now() - ts_ms) : replay ? undefined : now
    for (const { id, state, step, say, progress, questions } of this.crew.workers.values()) {
      const to = JSON.stringify([state, step || say, progress, ...questions.keys()])
      if (this.turned.get(id)?.to !== to) this.turned.set(id, { to, at })
    }
  }

  private get visible() {
    return this.shown && !this.hidden()
  }

  // The screen shows or hides the agents, or the window went to the background. Messages never wait for them to
  // come back.
  setShown(shown = this.shown) {
    this.shown = shown
    if (this.visible) return this.refresh()
    this.arrivals = []
    this.schedule.hide()
    this.keepTime(false)
  }

  // One refresh per frame, however much arrives. A window in the background may get no frame until the user
  // returns, and what happened until then is not news.
  private refresh() {
    if (this.hidden()) this.replay = true
    this.frame ??= this.clock.requestFrame(() => {
      this.frame = null
      this.render()
    })
  }

  private render() {
    const { crew } = this, connection = this.connection.get(), previous = this.outline.get()
    if (connection === "live") this.liveThrough = Math.max(crew.received, crew.sent)
    const view = crew.view(connection, this.liveThrough), replay = this.replay || connection !== "live"
    this.replay = false
    const data = outline({ ...view, lead: this.lead })
    const referred = view.questions.filter(({ question }) => question.referred), [asked] = referred
    const before = this.asking, asking = (this.asking = new Set(referred.flatMap(({ id }) => data.agents.get(id)?.key ?? [])))
    this.outline.set(data)
    this.options.questions.update(asked, asked && data.agents.get(asked.id))
    this.announce(data, referred, replay ? [] : data.all.filter((node) => {
      const old = previous?.nodes.get(node.key)
      return !old || stateOf(old, before) !== stateOf(node, asking)
    }))
    this.names.set(same(this.names.get(), Object.fromEntries([...data.agents].map(([id, { key, title }]) => [id, { key, title }]))))
    this.arrange()
    if (this.visible) this.schedule.send(this.arrivals, this.rejections)
    this.arrivals = []
    this.rejections.clear()
  }

  // Puts everybody beside the chat, or where they were done.
  private arrange() {
    const data = this.outline.get(), { asking } = this
    const { running, settled, took } = placeWork(data?.all ?? [], this.turns, this.whole), before = this.settled.get(), shown = this.running.get()
    // Those who wait for their check have no line of their own, so nobody stands below them.
    const lines = new Set(running.filter(({ state }) => state !== "reported").map(({ key }) => key))
    const above = (node?: Node): string => (!node ? lead : lines.has(node.key) ? node.key : above(node.parent))
    const waits: number[] = [], members = running.toSorted((a, b) => a.position - b.position)
      .map((node) => this.steady(memberOf(node, asking, lines.has(node.key) ? above(node.parent) : lead, this.turned.get(node.agent ?? "")?.at), waits))
      .toSorted((a, b) => rank(a) - rank(b))
    this.stopWait?.()
    this.stopWait = waits.length ? this.timers.later(Math.min(...waits), () => this.arrange()) : undefined
    if (data && this.visible && !this.clock.reducedMotion()) this.close(shown, lines)
    this.running.set(share(shown, members))
    this.keepTime(this.visible && members.some(({ works }) => works))
    const lists = new Map([...settled].map(([key, nodes]) => [key, share(before.get(key) ?? [], nodes.map((node) => memberOf(node, asking)))]))
    if (lists.size !== before.size || [...lists].some(([key, list]) => list !== before.get(key))) this.settled.set(lists)
    if (JSON.stringify([...took]) !== JSON.stringify([...this.took.get()])) this.took.set(took)
    if (!data || !this.visible) return
    // A message of an agent without a line starts or ends at whoever stands above it.
    const parents = new Map(members.map(({ key, parent }) => [key, parent])), stops = new Map<string, Stop>([[lead, { key: lead, depth: 0 }]])
    const stop = (key: string): Stop => {
      const known = stops.get(key)
      if (known) return known
      const parent = stop(parents.get(key) ?? lead), made = { key, parent, depth: parent.depth + 1 }
      stops.set(key, made)
      return made
    }
    this.schedule.place(new Map([...data.agents].map(([id, node]) => [id, stop(parents.has(node.key) ? node.key : above(node.parent))])), new Set([lead, ...parents.keys()]))
  }

  // While somebody works on, a text stays until it could be read, and then the newest one comes. How long that takes goes into `waits`.
  private steady(member: Member, waits: number[]): Member {
    const { key, now, works } = member, before = this.running.get().find((other) => other.key === key), at = this.clock.now(), left = (this.stays.get(key) ?? 0) - at
    if (!now || now === before?.now) return member
    if (left > 0 && before?.now && before.works === works) {
      waits.push(left)
      return { ...member, now: before.now }
    }
    this.stays.set(key, at + reading)
    return member
  }

  // Whoever has no line any more leaves the panel.
  private close(before: readonly Member[], lines: ReadonlySet<string>) {
    if (before.every(({ key, state }) => state === "reported" || lines.has(key))) return
    const left = grow(lead, before).rows.filter(({ key }) => !lines.has(key))
    this.leaving.set([...this.leaving.get(), ...left])
    this.timers.later(closing, () => this.leaving.set(this.leaving.get().filter((row) => !left.includes(row))))
  }

  private keepTime(on: boolean) {
    if (on === !!this.stopTime) return
    const tick = () => {
      this.time.set(this.timers.now())
      this.stopTime = this.timers.later(1000, tick)
    }
    if (on) return tick()
    this.stopTime?.()
    this.stopTime = undefined
  }

  // Tells a question for the user once, and otherwise who has another state now, in one sentence for each state.
  private announce(data: Outline, questions: readonly AskedQuestion[], news: readonly Node[]) {
    const notices: string[] = []
    for (const { id, question } of questions) {
      const node = data.agents.get(id)
      if (!node || this.announced.has(question.seq)) continue
      this.announced.add(question.seq)
      notices.push(node.title + " asks: " + question.text)
    }
    if (!notices.length) {
      const titles = new Map<string, string[]>()
      for (const node of news) {
        const words = agentWords[stateOf(node, this.asking)]
        titles.set(words, [...titles.get(words) ?? [], node.title])
      }
      for (const [words, those] of titles) notices.push(those.join(", ") + ": " + words)
    }
    if (notices.length) this.announcement.set(notices.join(". "))
  }

  // The messages from and to an agent, the newest one first.
  letters(agent: string): readonly Letter[] {
    const name = (id: string) => this.names.get()[id]?.title ?? id
    return this.crew.traffic.filter(({ from, to }) => from === agent || [to].flat().includes(agent)).toReversed()
      .map(({ kind, from, to, text }) => ({ kind: messageKinds[kind] ?? kind, from: name(from), to: Array.isArray(to) ? to.length + " agents" : name(to), text }))
  }

  // What a tab or a title says about an agent.
  describe(id: string): { title: string; family: Family | "pending" } | undefined {
    const node = this.outline.get()?.agents.get(id)
    return node && { title: node.title, family: node.family }
  }
}
