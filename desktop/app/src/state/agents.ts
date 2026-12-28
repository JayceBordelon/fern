// The agents of the run: who works for whom, what each one does and the messages between them. The daemon
// streams rows and messages, and at most one refresh per frame turns them into what a screen shows. A row that
// did not change stays the same object.
import type { Bridge, Events } from "../bridge/bridge"
import type { Cause, ChangedFiles, FileRow, LiveStatus, TaskRow } from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import { Crew, type AskedQuestion, type Exchange } from "../lib/crew"
import { Flights, type Flight } from "../lib/flights"
import { family, type Family } from "../lib/models"
import { branches, busy, closed, outline, type Branch, type Folds, type Lead, type Node, type Outline } from "../lib/outline"
import type { Grade } from "../lib/rubric"
import { pageClock, type Clock } from "../lib/stream"
import { product } from "../product"
import type { Questions } from "./questions"
import { Store, saved } from "./store"

// A finished row keeps its place this long, so that its end can be read there.
const settleMs = 1200, retryMs = 250

// The sign on a row: a question for the user, a failure, a return or how it ended.
export type Sign = "" | "ask" | "bad" | "returned" | "grading" | "ok" | "stopped"

export interface AgentRow {
  type: "row"
  key: string
  parent: string | null
  depth: number
  // Whether it has rows below it, and whether they are hidden.
  branch: boolean
  folded: boolean
  title: string
  id: string
  agent: string
  role: string
  family: Family | "pending"
  model: string
  via: boolean
  sub: boolean
  inherited: boolean
  state: string
  sign: Sign
  // Its question waits for the user.
  asks: boolean
  status: string
  extra: string
  progress: string
  step: string
  say: string
  grade: Grade | null
  // What a folded branch holds.
  rollup: string
  // Everything about it in one sentence, for a screen reader.
  description: string
}

// Finished work or a long queue in one line.
export interface GroupRow {
  type: "history" | "more"
  key: string
  parent: string
  depth: number
  title: string
  expanded: boolean
  done: boolean
  recheck: string
}

export type TreeRow = AgentRow | GroupRow

export interface Totals {
  // Assigned agents, including Claude subagents.
  agents: number
  running: number
  queued: number
  done: number
  finished: number
  paused: string
  // The models at work, or why none is.
  models: readonly { model: string; family: Family | "pending"; count: number }[]
  idle: string
  // Whether there are branches to fold, and whether some are folded or finished work is open.
  foldable: boolean
  folded: boolean
  history: boolean
}

export interface AgentDetails extends Pick<Node, "choice" | "access" | "cost" | "brief" | "result" | "workspace" | "reason"> {
  row: AgentRow
  task?: TaskRow
  messages: readonly { kind: string; from: string; to: string; text: string }[]
}

const summary = (list: unknown[]) => list.filter(Boolean).join(" · ")
const gradeSummary = ({ grade, status }: Pick<Node, "grade" | "status">) =>
  grade?.showScore ? summary([status !== grade.label && grade.label, grade.words, grade.note, grade.attempt]) : ""

function signOf(row: Node, hidden: readonly Node[], asking: ReadonlySet<string>): Sign {
  const { state, grade } = row
  if (asking.has(row.key) || hidden.some(({ key }) => asking.has(key))) return "ask"
  if (state === "failed" || grade?.tone === "fail" || hidden.some(({ state }) => state === "failed")) return "bad"
  if (grade?.tone === "return") return "returned"
  if (state === "reported") return "grading"
  return !closed(row) ? "" : state === "done" ? "ok" : "stopped"
}

