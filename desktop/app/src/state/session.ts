// The one session of the daemon: which turn runs, what goes out and what the daemon said about it. The daemon
// owns all of it. The last `session` frame and the events after it say what is true.
import type { Bridge } from "../bridge/bridge"
import type {
  ChatInfo, Connections as Servers, Grant, Harness, LedgerBody, MemoryBody, Model, Route, Row, SessionBody, SessionEvent, SessionFrame,
  Trouble, TurnRow, ViewRequest,
} from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import type { openImage } from "../lib/images"
import { clientName } from "../lib/models"
import type { Clock } from "../lib/stream"
import { product } from "../product"
import { Approvals } from "./approvals"
import { Composer } from "./composer"
import { Connections } from "./connections"
import { Conversation } from "./conversation"
import { Queue } from "./followups"
import { Handoffs, type HandoffResult } from "./handoffs"
import { History } from "./history"
import { Images } from "./images"
import { Memory } from "./memory"
import type { Questions, QuotedAnswer } from "./questions"
import { Recall, type Picked } from "./recall"
import { Store } from "./store"

const tidying = "Compacting the context between turns, so your next message does not wait."
const agentStates: Record<string, string> = { working: "working", waiting: "waiting for an answer", queued: "queued" }

// Why the session cannot go on or cannot start over, with what helps.
export interface Blocked {
  message: string
  agents: readonly { id: string; title: string; state: string }[]
  offers: readonly { label: string; run: () => void }[]
}

// Another model takes the chat over: it is checked, the turn ends, the model before it writes a briefing, and it starts.
export interface Switching {
  state: "asks" | "waits" | "writes" | "starts"
  from: string
  to: string
}

export interface SessionState {
  run: string | null
  workspace: string | null
  online: boolean
  // Nothing was sent yet, so the folder and the client can still change.
  empty: boolean
  phase: "" | "turn" | "stop" | "replace"
  // The first screen: a session is there and it is empty.
  start: boolean
  // The choice in the controls. It can be on its way to the daemon.
  driver: Harness
  model: string
  effort: string
  models: readonly Model[]
  // Why models cannot start now, by their ID.
  closed: Readonly<Record<string, string>>
  switching: Switching | null
  modelLocked: boolean
  effortLocked: boolean
  folderLocked: boolean
  grantsLocked: boolean
  // The message field holds a command, and what Enter does with it.
  mode: "plain" | "command"
  hint: string
  // The message can go out, and one is on its way.
  ready: boolean
  sending: boolean
  // How many commands of the user run.
  commands: number
  // What the client said about computer use.
  tools: string
  error: string
  receipt: string
  blocked: Blocked | null
  grants: readonly Grant[]
}

const initial: SessionState = {
  run: null, workspace: null, online: false, empty: true, phase: "", start: false, driver: "codex", model: "", effort: "", models: [],
  closed: {}, switching: null, modelLocked: true, effortLocked: true, folderLocked: true, grantsLocked: true, mode: "plain", hint: "", ready: false, sending: false, commands: 0,
  tools: "", error: "", receipt: "", blocked: null, grants: [],
}

type Outgoing = Extract<SessionBody, { op: "send" | "command" }>
// The message that the next one corrects.
export interface Correction {
  id: string
  earlier: string
  // The Orchestrator got it while the user still edited it.
  late: boolean
}

interface Delivery {
  body: Outgoing
  // What was in the field.
  draft: string
  answer: QuotedAnswer | null
}

// How long stopping may take before the daemon is asked for a new chat all the same.
const patience = 10_000
const wait = (timers: Timers, ms: number) => new Promise<void>((done) => void timers.later(ms, done))
const codeOf = (reason: unknown) => (reason as { code?: string } | undefined)?.code
const messageOf = (reason: unknown) => String((reason as Error | undefined)?.message ?? reason)
export const folderName = (path: string | null) => path?.split("/").at(-1)

export interface SessionOptions {
  bridge: Bridge
  questions: Questions
  // The run whose agents belong to this session.
  follow: (run: string) => void
  // The Orchestrator, or an agent through it, wants a file to be seen.
  view: (request: ViewRequest) => void
  // The daemon refused something because nobody is signed in.
  signedOut: () => void
  openImage?: typeof openImage
  clock?: Clock
  timers?: Timers
}

export type Place = "attach" | "model" | "settings" | "tools" | "chat"

export class Session {
  readonly state = new Store<SessionState>(initial)
  readonly conversation: Conversation
  readonly composer: Composer
  readonly images: Images
  readonly approvals: Approvals
  readonly handoffs: Handoffs
  readonly queue: Queue
  readonly recall: Recall
  readonly memory: Memory
  readonly history: History
  readonly connections: Connections
  readonly correcting = new Store<Correction | null>(null)
  // What was in the message field before a correction took its place.
  private aside = ""
  // Set by the app: opens the file picker, the menu with the models, a screen or a new chat.
  open: (place: Place) => void = () => {}

