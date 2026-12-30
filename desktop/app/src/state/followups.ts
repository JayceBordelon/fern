// The messages that wait in the daemon. It owns the list and decides when one leaves.
import type { FollowUp, Join, SessionBody } from "../bridge/data"
import { imageCount, preview as shorten } from "../lib/activity"
import { modelName } from "../lib/models"
import { Store } from "./store"

const pauses: Record<string, string> = {
  stopped: "Paused after you stopped the response",
  failed: "Paused after an error",
  ended: "Paused because the last turn did not finish",
  signed_out: "Paused because nobody is signed in",
}
// Claude takes a follow-up only between steps, which a long command can delay for minutes.
const moving: Record<string, string> = { sending: "Sending…", steering: "Goes in after the current step" }
const holds: Record<string, string> = {
  ...pauses, ...moving,
  unconfirmed: "Check the first follow-up to continue",
  approval: "Waiting for your answer above",
  busy: "Queued for the next reply",
  editing: "Waiting for your edit",
  switching: "Goes to the next model",
}
const notes: Record<string, string> = {
  ...moving, unconfirmed: "Delivery not confirmed. Check the session before sending it again.",
}

function preview(text: string) {
  const line = text.trim().slice(0, 600).replace(/\s+/g, " ")
  return line.length <= 240 ? line : line.slice(0, 240).replace(/[\ud800-\udbff]$/, "") + "…"
}

export interface FollowUpRow {
  id: string
  text: string
  note: string
  // The text in its editor, if one is open.
  draft: string | null
  // Whether it is chosen for the join, while the user chooses.
  picked: boolean | null
  can: { again: boolean; edit: boolean; remove: boolean; split: boolean }
}

// Several follow-ups on their way to one message.
export type JoinView =
  | { stage: "picking" | "writing"; count: number }
  // `text` is what the user makes of the result.
  | { stage: "ready"; count: number; model: string; text: string }
  | { stage: "failed"; reason: string }

export interface FollowUps {
  rows: readonly FollowUpRow[]
  title: string
  status: string
  canResume: boolean
  // What the button to join them says, if there is something to join.
  joins: string
  join: JoinView | null
}

const none: FollowUps = { rows: [], title: "", status: "", canResume: false, joins: "", join: null }
const command = "A follow-up is a message. Type a command in the message field below."

export class Queue {
  readonly state = new Store<FollowUps>(none)
  private items: FollowUp[] = []
  private hold: string | null = null
  private drafts = new Map<string, { text: string; from: string }>()
  private shown = new Set<string>()
  private busy = new Set<string>()
  private join: Join | null = null
  // The follow-ups chosen for a join. The first that could be chosen is held back until the user has decided.
  private picking: { ids: Set<string>; held: string } | null = null
  // The joined text with what the user changed, and the message that it becomes.
  private result: { id: string; text: string; from: string } | null = null
  // The follow-ups that a message was joined from.
  private parts = new Map<string, string[]>()

  constructor(
    private readonly request: (body: SessionBody) => Promise<unknown>,
    private readonly error: (reason: unknown) => void,
    private readonly removed: (id: string) => void,
    // Corrects a message that the client was already given. `late` says that it left while the user edited it.
    private readonly correct: (id: string, earlier: string, text: string, late: boolean) => void,
    // Gets a joined text whose join ended without it.
    private readonly unsaved: (text: string) => void,
  ) {}

  get size() {
    return this.items.length
  }

  // The messages that left with this one, itself included.
  joined(id: string): string[] {
    return [id, ...(this.parts.get(id) ?? []).flatMap((part) => this.joined(part))]
  }

  show({ items, hold, join = null }: { items: FollowUp[]; hold: string | null; join?: Join | null }) {
    this.items = items
    this.hold = hold
    this.join = join
    const { shown } = this
    const text = join?.state === "ready" ? join.text ?? "" : null, before = this.result
    if (text === null || text !== before?.from) this.result = text === null ? null : { id: crypto.randomUUID(), text, from: text }
    if (before && !this.result && !items.some(({ id }) => id === before.id) && before.text !== before.from) this.unsaved(before.text)
    this.paint()
    // A new connection does not know what is being edited.
    for (const { id } of items) if ((this.drafts.has(id) || this.picking?.held === id) && !shown.has(id)) void this.ask({ op: "edit", id })
  }

  // The next list can bring the same messages back, with what was being edited.
  clear(keep = false) {
    const drafts = keep ? this.drafts : new Map()
    this.drafts = new Map()
    this.items = []
    this.hold = null
    if (!keep) {
      this.join = this.picking = this.result = null
      this.parts.clear()
    }
    const { picking } = this
    this.picking = null
    this.paint()
    this.drafts = drafts
    this.picking = picking
  }

  // `gone` gets what the daemon refuses because the message has left.
  private async ask(body: SessionBody, gone?: () => void) {
    try {
      await this.request(body)
      return true
    } catch (reason) {
      if (gone && (reason as { code?: string }).code === "gone") gone()
      else this.error(reason)
      return false
    }
  }

  // One action at a time for each message. A click can land after the message has left.
  private async act(id: string, run: (item: FollowUp) => Promise<boolean>) {
    const item = this.items.find((item) => item.id === id)
    if (!item || this.busy.has(id)) return false
    this.busy.add(id)
    const done = await run(item)
    this.busy.delete(id)
    this.paint()
    return done
  }

  readonly resume = () => this.ask({ op: "resume" })
  readonly again = (id: string) => this.act(id, () => this.ask({ op: "again", id }))

