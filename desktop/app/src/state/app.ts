// Puts the stores together. The screens get one `App` and read everything from it.
import type { Bridge } from "../bridge/bridge"
import type { StoredChat } from "../bridge/data"
import type { openImage } from "../lib/images"
import { parseLink, viewerLink } from "../lib/links"
import { pageTimers, type Timers } from "../lib/clock"
import { pageClock, type Clock } from "../lib/stream"
import { count } from "../lib/words"
import { Account } from "./account"
import { Agents } from "./agents"
import { Chats } from "./chats"
import { Clients } from "./clients"
import { Edits } from "./edits"
import { Questions } from "./questions"
import { Screens } from "./screens"
import { Session } from "./session"
import { Settings, type Appearance } from "./settings"
import { Store } from "./store"
import { Viewer } from "./viewer"

// What the user has to confirm, because it stops work, deletes something or leads out of the app.
export interface Confirmation {
  title: string
  text: string
  // The words on the button that does it.
  act: string
  run: () => void
}

export interface AppOptions {
  bridge: Bridge
  appearance?: Store<Appearance>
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
  readonly account: Account
  readonly clients: Clients
  readonly chats: Chats
  readonly screens: Screens
  readonly appearance: Store<Appearance>
  readonly confirmation = new Store<Confirmation | null>(null)
  private readonly bridge: Bridge
  private readonly narrow: () => boolean
  private run = ""

  constructor({ bridge, hidden = () => document.hidden, narrow = () => innerWidth < 960, openImage, clock = pageClock, timers = pageTimers, appearance = new Store("dark") }: AppOptions) {
    this.bridge = bridge
    this.narrow = narrow
    this.appearance = appearance
    this.account = new Account(bridge)
    this.clients = new Clients(bridge)
    const text = () => this.session.composer.text.get()
    this.questions = new Questions((text) => {
      const { conversation } = this.session
      conversation.add({ type: "note", key: conversation.nextKey("note"), text })
    }, () => !!text().trim())
    this.edits = new Edits(bridge, timers)
    this.viewer = new Viewer({ bridge, timers, viewing: (agent) => this.session.setViewing(agent), covered: () => narrow() && !!text() })
    this.screens = new Screens(this.viewer, this.account)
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
      bridge, clock, timers, openImage, questions: this.questions, view: this.viewer.suggest, signedOut: this.account.ended,
      follow: (run) => {
        if (run === this.run) return
        this.run = run
        this.viewer.reset(run)
        this.edits.reset(run)
        void this.agents.follow(run)
      },
    })
    const { state, conversation } = this.session
    this.chats = new Chats((body) => bridge.invoke("session", { body }))
    let known = ""
    state.subscribe(() => {
      const { phase, model, driver, effort, run, online, empty } = state.get(), now = [run, online, empty].join()
      this.agents.setLead({ state: phase ? "working" : "idle", model, harness: driver, effort })
      // The first message names the chat, and starting over puts it among the earlier ones.
      if (now === known || !online) return
      known = now
      void this.chats.refresh()
    })
    const turns = () => {
      const { waiting, more } = conversation.older.get()
      this.agents.setTurns(conversation.turns, !waiting && !more)
    }
    for (const store of [conversation.past, conversation.live, conversation.older]) store.subscribe(turns)
    this.session.open = (place) => {
      if (place === "restart") this.startOver()
      else if (place === "attach" || place === "model") this.session.composer.field?.[place]()
      else this.screens.open(place === "tools" ? "connections" : place)
    }
    this.settings = new Settings(bridge, timers)
    this.account.state.subscribe(this.greet)
    this.chats.list.subscribe(this.greet)
  }

  // Without a chat there is nothing to read yet, so the first start gets the whole window, and nothing leads around it. With one,
  // the sign-in only takes the place of the message box. Whoever is signed in goes straight to the chat.
  private readonly greet = () => {
    const chats = this.chats.list.get(), { welcome } = this.screens
    if (this.account.state.get().email !== null || !chats) return
    const first = !chats.length
    if (first && !welcome.get()) {
      this.screens.leave()
      this.confirmation.set(null)
    }
    welcome.set(first)
  }

  async start() {
    await this.account.check()
    await this.agents.start()
    void this.settings.checkTranslated()
    void this.settings.setDockIcon()
    try {
      await this.session.start(await this.bridge.invoke("chat_info"))
    } catch (reason) {
      this.session.state.patch({ error: String(reason) })
    }
  }

  // The three of them reject with a reason to show. This one ends the daemon and every agent, in all projects.
  readonly stopAll = () => this.bridge.invoke("stop_all")

  // A page of the website, in the browser.
  readonly openPage = (page: "privacy" | "terms") => this.bridge.invoke("open_page", { page })

  // The folder with the notes, in the file manager.
  readonly openNotes = () => this.bridge.invoke("open_notes")

  // Asks before something that cannot be undone.
  readonly ask = (title: string, text: string, act: string, run: () => unknown) => this.confirmation.set({ title, text, act, run: () => void run() })

  // A control that goes away with its click leaves the focus to the message field.
  readonly focusField = () => this.session.composer.field?.focus()

  // The open chat, without anything over it.
  readonly showChat = () => {
    this.screens.leave()
    this.chats.close()
    this.focusField()
  }

  // An earlier chat, to be read. A file that has the place of the chat would cover it.
  readonly read = (chat: StoredChat) => {
    this.screens.leave()
    if (this.narrow() || this.viewer.state.get().wide) this.viewer.close()
    void this.chats.open(chat)
  }

  // The daemon holds one open chat, so starting over closes it. What still runs ends with it, and the user has to say so.
  readonly startOver = () => {
    const { session, agents } = this, { run, empty, phase, commands } = session.state.get()
    this.showChat()
    if (!run || empty) return
    const waiting = session.queue.size, working = agents.running.get().filter(({ state }) => !["failed", "stopped", "finished"].includes(state)).length
    const work = [
      phase && "the reply of the Orchestrator", working && count(working, "unfinished agent"), commands && count(commands, "command"),
      session.handoffs.size && "a handoff", waiting && count(waiting, "waiting message"),
    ].filter(Boolean)
    if (!work.length) return void session.restart()
    const what = new Intl.ListFormat("en").format(work as string[])
    this.ask("Stop the work and start over?", "This ends " + what + ". What agents have changed on disk is kept.", "Stop and start over", () => session.restart(true))
  }

  // The window goes to the background or closes, so what only it knows must not get lost.
  leave() {
    void this.session.saveDraft()
    this.viewer.settle()
  }

  // A link in a reply, or in the file at `from`. Text of a model decides where it leads, so only a file opens at
  // once.
  readonly follow = (href: string, from?: { path: string; rooted?: boolean; agent?: string }) => {
    const link = parseLink(href)
    if (link?.external) return this.browse(new URL(href).href)
    const file = viewerLink(href, from?.path)
    if (file) void this.viewer.open({ ...file, agent: from?.agent, rooted: from?.rooted && !file.path.startsWith("/") })
  }

  // A page in the browser, which the reader has to allow first.
  private browse(href: string) {
    const { run } = this
    this.ask("Open this page in your browser?", href, "Open", () => this.bridge.invoke("open_reference", { href }).catch((reason) => {
      if (run === this.run) this.session.state.patch({ error: String(reason) })
    }))
  }
}