  private catalog: Model[] = []
  private route: Partial<Route> = {}
  // Goes up with every frame, so an answer from before it can tell.
  private frame = 0
  private oldest = 0
  private turn: TurnRow | null = null
  private trouble: Trouble | null = null
  private refused: { message: string; agents?: Blocked["agents"] } | null = null
  private servers: Servers | null = null
  private viewing: string | null = null
  // The message without an answer so far, and one that never got its answer.
  private sending: Delivery | null = null
  private doubt: Delivery | null = null
  private outgoing = new Map<string, { picked: Picked | null; settle?: QuotedAnswer["settle"]; images?: string[] }>()
  private preparing = false
  // Stop waits for a compaction to finish. A second Stop ends the turn at once.
  private stopLater = false
  // Goes out once the app has started the daemon again.
  private resubmit = false
  private choice: { model?: string; effort?: string; workspace?: string } | null = null
  private changes: Promise<void> | null = null
  // The folder of the last launch, which only an empty session takes.
  private asked: string | null = null
  private saved: string | null = ""
  private drafts = 0
  private stopSaving?: () => void
  private results = new Map<number, string>()
  private readonly timers: Timers

  constructor(private readonly options: SessionOptions) {
    const { questions, clock, timers = pageTimers } = options, { error } = this
    this.timers = timers
    this.conversation = new Conversation({
      clock, timers,
      formatError: () => {
        this.options.bridge.invoke("render_failed", { driver: this.state.get().driver }).catch(() => {})
        error("Showing plain text because formatting failed.")
      },
      older: async () => {
        const from = this.frame, page = (await this.request({ op: "page", before: this.oldest })) ?? {}, rows = page.rows ?? []
        if (from === this.frame) this.oldest = rows[0]?.seq ?? this.oldest
        return { rows, more: !!page.more && !!rows.length }
      },
    })
    this.composer = new Composer({
      attach: { title: "Attach an image", run: () => this.open("attach") },
      settings: { title: "Open Settings", run: () => this.open("settings") },
      model: { title: "Choose the model and effort", run: () => this.open("model") },
      restart: { title: "Start a new chat with an empty context", run: () => this.open("chat"), whole: true },
      tools: { title: "Open Connections", run: () => this.open("tools") },
      transcript: { title: "Expand or collapse tool calls", run: () => this.conversation.expand() },
    }, () => this.state.get().online, () => this.typed())
    this.images = new Images(() => !!this.sending, () => this.update(), options.openImage)
    this.approvals = new Approvals(async (answer) => {
      if (this.state.get().phase === "stop") throw new Error("This approval is no longer active.")
      return this.request({ op: "answer", ...answer })
    }, error, () => this.render(), (inquiry) =>
      this.conversation.add({ type: "inquiry", key: this.conversation.nextKey("inquiry"), inquiry }), timers.now)
    this.handoffs = new Handoffs((answer) => this.request({ op: "handoff", ...answer }), error, (result) => this.deliverHandoff(result),
      () => this.render(), timers.now)
    this.queue = new Queue((body) => this.request(body), error, (left) => {
      for (const id of this.queue.joined(left)) {
        this.outgoing.get(id)?.settle?.("removed")
        this.outgoing.delete(id)
      }
    }, (id, earlier, text, late) => this.correct(id, earlier, text, late), (text) => {
      this.write([this.composer.text.get(), text].filter(Boolean).join("\n\n"))
      void this.saveDraft()
    })
    this.recall = new Recall((body) => this.local("memory", body), () => {
      const { driver, model, models } = this.state.get()
      return clientName(driver, product) + " · " + models.find(({ id }) => id === model)?.name
    }, (receipt) => this.conversation.add({ type: "receipt", key: this.conversation.nextKey("receipt"), receipt }), timers)
    this.memory = new Memory((body) => this.changeMemory(body))
    this.history = new History((body) => this.local("ledger", body))
    this.connections = new Connections(async (harness) => {
      const { workspace } = this.state.get()
      if (!workspace) return { state: "workspace" }
      const list = await options.bridge.invoke("discover_connections", { workspace, harness })
      if (workspace !== this.state.get().workspace) throw new Error("The project changed.")
      this.handoffs.observe(list)
      return list
    })
    questions.state.subscribe(() => this.update())
  }

  // ---- the daemon