function rowOf(row: Node, folded: boolean, asking: ReadonlySet<string>): AgentRow {
  const { key, title, id = "", role, model, via, sub = false, inherited = false, state, status, extra, step = "", say = "", grade, result } = row
  const hidden = folded ? row.nested : []
  const rollup = hidden.length ? hidden.length + (hidden.length === 1 ? " task" : " tasks") + " · " + hidden.filter(busy).length + " working" : ""
  const active = state !== "queued" && state !== "reported" && state !== "failed" && !closed(row) && !folded
  const progress = (active && row.progress) || ""
  return {
    type: "row", key, parent: row.parent?.key ?? null, depth: row.depth, branch: !!row.children.length, folded, title, id,
    agent: row.agent || "", role, family: row.family, model, via, sub, inherited, state, status, extra, progress, step, say,
    grade: grade ?? null, rollup, asks: asking.has(key), sign: signOf(row, hidden, asking),
    description: summary([
      title, id, key !== "lead" && role, model, via && "via Antigravity", sub && "Claude subagent", inherited && "Inherited", status,
      gradeSummary(row), extra, progress, step, say, row.questionText, result !== extra && result, rollup,
      hidden.some(({ key }) => asking.has(key)) && "Question", hidden.some(({ state }) => state === "failed") && "Failed task",
    ]),
  }
}

const treeRow = (branch: Branch, asking: ReadonlySet<string>): TreeRow =>
  branch.type === "row" ? rowOf(branch.row, branch.folded, asking) : {
    type: branch.type, key: branch.key, parent: branch.parent.key, depth: branch.depth, title: branch.title,
    expanded: branch.expanded, done: !!branch.done, recheck: branch.recheck ?? "",
  }

// Keeps every row, and the list itself, that is the same as before.
function share(previous: readonly TreeRow[], next: TreeRow[]) {
  const known = new Map(previous.map((row) => [row.key, row]))
  const rows = next.map((row) => {
    const old = known.get(row.key)
    return old && JSON.stringify(old) === JSON.stringify(row) ? old : row
  })
  return rows.length === previous.length && rows.every((row, i) => row === previous[i]) ? previous : rows
}

function totals({ all, count, slots, queued, done, finished, paused, running }: Outline, folds: Folds): Totals {
  const models = new Map<string, { model: string; family: Node["family"]; count: number }>()
  for (const { model, family } of running) {
    const known = models.get(model) ?? { model, family, count: 0 }
    known.count++
    models.set(model, known)
  }
  return {
    agents: count, running: slots, queued, done, finished, paused, models: [...models.values()],
    idle: running.length ? "" : all.find(({ state }) => state === "queued")?.extra || "No running agents",
    foldable: all.some(({ children }) => children.length), folded: !!folds.folded.size, history: !!folds.history.size,
  }
}

const messageKinds: Record<string, string> = { done: "Result", note: "Note", answer: "Answer", question: "Question", brief: "Brief" }

