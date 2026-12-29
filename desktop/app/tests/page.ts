// The app without a screen, connected to the scripted daemon of the old page.
import { vi } from "vitest"
import { Daemon, fault } from "../../tests/session-daemon.js"
import type { Bridge, Commands, Events } from "../src/bridge/bridge"
import { failure } from "../src/bridge/bridge"
import type { Harness, Model } from "../src/bridge/data"
import { App } from "../src/state/app"
import { Message, type Entry } from "../src/state/conversation"
import type { Item as ViewerItem } from "../src/state/viewer"

const model = (id: string, name: string, harness: Harness): Model => ({ id, name, harness, efforts: ["low", "medium", "high"], defaultEffort: "high" })
export const models = [
  model("gpt-6.3-astra", "Astra 6.3", "codex"), model("gpt-6-luna", "Luna 6", "codex"), model("claude-sonnet-5-6", "Sonnet 5.6", "claude"),
  model("claude-opus-5-6", "Opus 5.6", "claude"), model("gemini-4-neon", "Neon 4", "agy"),
]

type Handler = (args: any) => unknown
export class FakeBridge implements Bridge {
  readonly calls: { name: string; args: any }[] = []
  readonly handlers = new Map<string, (payload: any) => void>()
  // What a test answers instead of the daemon.
  readonly answers: Partial<Record<keyof Commands, Handler>> = {
    chat_info: () => ({ models, workspace: null, problem: null, handoff: { declined: "FERN_CALL was declined.", reply: "FERN_CLIENT replied:" } }),
  }

  constructor(private readonly daemon?: Daemon) {}

  invoke = (async (name: keyof Commands, args?: any) => {
    this.calls.push({ name, args })
    const answer = this.answers[name]
    try {
      return answer ? await answer(args) : ((await this.daemon?.invoke(name, args)) ?? null)
    } catch (reason) {
      throw failure(reason)
    }
  }) as Bridge["invoke"]

  listen: Bridge["listen"] = async (name, handle) => {
    this.handlers.set(name, handle)
    return () => void this.handlers.delete(name)
  }

  emit<Name extends keyof Events>(name: Name, payload: Events[Name]) {
    this.handlers.get(name)?.(payload)
  }
}

export interface PageOptions {
  stored?: Record<string, unknown>
  before?: (daemon: Daemon, bridge: FakeBridge) => void
}

// Fake timers have to run, so that a second takes no time.
export async function openPage(scene: string, { stored = {}, before }: PageOptions = {}) {
  localStorage.clear()
  for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, JSON.stringify(value))
  const daemon = new Daemon(scene), bridge = new FakeBridge(daemon)
  daemon.connect((name: keyof Events, payload: never) => bridge.emit(name, payload))
  before?.(daemon, bridge)
  let narrow = false
  const app = new App({ bridge, narrow: () => narrow }), { session } = app
  const wait = async (ms = 20) => void (await vi.advanceTimersByTimeAsync(ms))
  const entries = (): readonly Entry[] => {
    session.conversation.reveal()
    return [...session.conversation.past.get(), ...session.conversation.live.get()]
  }
  void app.start()
  await wait()
  return {
    app, session, daemon, bridge, wait, entries, state: session.state.get,
    setNarrow: (on: boolean) => void (narrow = on),
    // An event of the daemon.
    chat(type: string, more = {}) {
      if (type === "done") daemon.live = null
      bridge.emit("session-event", { type, ...more } as never)
    },
    text: session.composer.text.get,
    type: session.composer.type,
    // Types a message and sends it.
    async send(text: string, now = false) {
      session.composer.type(text)
      void session.submit(now)
      await wait()
    },
    sent: (op: string) => daemon.calls.filter((call) => call.op === op),
    // The messages on the page, in order.
    said: () => entries().flatMap((entry) => (entry instanceof Message ? entry.state.get().text : [])),
    notes: () => entries().flatMap((entry) => (entry.type === "note" ? entry.text : [])),
    item: () => app.viewer.state.get().shown?.item as ViewerItem | undefined,
  }
}
export { fault }
export type Page = Awaited<ReturnType<typeof openPage>>