  // "offline" means that nobody answered, any other error is a no.
  private async request(body: SessionBody) {
    try {
      return await this.options.bridge.invoke("session", { body })
    } catch (reason) {
      if (codeOf(reason) === "signed_out") this.options.signedOut()
      throw reason
    }
  }

  private async local(...[area, body]: ["ledger", LedgerBody] | ["memory", MemoryBody]) {
    const { workspace, run } = this.state.get()
    if (!workspace) throw new Error("Choose a project first.")
    const reply = await this.options.bridge.invoke("local_data", area === "ledger" ? { workspace, area, body } : { workspace, area, body })
    const now = this.state.get()
    if (workspace !== now.workspace || run !== now.run) throw new Error("The project changed.")
    return reply
  }

  private async changeMemory(body: MemoryBody) {
    const reply = await this.local("memory", body)
    if (body.op === "list" || body.op === "recall") return reply
    this.recall.clear()
    if ((body.op === "reset" && body.scope !== "corrections") || body.op === "forget") {
      this.conversation.removeAll("receipt")
      this.recall.reset()
    }
    void this.recall.loadUsage()
    return reply
  }

  openPersonalization() {
    void this.memory.refresh()
    void this.recall.loadUsage()
  }

  // The sign-in screen says enough about a missing sign-in.
  private readonly error = (reason: unknown) => this.state.patch({ error: reason && codeOf(reason) !== "signed_out" ? messageOf(reason) : "" })

  private receipt(receipt: string) {
    this.state.patch({ receipt })
  }

  async start(info: ChatInfo) {
    this.asked = info.workspace
    // Claude starts with Opus.
    const first = (model: Model) => Number(model.id === "claude-opus-5-6")
    this.catalog = [...info.models].sort((a, b) => first(b) - first(a))
    this.handoffs.texts = info.handoff
    await this.options.bridge.listen("launched-again", (folder) => this.launched(folder))
    await this.options.bridge.listen("session-event", (event) => this.receive(event))
    if (info.problem) this.error(info.problem)
    this.render()
    this.composer.field?.focus()
    await this.connect()
  }

  readonly connect = async () => {
    this.setTrouble(null)
    if (!this.state.get().online)
      this.timers.later(400, () => {
        const { online, receipt } = this.state.get()
        if (!online && !this.trouble && !receipt) this.receipt("Connecting to the daemon…")
      })
    try {
      await this.options.bridge.invoke("session_open")
    } catch (reason) {
      this.receipt("")
      this.setTrouble({ message: messageOf(reason), offer: [] })
    }
  }

  // The app gave up on the daemon, which it says in the trouble. The next message tries again first.
  private get over() {
    return !this.state.get().online && !!this.trouble && !this.trouble.offer?.length
  }

  private launched(folder: string | null) {
    this.asked = folder
    const { run, empty, workspace } = this.state.get()
    if (this.over) return void this.connect()
    if (!run) return
    if (empty && folder && folder !== workspace) void this.changeRoute({ workspace: folder })
    else this.elsewhere()
  }

  private elsewhere() {
    const { workspace } = this.state.get()
    if (this.asked && this.asked !== workspace) this.receipt("This session runs in " + workspace + ". Start a new chat to change the folder.")
  }

  // Everything on the page comes from here and from the events that follow.
  private adoptFrame(frame: SessionFrame) {
    const { run } = this.state.get(), first = !run, other = run !== frame.run
    this.frame++
    if (other) {
      this.outgoing.clear()
      this.sending = this.doubt = null
      this.correcting.set(null)
      this.aside = ""
    }
    this.turn = null
    this.oldest = frame.rows[0]?.seq ?? 0
    this.stopLater = false
    this.state.patch({ run: frame.run, online: true, empty: frame.empty, phase: "", tools: "", commands: 0, error: "", receipt: "", grants: [], switching: null })
    this.setTrouble(null)
    this.refuse(null)
    this.approvals.clear()
    this.handoffs.reset()
    this.results.clear()
    this.queue.clear(!other)
    this.inventory(null)
    this.applyRoute(frame)
    if (!this.state.get().model) this.error("The session’s model is no longer in the catalog. Choose another one at the message box.")
    this.options.follow(frame.run)
    this.composer.forget()
    this.conversation.open(frame.rows, frame.more)
    for (const row of frame.rows) this.remember(row)
    if (this.conversation.running) {
      this.state.patch({ phase: "turn" })
      this.turn = frame.rows.findLast((row): row is TurnRow & { seq?: number } => row.type === "turn") ?? null
    }
    if (frame.empty) this.receipt(frame.rows.flatMap((row) => (row.type === "note" ? row.text : [])).join(" "))
    else if (first) this.elsewhere()
    // Text in the window is newer than what the daemon has.
    this.drafts++
    this.saved = frame.draft
    if (first && !this.composer.text.get()) this.write(frame.draft)
    else void this.saveDraft()
    if (this.viewing) this.request({ op: "viewing", agent: this.viewing }).catch(() => {})
    this.render()
    if (other) this.composer.field?.focus()
    const again = this.resubmit && !other
    this.resubmit = false
    if (this.sending) void this.deliver(this.sending)
    else if (again) void this.submit()
  }

