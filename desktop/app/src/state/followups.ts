// The messages that wait in the daemon. It owns the list and decides when one leaves.
import type { FollowUp, SessionBody } from "../bridge/data"
import { imageCount } from "../lib/activity"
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
  can: { again: boolean; edit: boolean; remove: boolean }
}

export interface FollowUps {
  rows: readonly FollowUpRow[]
  title: string
  status: string
  canResume: boolean
}

const none: FollowUps = { rows: [], title: "", status: "", canResume: false }

export class Queue {
  readonly state = new Store<FollowUps>(none)
  private items: FollowUp[] = []
  private hold: string | null = null
  private drafts = new Map<string, { text: string; from: string }>()
  private shown = new Set<string>()
  private busy = new Set<string>()

  constructor(
    private readonly request: (body: SessionBody) => Promise<unknown>,
    private readonly error: (reason: unknown) => void,
    private readonly removed: (id: string) => void,
    // Gets the text of an editor whose message left without it.
    private readonly unsaved: (text: string) => void,
  ) {}

  get size() {
    return this.items.length
  }

  show({ items, hold }: { items: FollowUp[]; hold: string | null }) {
    this.items = items
    this.hold = hold
    // A new connection does not know what is being edited.
    for (const { id } of items) if (this.drafts.has(id) && !this.shown.has(id)) void this.ask({ op: "edit", id })
    this.paint()
  }

  // The next list can bring the same messages back, with what was being edited.
  clear(keep = false) {
    const drafts = keep ? this.drafts : new Map()
    this.drafts = new Map()
    this.items = []
    this.hold = null
    this.paint()
    this.drafts = drafts
  }

  private async ask(body: SessionBody) {
    try {
      await this.request(body)
      return true
    } catch (reason) {
      this.error(reason)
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

  // The daemon holds the message back while it is edited.
  readonly edit = (id: string) =>
    this.act(id, async ({ text }) => {
      if (!(await this.ask({ op: "edit", id }))) return false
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
      const text = this.drafts.get(id)?.text ?? ""
      if (!text.trim()) return false
      if (text.startsWith("!")) {
        this.error("A follow-up is a message. Type a command in the message field below.")
        return false
      }
      return (await this.ask({ op: "edit", id, text })) && this.drafts.delete(id)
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

  private paint() {
    const { items, hold } = this, ids = new Set(items.map(({ id }) => id))
    for (const [id, { text, from }] of this.drafts) {
      if (ids.has(id)) continue
      this.drafts.delete(id)
      if (text.trim() && text !== from) this.unsaved(text)
    }
    this.shown = ids
    const count = items.length
    this.state.set(!count ? none : {
      title: count + (count === 1 ? " follow-up" : " follow-ups"),
      status: holds[hold!] ?? "", canResume: Object.hasOwn(pauses, hold!),
      rows: items.map(({ id, text, images, status = "", command }) => {
        const draft = this.drafts.get(id)?.text ?? null, resting = draft === null && !Object.hasOwn(moving, status)
        return {
          id, draft, note: notes[status] ?? "",
          text: [command ? "Result of " + preview(text.slice(1)) : preview(text), images && imageCount(images)].filter(Boolean).join(" · "),
          can: { again: resting && status === "unconfirmed", edit: resting && !command, remove: resting },
        }
      }),
    })
  }
}