const foldNames = ["folded", "history", "extra"] as const
type FoldSets = Record<(typeof foldNames)[number], Set<string>>
function loadFolds(run: string): FoldSets {
  const stored = (saved.read("fern.folds.v1." + run) ?? {}) as Partial<Record<keyof FoldSets, unknown>>
  const load = (name: keyof FoldSets) => new Set<string>(Array.isArray(stored[name]) ? stored[name] : [])
  return { folded: load("folded"), history: load("history"), extra: load("extra") }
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
  readonly rows = new Store<readonly TreeRow[]>([])
  readonly totals = new Store<Totals>(totals(outline({ lead: { state: "idle" }, ...new Crew().view("connecting") }), loadFolds("")))
  readonly connection = new Store<LiveStatus>("connecting")
  readonly flights = new Store<readonly Flight[]>([])
  // What changed, for a screen reader.
  readonly announcement = new Store("")
  // The agents by id, for a turn that one of them started. It changes only with their names and models.
  readonly names = new Store<Record<string, { name: string; family: Family }>>({})
  // The agent whose details are open.
  readonly details = new Store<AgentDetails | null>(null)

  private crew = new Crew()
  private run = ""
  private generation = 0
  private data: Outline | null = null
  private folds = loadFolds("")
  private lead: Lead = { state: "idle" }
  private opened: string | null = null
  private shown = true
  private replay = true
  private initialRoster = true
  private liveThrough = -1
  // Whether this run was live before, so that the next time is a reconnect.
  private seen = false
  private frame: number | null = null
  private arrivals: Exchange[] = []
  private rejections = new Map<number, string[]>()
  // Finished rows that keep their place for a moment.
  private hold = new Map<string, () => void>()
  private announced = new Set<number>()
  // The keys of the rows whose question waits for the user.
  private asking: ReadonlySet<string> = new Set()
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

  // Set by the screen: whether the reader is at a row, so that it must not move.
  locked: (key: string) => boolean = () => false

  async start() {
    const { bridge } = this.options
    await bridge.listen("live-connection", (event) => this.connect(event))
    await bridge.listen("live-row", (row) => {
      if (row.file) {
        if (row.file.run_id === this.run) this.options.file(row.file, this.connection.get() === "live")
        return
      }
      if (this.crew.row(row, { replay: this.connection.get() !== "live", initialRoster: this.initialRoster })) this.refresh()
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
    for (const cancel of this.hold.values()) cancel()
    this.hold.clear()
    this.announced.clear()
    this.schedule.hide()
    this.folds = loadFolds(run)
    this.data = null
    this.close()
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
    this.options.questions.settle(msg)
    this.refresh()
  }

  private get visible() {
    return this.shown && !this.hidden()
  }

  // The screen shows or hides the agents, or the window went to the background. Messages never wait for them to
  // come back.
  setShown(shown = this.shown) {
    this.shown = shown
    if (!this.visible) {
      this.arrivals = []
      this.schedule.hide()
    } else this.refresh()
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
    const { crew } = this, connection = this.connection.get(), previous = this.data
    if (connection === "live") this.liveThrough = Math.max(crew.received, crew.sent)
    const view = crew.view(connection, this.liveThrough), replay = this.replay || connection !== "live"
    this.replay = false
    const data = (this.data = outline({ ...view, lead: this.lead }))
    const news: Node[] = []
    for (const item of data.all) {
      const old = previous?.nodes.get(item.key)
      if (!closed(item)) this.release(item.key)
      if (replay) continue
      if (old?.state !== item.state) {
        if (closed(item)) this.settle(item.key)
        news.push(item)
      } else if (item.grade?.showScore && gradeSummary(old) !== gradeSummary(item)) news.push(item)
    }
    const referred = view.questions.filter(({ question }) => question.referred), [asked] = referred
    this.asking = new Set(referred.flatMap(({ id }) => data.agents.get(id)?.key ?? []))
    this.options.questions.update(asked, asked && data.agents.get(asked.id))
    this.announce(data, referred, news)
    this.names.set(this.nameAgents())
    this.paint()
    if (this.visible) this.schedule.send(this.arrivals, this.rejections)
    this.arrivals = []
    this.rejections.clear()
  }

  // A question for the user opens the branches above it, once.
  private announce(data: Outline, questions: readonly AskedQuestion[], news: Node[]) {
    const notices: string[] = []
    for (const { id, question } of questions) {
      const row = data.agents.get(id)
      if (!row || this.announced.has(question.seq)) continue
      this.announced.add(question.seq)
      for (let { parent } = row; parent; { parent } = parent) this.folds.folded.delete(parent.key)
      notices.push(row.role + " " + row.id + " asks · " + question.text)
    }
    if (!notices.length) notices.push(...news.map((row) => summary([row.title, row.status, gradeSummary(row), row.extra])))
    if (notices.length) this.announcement.set(notices.join(". "))
  }

  private nameAgents() {
    const names = Object.fromEntries([...this.crew.workers.values()].map(({ id, name, model }) =>
      [id, { name: name !== "Agent" ? name : id, family: family(model) }]))
    const known = this.names.get()
    return JSON.stringify(names) === JSON.stringify(known) ? known : names
  }

  private paint() {
    const { data } = this
    if (!data) return
    const rows = branches(data.root, this.folds, new Set(this.hold.keys())).map((branch) => treeRow(branch, this.asking))
    this.rows.set(share(this.rows.get(), rows))
    const next = totals(data, this.folds)
    if (JSON.stringify(next) !== JSON.stringify(this.totals.get())) this.totals.set(next)
    if (this.visible) this.schedule.place(data.agents, new Set(this.rows.get().map(({ key }) => key)))
    this.detail()
  }

  private release(key: string) {
    this.hold.get(key)?.()
    this.hold.delete(key)
  }

  // A finished row folds away once nothing keeps it: the reader, its details or a message at its side.
  private settle(key: string) {
    this.release(key)
    const wait = (ms: number) => this.hold.set(key, this.timers.later(ms, () => {
      if (this.opened || this.schedule.holds(key) || this.locked(key)) return wait(retryMs)
      this.hold.delete(key)
      this.paint()
    }))
    wait(settleMs)
  }

  // Opens or closes a branch or a group.
  toggle(row: TreeRow) {
    const { folded, history, extra } = this.folds
    const set = row.type === "row" ? folded : row.type === "history" ? history : extra
    const key = row.type === "row" ? row.key : row.parent
    if (!set.delete(key)) set.add(key)
    this.saveFolds()
  }

  toggleAll() {
    const { folded } = this.folds
    if (folded.size) folded.clear()
    else for (const { key, children } of this.data?.all ?? []) if (children.length) folded.add(key)
    this.saveFolds()
  }

  toggleHistory() {
    const { folded, history } = this.folds
    if (history.size) history.clear()
    else {
      folded.clear()
      for (const row of this.data?.all ?? []) if (closed(row)) history.add(row.parent!.key)
    }
    this.saveFolds()
  }

  private saveFolds() {
    if (this.run) saved.write("fern.folds.v1." + this.run, Object.fromEntries(foldNames.map((name) => [name, [...this.folds[name]]])))
    this.paint()
  }

  // Shows the details of a row, by its key or by the id of an agent.
  show(id: string) {
    this.opened = this.data?.agents.get(id)?.key ?? this.data?.nodes.get(id)?.key ?? null
    this.detail()
  }

  readonly close = () => {
    this.opened = null
    this.details.set(null)
  }

  private detail() {
    const { data, opened } = this, row = opened && data?.nodes.get(opened)
    if (!row) return this.close()
    const { agent, choice, access, cost, brief, result, workspace, reason, task } = row
    const actor = (id: string) => data!.agents.get(id)
    const label = ({ from, to, kind }: Exchange) =>
      Array.isArray(to) ? "Broadcast" :
      kind === "note" && from !== "lead" && to !== "lead" && actor(from)?.parent !== actor(to) ? "Peer note" : messageKinds[kind] ?? kind
    const name = (id: string) => summary([actor(id)?.role ?? "Agent", actor(id)?.id ?? id])
    const next: AgentDetails = {
      row: rowOf(row, false, this.asking), task, choice, access, cost, brief, result, workspace, reason,
      messages: this.crew.traffic.filter(({ from, to }) => agent && (from === agent || [to].flat().includes(agent))).reverse()
        .map((message) => ({
          kind: label(message), from: name(message.from), text: message.text,
          to: Array.isArray(message.to) ? message.to.length + " agents" : name(message.to),
        })),
    }
    if (JSON.stringify(next) !== JSON.stringify(this.details.get())) this.details.set(next)
  }

  // The files an agent changed in its own worktree, or nothing if it has none.
  async changes(agent: string): Promise<ChangedFiles | undefined> {
    const groups = await this.options.bridge.invoke("code_files", { run: this.run, author: agent })
    return groups?.find(({ author }) => author === agent)
  }

  // What a tab or a title says about an agent.
  describe(id: string) {
    const row = this.data?.agents.get(id)
    return row && { title: row.title, family: row.family }
  }
}

// Why a turn started, for the line above it. `agent` is whose details to open, if an agent started it.
export function describeCause(cause: readonly Cause[], names: Agents["names"] extends Store<infer T> ? T : never) {
  if (!cause.length) return null
  const [first, ...others] = cause.filter(({ from }) => from !== "fern")
  if (!first) return { text: product + "’s note", agent: "", family: null }
  const { from, kind, status } = first, who = names[from]?.name ?? from
  const end = { failed: " failed", stopped: " stopped" }[status as string] ?? " finished"
  const text = others.length ? others.length + 1 + " agent messages" :
    who + (kind === "question" ? "’s question" : kind === "done" ? end : "’s note")
  return { text, agent: from, family: names[from]?.family ?? null }
}