  private remember(row: Row) {
    if (row.type === "command") this.composer.remember("!" + row.command)
    else if ((row.type === "said" && row.from !== "command") || (row.type === "turn" && row.from === "user")) this.composer.remember(row.text)
  }

  private receive(event: SessionEvent) {
    if (event.type === "session") return this.adoptFrame(event)
    // The daemon shows the message, so it has it, whatever became of the answer.
    const ids = event.type === "waiting" ? event.items.map(({ id }) => id) :
      event.type === "turn" || event.type === "said" || event.type === "command" ? [event.id] : []
    for (const sent of [this.sending, this.doubt]) if (sent && ids.includes(sent.body.id)) this.accepted(sent)
    const { conversation, state } = this
    switch (event.type) {
      case "offline":
        state.patch({ online: false, receipt: "Lost the connection to the daemon. Reconnecting…" })
        break
      case "engine_wait":
        this.receipt(product + " was updated. The previous daemon still runs agents, so this window connects when they finish.")
        break
      case "trouble":
        // Without a connection it is the reason why the app no longer tries.
        if (!state.get().online) this.receipt("")
        this.setTrouble(event.message ? { ...event, message: event.message } : null)
        break
      case "turn":
        this.turn = event
        this.stopLater = false
        state.patch({ phase: "turn", error: "", receipt: "" })
        this.begun()
        conversation.draw(event)
        if (event.from === "user") {
          this.composer.remember(event.text)
          this.delivered(event.id!)
        }
        break
      case "said":
        conversation.draw(event)
        if (event.from !== "command") this.composer.remember(event.text)
        this.delivered(event.id)
        for (const id of this.queue.joined(event.id)) this.outgoing.delete(id)
        return
      case "command":
        if (state.get().empty) {
          this.begun()
          this.receipt("")
        }
        // A page that is not loaded brings the row with it.
        if (event.seq! < this.oldest) return
        conversation.draw(event)
        if (event.status === "running") this.composer.remember("!" + event.command)
        break
      case "commands": state.patch({ commands: event.running }); break
      case "output": case "item": case "delta": case "plan": case "usage": case "progress": case "quiet": case "switch":
        conversation.draw(event)
        return
      case "note":
        // An empty session shows no rows. What /restart cleaned up comes here.
        if (state.get().empty) this.receipt(event.text)
        conversation.draw(event)
        return
      case "done": {
        conversation.draw(event)
        state.patch({ phase: "" })
        this.stopLater = false
        const { turn } = this, sent = this.outgoing.get(turn?.id ?? "")
        // The client never took it, so it is still the user's to send.
        if (event.accepted === false && turn?.from === "user") {
          sent?.settle?.("removed")
          if (!this.composer.text.get() && !this.sending && !this.composer.composing && !this.images.tiles.get().length) {
            this.write(turn.text)
            void this.saveDraft()
            if (sent?.images) this.images.restore(sent.images)
          }
        }
        this.outgoing.delete(turn?.id ?? "")
        this.turn = null
        break
      }
      case "waiting": this.queue.show(event); break
      case "route": this.applyRoute(event); break
      case "switching": state.patch({ switching: event.state && { state: event.state, from: event.from ?? "", to: event.to ?? "" } }); break
      case "grants": state.patch({ grants: event.items }); return
      case "learned": this.receipt("Saved a correction locally. Review it in Personalization."); return
      case "handoff": this.handoffs.receive(event); break
      case "tools":
        if (event.servers) {
          this.inventory(event.servers)
          this.handoffs.observe(event.servers)
        }
        if (state.get().driver === "codex") state.patch({ tools: event.computer ? "Computer use available" : "Computer use not reported" })
        break
      case "questions": case "approval": this.approvals.add(event); break
      case "resolved": this.approvals.remove(event.request); break
      case "stopping": this.stopLater = state.get().phase === "stop"; break
      case "compaction":
        if (event.state === "started" && !state.get().phase) this.receipt(tidying)
        else if (state.get().receipt === tidying) this.receipt("")
        break
      case "notice":
        this.error(event.message)
        if (event.stopping === false && conversation.running) {
          state.patch({ phase: "turn" })
          this.stopLater = false
        }
        break
      case "view_request":
        if (!event.replay && event.request) this.options.view({ ...event.request, run: state.get().run! })
        return
      default: return
    }
    this.render()
  }

