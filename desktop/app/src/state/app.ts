// Puts the stores together. The screens get one `App` and read everything from it.
import type { Bridge } from "../bridge/bridge"
import type { openImage } from "../lib/images"
import { parseLink, viewerLink } from "../lib/links"
import { pageTimers, type Timers } from "../lib/clock"
import { pageClock, type Clock } from "../lib/stream"
import { Agents } from "./agents"
import { Edits } from "./edits"
import { Questions } from "./questions"
import { Session } from "./session"
import { Settings } from "./settings"
import { Store } from "./store"
import { Terminal } from "./terminal"
import { Viewer } from "./viewer"

export interface AppOptions {
  bridge: Bridge
  // Whether the window is in the background, and whether the viewer would cover the message field.
  hidden?: () => boolean
  narrow?: () => boolean
  openImage?: typeof openImage
  clock?: Clock
  timers?: Timers
}

export class App {
  readonly session: Session
  readonly agents: Agents
  readonly viewer: Viewer
  readonly edits: Edits
  readonly questions: Questions
  readonly settings: Settings
  readonly terminal: Terminal
  // A page in the browser that the reader has to allow first.
  readonly reference = new Store<string | null>(null)
  private readonly bridge: Bridge
  private run = ""

  constructor({ bridge, hidden = () => document.hidden, narrow = () => innerWidth < 960, openImage, clock = pageClock, timers = pageTimers }: AppOptions) {
    this.bridge = bridge
    const text = () => this.session.composer.text.get()
    this.questions = new Questions((text) => {
      const { conversation } = this.session
      conversation.add({ type: "note", key: conversation.nextKey("note"), text })
    }, () => !!text().trim())
    this.edits = new Edits(bridge, timers)
    this.viewer = new Viewer({ bridge, timers, viewing: (agent) => this.session.setViewing(agent), covered: () => narrow() && !!text() })
    this.agents = new Agents({
      bridge, clock, timers, hidden, questions: this.questions,
      file: (row, live) => {
        if (this.viewer.file(row, live)) this.edits.change(row)
      },
      reconnected: () => {
        this.edits.change()
        this.viewer.refresh()
      },
    })
    this.session = new Session({
      bridge, clock, timers, openImage, questions: this.questions, view: this.viewer.suggest,
      follow: (run) => {
        if (run === this.run) return
        this.run = run
        this.reference.set(null)
        this.viewer.reset(run)
        this.edits.reset(run)
        void this.agents.follow(run)
      },
    })
    this.session.state.subscribe(() => {
      const { phase, model, driver, effort } = this.session.state.get()
      this.agents.setLead({ state: phase ? "working" : "idle", model, harness: driver, effort })
    })
    this.settings = new Settings(bridge, timers)
    this.terminal = new Terminal(bridge, (reason) => this.session.state.patch({ error: String(reason) }))
  }

  async start() {
    await this.agents.start()
    await this.terminal.start()
    void this.settings.checkTranslated()
    void this.settings.setDockIcon()
    try {
      await this.session.start(await this.bridge.invoke("chat_info"))
    } catch (reason) {
      this.session.state.patch({ error: String(reason) })
    }
  }

  // The window goes to the background or closes, so what only it knows must not get lost.
  leave() {
    void this.session.saveDraft()
    this.viewer.settle()
  }

  // A link in a reply, or in the file at `from`. Text of a model decides where it leads, so only a file opens at
  // once.
  readonly follow = (href: string, from?: { path: string; agent?: string }) => {
    const link = parseLink(href)
    if (link?.external) return this.reference.set(new URL(href).href)
    const file = viewerLink(href, from?.path)
    if (file) void this.viewer.open({ ...file, agent: from?.agent })
  }

  readonly openReference = async (allowed: boolean) => {
    const href = this.reference.get(), { run } = this
    this.reference.set(null)
    if (!allowed || !href) return
    await this.bridge.invoke("open_reference", { href }).catch((reason) => {
      if (run === this.run) this.session.state.patch({ error: String(reason) })
    })
  }
}