  // The daemon holds the message back while it is edited. One that is on its way can only be corrected.
  readonly edit = (id: string) =>
    this.act(id, async ({ text, status = "" }) => {
      const correct = (late: boolean) => this.correct(id, text, text, late)
      if (Object.hasOwn(moving, status)) {
        correct(false)
        return false
      }
      if (!(await this.ask({ op: "edit", id }, () => correct(true)))) return false
      this.drafts.set(id, { text, from: text })
      return true
    })

  write(id: string, text: string) {
    const draft = this.drafts.get(id)
    if (!draft || this.busy.has(id)) return
    draft.text = text
    this.paint()
  }

  readonly save = (id: string) =>
    this.act(id, async () => {
      const { text = "", from = "" } = this.drafts.get(id) ?? {}
      if (!text.trim()) return false
      if (text.startsWith("!")) {
        this.error(command)
        return false
      }
      return (await this.ask({ op: "edit", id, text }, () => {
        if (this.drafts.delete(id)) this.correct(id, from, text, true)
      })) && this.drafts.delete(id)
    })

  readonly cancel = (id: string) =>
    this.act(id, () => {
      this.drafts.delete(id)
      return this.ask({ op: "edit", id, cancel: true })
    })

  readonly remove = (id: string) =>
    this.act(id, async () => {
      if (!(await this.ask({ op: "remove", id }))) return false
      this.items = this.items.filter((item) => item.id !== id)
      this.removed(id)
      return true
    })

  // ---- joining

  private get joinable() {
    return this.items.filter(({ id, status = "queued", command }) => status === "queued" && !command && !this.drafts.has(id))
  }

  // Two are joined at once. Among more, the user chooses.
  readonly startJoin = async () => {
    const ids = this.joinable.map(({ id }) => id), [held] = ids
    if (!held || ids.length < 2) return
    if (ids.length === this.items.length && ids.length === 2) return void this.ask({ op: "join", ids })
    if (!(await this.ask({ op: "edit", id: held }))) return
    this.picking = { ids: new Set(ids), held }
    this.paint()
  }

  pick(id: string, on: boolean) {
    this.picking?.ids[on ? "add" : "delete"](id)
    this.paint()
  }

  readonly joinPicked = async () => {
    const { picking } = this
    if (!picking || picking.ids.size < 2 || !(await this.ask({ op: "join", ids: [...picking.ids] }))) return
    this.picking = null
    // The join holds back its own messages.
    if (!picking.ids.has(picking.held)) await this.ask({ op: "edit", id: picking.held, cancel: true })
    this.paint()
  }

  // Ends the choice or the join, or puts the reason of a failed one away. The messages stay as they are.
  readonly leaveJoin = async () => {
    const { picking } = this
    this.picking = null
    // The user has decided against this text.
    if (this.result) this.result.text = this.result.from
    await this.ask(picking ? { op: "edit", id: picking.held, cancel: true } : { op: "join", cancel: true })
    this.paint()
  }

  writeJoin(text: string) {
    if (this.result) this.result.text = text
    this.paint()
  }

  readonly takeJoin = async () => {
    const { result, join } = this
    if (!result?.text.trim() || !join) return false
    if (result.text.startsWith("!")) {
      this.error(command)
      return false
    }
    this.parts.set(result.id, join.ids)
    return this.ask({ op: "join", id: result.id, text: result.text })
  }

  readonly split = (id: string) => this.act(id, () => this.ask({ op: "split", id }))

  private paint() {
    const { items, hold, join, result } = this, ids = new Set(items.map(({ id }) => id))
    for (const [id, { text, from }] of this.drafts) {
      if (ids.has(id)) continue
      this.drafts.delete(id)
      if (text.trim() && text !== from) this.correct(id, from, text, true)
    }
    this.shown = ids
    // What was to be joined can leave while nothing holds it back, for example without a connection.
    if (this.picking) {
      for (const id of this.picking.ids) if (!ids.has(id)) this.picking.ids.delete(id)
      if (!ids.has(this.picking.held)) this.picking = null
    }
    const { picking, joinable } = this, count = items.length, parts = join && join.state !== "failed" ? join.ids.length : 0
    const view: JoinView | null = picking ? { stage: "picking", count: picking.ids.size } : !join ? null :
      join.state === "failed" ? { stage: "failed", reason: join.reason ?? "" } :
      result ? { stage: "ready", count: parts, model: modelName(join.model ?? ""), text: result.text } : { stage: "writing", count: parts }
    this.state.set(!count ? none : {
      title: count + (count === 1 ? " follow-up" : " follow-ups"),
      status: picking ? "Choose the follow-ups to join" : view?.stage === "writing" ? "Joining " + parts + " follow-ups…" :
        view?.stage === "ready" ? "Check the joined text" : holds[hold!] ?? "",
      canResume: !picking && !parts && Object.hasOwn(pauses, hold!),
      joins: picking || parts || joinable.length < 2 ? "" : count === 2 ? "Join both" : "Join…",
      join: view,
      rows: items.map(({ id, text, images, status = "", command, corrects, joined }) => {
        const draft = this.drafts.get(id)?.text ?? null, still = draft === null && !picking && !(parts && join?.ids.includes(id))
        const resting = still && !Object.hasOwn(moving, status)
        return {
          id, draft, note: [notes[status], corrects && "Corrects “" + shorten(corrects) + "”", joined && "Joined from " + joined + " follow-ups"].filter(Boolean).join(" · "),
          text: [command ? "Result of " + preview(text.slice(1)) : preview(text), images && imageCount(images)].filter(Boolean).join(" · "),
          picked: picking && joinable.some((item) => item.id === id) ? picking.ids.has(id) : null,
          can: { again: resting && status === "unconfirmed", edit: still && !command, remove: resting, split: resting && !!joined },
        }
      }),
    })
  }
}