  // ---- what the page shows

  private begun() {
    this.state.patch({ empty: false })
  }

  private inventory(next: Servers | null) {
    this.servers = next
    if (next) this.connections.observe(next)
    else this.connections.reset()
  }

  // Whether the next message belongs to an earlier one or to a question. Then a "!" is only a letter.
  private get answering() {
    return !!this.correcting.get() || !!this.options.questions.state.get().context || !!this.inquiry
  }

  // The question of the Orchestrator that the message field answers. A decision comes first.
  private get inquiry() {
    return this.approvals.review.get() ? undefined : this.approvals.asked.get()[0]
  }

  private canSend() {
    const { online, model } = this.state.get(), { composer, images } = this
    return (online || this.over) && !this.sending && !this.preparing && !composer.composing && !images.loading && !!model &&
      (!!composer.text.get().trim() || !!images.urls.length)
  }

  // What depends on the message field.
  private update() {
    const text = this.composer.text.get(), command = text.startsWith("!") && !this.answering
    this.state.patch({
      mode: command ? "command" : "plain", ready: this.canSend(),
      hint: !command ? "" : !text.slice(1).trim() ? "Type a shell command after the !" :
        "Enter runs this on your computer, in " + (folderName(this.state.get().workspace) || "the project") + ". The Orchestrator gets the output.",
    })
  }

  private render() {
    const { run, empty, phase, online, driver, switching } = this.state.get(), busy = !!phase, start = !!run && empty
    this.state.patch({
      start, sending: !!this.sending, modelLocked: !online || !!switching, effortLocked: busy || !online || !!switching || !!this.queue.size || !!this.handoffs.size,
      grantsLocked: busy || !online, folderLocked: !start || !online,
    })
    this.conversation.setPhase(online ? phase : "", {
      waiting: this.approvals.size > 0, driver: clientName(driver, product), later: this.stopLater,
    })
    this.update()
  }

  private setTrouble(trouble: Trouble | null) {
    this.trouble = trouble
    if (trouble) this.resubmit = false
    this.block()
  }

  private refuse(reason: Session["refused"]) {
    this.refused = reason
    this.block()
  }

  private block() {
    const { refused, trouble } = this, held = refused ?? trouble
    if (!held) return this.state.patch({ blocked: null })
    const replace = { label: "Restart " + clientName(this.state.get().driver, product), run: () => void this.replace() }
    const restart = { label: "Start a new chat", run: () => this.open("chat") }
    this.state.patch({
      blocked: {
        message: held.message,
        agents: (refused?.agents ?? []).map((agent) => ({ ...agent, state: agentStates[agent.state] ?? agent.state })),
        offers: refused ? [] : !trouble!.offer?.length ? [{ label: "Try again", run: () => void this.connect() }] :
          trouble!.offer.map((op) => (op === "replace" ? replace : restart)),
      },
    })
  }

  // ---- the route

  private applyRoute({ driver, model, effort, workspace }: Route) {
    const moved = workspace !== this.state.get().workspace, other = !!this.route.driver && driver !== this.route.driver
    this.route = { driver, model, effort, workspace }
    this.state.patch({ workspace })
    // The controls keep a choice that is still on its way.
    if (!this.changes) this.showRoute()
    if (moved || other) this.inventory(null)
    if (other) this.state.patch({ tools: "" })
    if (!moved) return
    this.history.reset()
    this.recall.reset()
  }

  private showRoute() {
    const { driver, model = "", effort = "" } = this.route
    if (driver) this.state.patch({ driver })
    this.choose(model, effort)
  }

  // Selects a model of the catalog, or none.
  private choose(id: string, effort?: string) {
    const model = this.catalog.find((model) => model.id === id)
    this.state.patch({
      models: this.catalog, model: model?.id ?? "", driver: model?.harness ?? this.state.get().driver,
      effort: model ? (effort && model.efforts.includes(effort) ? effort : model.defaultEffort) : "",
    })
  }

  // The first message decides which model starts. After that, the model before hands the chat over.
  setModel(id: string) {
    const { empty, driver: before } = this.state.get()
    if (!empty) return this.switchTo(id)
    this.choose(id)
    const { model, effort, driver } = this.state.get()
    if (driver !== before) this.state.patch({ tools: "" })
    this.recall.clear()
    return this.changeRoute({ model, effort })
  }

  private async switchTo(id: string) {
    const { state } = this, switching: Switching = { state: "asks", from: state.get().model, to: id }
    state.patch({ switching, error: "" })
    this.render()
    try {
      await this.request({ op: "switch", model: id })
    } catch (reason) {
      this.error(reason)
    }
    // Otherwise the daemon has said how it goes on.
    if (state.get().switching === switching) state.patch({ switching: null })
    this.render()
  }

