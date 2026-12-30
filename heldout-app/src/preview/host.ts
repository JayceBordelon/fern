// The daemon behind the window of the preview. It is the scripted one of the app's tests, on the time of the playback. What the
// Orchestrator and the agents do comes from the scripts in `chats/`.
import { failure, type Bridge, type Command, type Commands, type Events } from "@app/bridge/bridge"
import type { Model, SessionBody } from "@app/bridge/data"
import { Daemon } from "../../../desktop/tests/session-daemon.js"
import { fresh } from "./chats/fresh"
import { Job } from "./job"
import { Playback } from "./playback"

// What the shell says instead of the scripted daemon.
export type Answers = { [Name in Command]?: (args: Commands[Name]["args"]) => Commands[Name]["result"] | Promise<Commands[Name]["result"]> }

// A chat with its script.
export interface Chat {
  id: string
  project: string
  // The first message of the user.
  request: string
  // Sets up the script. It returns how far the chat is when it opens.
  play: (job: Job) => { until?: () => boolean; more?: number }
}

const model = (id: string, name: string, harness: Model["harness"]): Model => ({ id, name, harness, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" })
const models = [model("claude-opus-5-6", "Opus 5.6", "claude"), model("claude-sonnet-5-6", "Sonnet 5.6", "claude"), model("gpt-6.3-astra", "Astra 6.3", "codex"), model("gpt-6-luna", "Luna 6", "codex"), model("gemini-4-neon", "Neon", "agy")]
const day = 86_400_000

// The earlier chats in History. Whoever opens one gets what its script said until then.
const stored = (chat: Chat, days: number) => {
  const at = Date.now() - days * day
  return { run: chat.id, title: chat.request, workspace: "/work/" + chat.project, at_ms: at, closed_ms: at, get rows() {
    return open(chat).rows
  } }
}

export class Host extends Daemon implements Bridge {
  readonly pace = 30
  job: Job
  answers: Answers = {}
  // When the preview began, seen from the daemon.
  private readonly began: number
  private readonly handlers = new Map<string, (payload: never) => void>()

  constructor(readonly playback: Playback, chat: Chat | null, earlier: readonly Chat[], at = 0) {
    super()
    this.began = Date.now() - at * 1000 * this.pace
    this.run = chat?.id ?? "new"
    this.workspace = "/work/" + (chat?.project ?? "payments-api")
    this.earlier = earlier.map((one, i) => stored(one, i + 1))
    this.connect((name, payload) => this.handlers.get(name)?.(payload))
    this.job = new Job(this)
    if (!chat) fresh(this.job)
  }

  // One second of the replay is half a minute of the job.
  override now() {
    return this.began + this.playback.now() * this.pace
  }

  override later(ms: number, act: () => void) {
    this.playback.later(ms, act)
  }

  override received({ id, text, ...about }: { id: string; text: string; images?: number; corrects?: string; joined?: number }) {
    this.job.hear(text, undefined, id, about)
  }

  // Whatever ends a turn, the script has to know.
  override finish(status = "completed", more?: object) {
    this.job.ended(status)
    super.finish(status, more)
    this.job.next()
  }

  override handle(body: SessionBody) {
    if (body.op === "answer") this.job.answered(body.request, body.answers ?? {})
    const reply = super.handle(body)
    if (body.op === "switch") this.job.next()
    return reply
  }

  override leads() {
    this.job.lead()
  }

  // An empty chat has no script.
  override restart(body: { cancel?: boolean }) {
    const reply = super.restart(body)
    this.job.end()
    this.job = new Job(this)
    fresh(this.job)
    return reply
  }

  override async invoke<Name extends Command>(name: Name, ...args: unknown[]): Promise<Commands[Name]["result"]> {
    if (name === "chat_info") return { models, workspace: null, problem: null, handoff: { declined: "", reply: "" } } as Commands[Name]["result"]
    const answer = this.answers[name]
    try {
      // oxlint-disable-next-line typescript/no-unsafe-return, typescript/no-unsafe-type-assertion -- The scripted daemon is plain JavaScript, and it answers like the real one.
      return await (answer ? answer(args[0] as Commands[Name]["args"]) : super.invoke(name, args[0]))
    } catch (reason) {
      throw failure(reason)
    }
  }

  async listen<Name extends keyof Events>(name: Name, handle: (payload: Events[Name]) => void) {
    this.handlers.set(name, handle)
    return () => void this.handlers.delete(name)
  }
}

// Plays a chat by itself up to the state in which it opens.
export function open(chat: Chat, playback = new Playback(), earlier: readonly Chat[] = [], at?: number) {
  const host = new Host(playback, chat, earlier, at), { until, more = 0 } = chat.play(host.job)
  if (at !== undefined) playback.jump(at * 1000)
  else {
    if (until) playback.seek(until)
    playback.jump(more)
  }
  return host
}