  // Ends the turn, or goes on without the briefing.
  readonly hurrySwitch = () => this.changeSwitch({ op: "switch", now: true })
  // The model before goes on.
  readonly cancelSwitch = () => this.changeSwitch({ op: "switch", cancel: true })

  private async changeSwitch(body: SessionBody) {
    try {
      await this.request(body)
    } catch (reason) {
      if (codeOf(reason) !== "gone") this.error(reason)
    }
  }

  // Asks why models cannot start, for the menu that opens.
  async checkModels() {
    try {
      const { closed = {} } = (await this.request({ op: "models" })) ?? {}
      this.state.patch({ closed })
    } catch { /* The daemon still refuses such a model, with the reason. */ }
  }

  setEffort(effort: string) {
    this.state.patch({ effort })
    return this.changeRoute({ model: this.state.get().model, effort })
  }

  // One change at a time, because two requests can overtake each other. Only the last choice counts, and the
  // "route" event says what the daemon made of it.
  private changeRoute(body: NonNullable<Session["choice"]>) {
    this.choice = { ...this.choice, ...body }
    return (this.changes ??= (async () => {
      let known = false
      while (this.choice) {
        const { choice, route: before } = this
        this.choice = null
        try {
          await this.request({ op: "route", ...choice })
          known = this.route !== before
          this.error(null)
        } catch (reason) {
          known = true
          this.error(reason)
        }
      }
      this.changes = null
      if (known) this.showRoute()
      this.render()
    })())
  }

  readonly setWorkspace = (workspace: string) => this.changeRoute({ workspace })

  readonly chooseWorkspace = async () => {
    const { run, empty } = this.state.get()
    if (run && !empty) return
    try {
      const folder = await this.options.bridge.invoke("choose_workspace")
      if (folder) await this.changeRoute({ workspace: folder })
      else if (!this.state.get().workspace && !this.state.get().error)
        this.error("Choose a folder to start. You can also run heldout desktop from your project.")
      this.composer.field?.focus()
    } catch (reason) {
      this.error(reason)
    }
  }

  // ---- the draft

  private typed() {
    this.update()
    if (this.refused) this.refuse(null)
    this.stopSaving ??= this.timers.later(300, () => void this.saveDraft())
    if (this.state.get().workspace) this.recallDraft()
  }

  // Looks for notes that fit the draft. Settings can have changed them.
  recallDraft() {
    if (this.state.get().workspace) this.recall.draft(this.state.get().mode === "command" ? "" : this.composer.text.get())
  }

  // An input method commits a word with Enter too, and nothing goes out before that.
  setComposing(composing: boolean) {
    this.composer.composing = composing
    this.update()
  }

  private write(text: string) {
    this.composer.write(text)
    this.update()
  }

  // Brings back what the user sent, to try it again.
  restore(text: string) {
    if (!this.sending && !this.composer.composing) this.composer.insert(text)
  }

  // The daemon keeps the text in the field, so a closed window loses nothing. Two writes can arrive in either
  // order, so each has a number and only the last answer counts.
  async saveDraft() {
    this.stopSaving?.()
    this.stopSaving = undefined
    const text = [this.aside, this.composer.text.get()].filter(Boolean).join("\n\n")
    if (text === this.saved || !this.state.get().online) return
    const number = ++this.drafts
    this.saved = null
    try {
      await this.request({ op: "draft", text, number })
      if (number === this.drafts) this.saved = text
    } catch { /* The next change or connection saves it. */ }
  }

  // ---- messages and commands

  // `now` ends the running turn first.
  async submit(now = false) {
    if (this.composer.text.get().startsWith("!") && !this.answering) return this.runCommand()
    const { composer, images, recall, inquiry } = this
    if (!this.canSend() || composer.select()) return
    const corrects = this.correcting.get()?.id
    if (inquiry && !corrects && !now && !images.urls.length) {
      inquiry.answer(composer.text.get())
      this.write("")
      void this.saveDraft()
      return
    }
    if (images.urls.length && this.reader === "agy") return this.error("Image input is unavailable for this Antigravity client.")
    if (now && this.handoffs.size) return this.error("Finish the handoff before sending.")
    if (!(await this.reach())) return
    const draft = composer.text.get(), pictures = images.urls, { run } = this.state.get()
    this.preparing = true
    this.update()
    let picked: Picked | null
    try {
      picked = await recall.prepare(draft)
      if (run !== this.state.get().run || !this.state.get().online || composer.composing || draft !== composer.text.get() || images.loading ||
        pictures.join() !== images.urls.join()) return
    } catch (reason) {
      return this.error(reason)
    } finally {
      this.preparing = false
      this.update()
    }
    const answer = corrects ? null : this.options.questions.quote(draft), text = answer?.text ?? draft
    const body: Outgoing = { op: "send", id: crypto.randomUUID(), text }
    if (pictures.length) body.images = pictures
    if (picked?.selected.length) body.wire = text + picked.wire.slice(draft.length)
    // The user has seen the notes that fit, so the daemon adds none.
    if (picked) body.offered = true
    if (corrects) body.corrects = corrects
    // Sent again as it was, a message without an answer keeps its id.
    const same = ({ op, text, wire, images, corrects }: Partial<Extract<Outgoing, { op: "send" }>>) => JSON.stringify([op, text, wire, images, corrects])
    if (this.doubt?.body.op === "send" && same(this.doubt.body) === same(body)) body.id = this.doubt.body.id
    if (now) body.now = true
    this.outgoing.set(body.id, { picked, settle: answer?.settle, images: body.images })
    await this.send({ body, draft, answer })
  }

  // Images and saved notes are for messages, so they stay.
  private async runCommand() {
    if (!this.canSend() || !this.composer.text.get().slice(1).trim() || !(await this.reach())) return
    const draft = this.composer.text.get(), { doubt } = this
    const id = doubt?.body.op === "command" && doubt.body.text === draft ? doubt.body.id : crypto.randomUUID()
    await this.send({ body: { op: "command", id, text: draft }, draft, answer: null })
  }

  // The client that gets the next message.
  private get reader() {
    const { models, driver, switching } = this.state.get()
    return models.find(({ id }) => id === switching?.to)?.harness ?? driver
  }

  // Whether something can go out: the daemon is there and the session has a folder.
  private async reach() {
    if (!this.state.get().online) {
      this.resubmit = true
      await this.connect()
      return false
    }
    if (!this.state.get().workspace) await this.chooseWorkspace()
    return !!this.state.get().workspace && this.canSend()
  }

  // Whoever sends a message wants to see the newest text again. The window follows it until the returned function is called.
  readonly onSent = (act: () => void) => {
    this.sent = act
    return () => {
      this.sent = () => {}
    }
  }

  private sent: () => void = () => {}

  private send(delivery: Delivery) {
    this.sending = delivery
    this.error(null)
    this.composer.hide()
    this.images.clearNote()
    this.sent()
    return this.deliver(delivery)
  }

  // The same id twice is one message, so a send without an answer is repeated after the next frame.
  private async deliver(current: Delivery) {
    const { body } = current, { frame } = this
    this.render()
    // It runs on the model that was chosen before it.
    await this.changes
    try {
      await this.request(body)
    } catch (reason) {
      const lost = codeOf(reason) === "offline"
      if (lost) {
        // The stream ends as well if the daemon is gone. If it holds, no frame comes that could help.
        await wait(this.timers, 1000)
        if (!this.state.get().online || frame !== this.frame) return
      }
      if (current !== this.sending) return
      this.sending = null
      if (lost) this.doubt = current
      else this.outgoing.delete(body.id)
      this.error(reason)
      this.render()
      return
    }
    if (current === this.sending) this.accepted(current)
  }

  private accepted(current: Delivery) {
    const { body, draft, answer } = current
    if (current === this.doubt) this.error(null)
    this.sending = this.doubt = null
    answer?.accept()
    if (body.op === "send") this.recall.clear()
    if (this.composer.text.get() === draft) {
      this.write(body.op === "send" && body.corrects ? this.uncorrect() : "")
      if (body.op === "send" && body.images) this.images.clear()
    }
    void this.saveDraft()
    this.render()
  }

  // A message left for good, as its own turn or inside the running one.
  private delivered(left: string) {
    for (const id of this.queue.joined(left)) {
      const sent = this.outgoing.get(id)
      if (!sent) continue
      this.recall.delivered(sent.picked)
      sent.picked = null
      sent.settle?.("sent")
    }
  }

  // The client has this message, so the next one corrects it. What was in the field comes back afterwards.
  correct(id: string, earlier: string, text = earlier, late = false) {
    const field = this.composer.text.get()
    // The field is still in use.
    if (this.sending || this.composer.composing) return void this.timers.later(200, () => this.correct(id, earlier, text, late))
    if (field !== this.correcting.get()?.earlier) this.aside = [this.aside, field].filter(Boolean).join("\n\n")
    this.correcting.set({ id, earlier, late })
    this.write(text)
    void this.saveDraft()
    this.composer.field?.focus()
  }

  // Ends the correction and returns what it took the place of.
  private uncorrect() {
    const { aside } = this
    this.correcting.set(null)
    this.aside = ""
    return aside
  }

  // A text that came too late for its message stays, so nothing that was typed gets lost.
  readonly leaveCorrection = () => {
    const kept = this.correcting.get()?.late ? this.composer.text.get() : ""
    this.write([this.uncorrect(), kept].filter(Boolean).join("\n\n"))
    void this.saveDraft()
  }

  readonly stop = async () => {
    const { state } = this
    if (state.get().phase !== "turn" && !this.stopLater) return
    state.patch({ phase: "stop" })
    this.stopLater = false
    this.render()
    this.composer.field?.focus()
    try {
      await this.request({ op: "stop" })
    } catch (reason) {
      if (state.get().phase === "stop") state.patch({ phase: this.conversation.running ? "turn" : "" })
      // The turn ended first, which is what Stop wanted.
      if (codeOf(reason) !== "gone") this.error(reason)
      this.render()
    }
  }

  // Without an id, all of them.
  readonly stopCommand = async (id?: string) => {
    try {
      await this.request({ op: "stop_command", id })
    } catch (reason) {
      if (codeOf(reason) !== "gone") this.error(reason)
    }
  }

  // Escape stops commands first, also while a decision is open, and then the turn. Says whether there was
  // anything to stop. A held key must not stop the turn that follows.
  escape(repeat = false) {
    const { commands, phase } = this.state.get()
    const act = commands ? () => this.stopCommand() : !this.approvals.size && (phase === "turn" || this.stopLater) ? this.stop : null
    if (act && !repeat) void act()
    return !!act
  }

  // `stop` ends all that still runs or waits first, also the agents.
  readonly restart = async (stop = false) => {
    this.refuse(null)
    if (stop) await this.end()
    // The new session takes the draft over.
    await this.saveDraft()
    try {
      await this.request({ op: "restart", cancel: stop })
    } catch (reason) {
      this.refuse({ message: messageOf(reason), agents: (reason as { agents?: Blocked["agents"] }).agents })
    }
  }

  // Takes back what waits, so that nothing follows, and stops the turn, the commands and a handoff. The daemon says in the
  // events when they have ended. If one does not, it refuses the new chat and names it.
  private async end() {
    const { handoffs, queue, state, timers } = this
    for (const { id } of queue.state.get().rows) await queue.remove(id)
    const card = handoffs.card.get()
    if (card) await (card.ask ? handoffs.decide(null) : handoffs.stop())
    if (state.get().commands) await this.stopCommand()
    if (state.get().switching) await this.cancelSwitch()
    await this.stop()
    for (let waited = 0; waited < patience && (state.get().phase || state.get().commands || handoffs.size); waited += 100) {
      // The first Stop lets a compaction finish.
      if (this.stopLater) await this.stop()
      await wait(timers, 100)
    }
  }

  // The same thread in a new process. The agents belong to the daemon and keep working.
  readonly replace = async () => {
    const { servers, state } = this
    state.patch({ phase: "replace", error: "" })
    this.inventory(null)
    this.render()
    let refused = false
    try {
      await this.request({ op: "replace" })
    } catch (reason) {
      refused = true
      this.error(reason)
      if (!this.servers) this.inventory(servers)
    }
    // A running turn still has to end. Without one, this was all.
    const { running } = this.conversation
    if (state.get().phase !== "replace" || (running && !refused)) return
    state.patch({ phase: running ? "turn" : "" })
    this.render()
  }

  // The daemon keeps the worktree of the agent on screen.
  setViewing(agent: string | null) {
    this.viewing = agent
    if (this.state.get().online) this.request({ op: "viewing", agent }).catch(() => {})
  }

  // ---- results of handoffs

  // The result stays here until the user shares it. The daemon keeps it until then as well, and takes the
  // message with its id as the answer. A no that seemed lost can still get its answer.
  private deliverHandoff(result: HandoffResult) {
    const { conversation, results } = this, key = conversation.nextKey("handoff"), old = results.get(result.request)
    if (old) conversation.remove(old)
    results.set(result.request, key)
    conversation.add({ type: "handoff", key, result })
  }

  async shareHandoff({ id, text, state }: HandoffResult) {
    if (state.get() !== "open") return
    state.set("sending")
    try {
      await this.request({ op: "send", id, text })
      state.set("shared")
    } catch (reason) {
      state.set("open")
      this.error(reason)
    }
  }

  async dismissHandoff({ request }: HandoffResult) {
    try {
      await this.request({ op: "handoff", request, action: "dismiss" })
      this.conversation.remove(this.results.get(request) ?? "")
      this.composer.field?.focus()
    } catch (reason) {
      this.error(reason)
    }
  }
}
