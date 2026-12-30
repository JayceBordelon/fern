// Saved notes that fit a draft. A match is an offer, never consent: only checked notes go out, and what the
// user wrote stays apart from the text that the client gets.
import type { MemoryBody, MemoryChange, Impact, Recalled, RecalledNote } from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import { product } from "../product"
import { places } from "./memory"
import { Store } from "./store"

const fingerprint = ({ id, text }: RecalledNote) => JSON.stringify([id, text])

export interface Offer {
  text: string
  notes: readonly (RecalledNote & { checked: boolean; about: string })[]
  summary: string
  // Who gets the notes with this message.
  recipient: string
  overhead: number
}

export type Rating = "" | "sending" | "helpful" | "unhelpful" | "failed"

// The notes that went out with a message, for a rating.
export interface Receipt {
  title: string
  notes: { note: RecalledNote; rating: Store<Rating> }[]
}

export interface Picked {
  selected: RecalledNote[]
  tokens: number
  // The message with the notes.
  wire: string
}

const count = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s")

function summary(notes: Offer["notes"], overhead: number) {
  const checked = notes.filter((note) => note.checked)
  return checked.length ?
    "Using " + count(checked.length, "saved note") + " · ~" + checked.reduce((sum, { tokens }) => sum + tokens, overhead) + " tokens" :
    product + " recalled " + count(notes.length, "note") + " · Review"
}

export class Recall {
  readonly offer = new Store<Offer | null>(null)
  readonly usage = new Store<readonly string[]>([])
  private readonly included = new Set<string>()
  private revision = 0
  private stopTimer?: () => void

  constructor(
    private readonly request: (body: MemoryBody) => Promise<unknown>,
    private readonly recipient: () => string,
    private readonly show: (receipt: Receipt) => void,
    private readonly timers: Timers = pageTimers,
  ) {}

  clear() {
    this.revision++
    this.stopTimer?.()
    this.offer.set(null)
  }

  reset() {
    this.clear()
    this.included.clear()
    this.usage.set([])
  }

  // The draft changed. Looks for notes once the user pauses.
  draft(text: string) {
    this.clear()
    const ticket = this.revision
    if (text.trim().length < 3 || text.length > 12000) return
    this.stopTimer = this.timers.later(220, () => void this.lookup(ticket, text))
  }

  private async lookup(ticket: number, text: string) {
    let found
    try {
      found = (await this.request({ op: "recall", query: text, stage: "chat" })) as Recalled | null
    } catch {
      return
    }
    if (ticket !== this.revision || !found?.recall || !found.items?.length) return
    const items = found.items.filter((item) => !this.included.has(fingerprint(item)) && !text.includes(item.text))
    if (!items.length) return
    const overhead = Math.max(0, found.tokens - found.items.reduce((sum, { tokens }) => sum + tokens, 0))
    const notes = items.map((item) => ({
      ...item, checked: false,
      about: [
        ...(item.why ?? []), item.source?.kind === "learned" ? "Confirmed correction" : "Saved by " + (item.source?.author ?? "you"),
        ...(item.overrides ?? []).map((old) => "Overrides “" + old + "”"),
        places[item.scope ?? "workspace"], "~" + item.tokens + " tokens",
      ].join(" · "),
    }))
    this.offer.set({ text, notes, overhead, recipient: this.recipient(), summary: summary(notes, overhead) })
  }

  check(id: string, checked: boolean) {
    const offer = this.offer.get()
    if (!offer) return
    const notes = offer.notes.map((note) => (note.id === id ? { ...note, checked } : note))
    this.offer.set({ ...offer, notes, summary: summary(notes, offer.overhead) })
  }

  // Reads the checked notes again before they go out, in case another window edited or paused one.
  async prepare(text: string): Promise<Picked | null> {
    const offer = this.offer.get()
    if (!offer || text !== offer.text) return null
    const selected = offer.notes.filter(({ checked }) => checked)
    if (!selected.length) return { selected, tokens: 0, wire: text }
    const now = (await this.request({ op: "recall", query: text, stage: "chat" })) as Recalled
    const current = new Set(now.items?.map(fingerprint))
    if (offer !== this.offer.get() || offer.recipient !== this.recipient() || !now.recall || !selected.every((note) => current.has(fingerprint(note))))
      throw new Error("The selected notes changed. Review them again before sending.")
    const tokens = selected.reduce((sum, note) => sum + note.tokens, offer.overhead)
    const wire = text + "\n\n" + now.heading + selected.map((note) => "\n- " + note.text).join("")
    if (tokens > 300 || new TextEncoder().encode(wire).length > 131072) throw new Error("Shorten this message or uncheck a note first.")
    return { selected, tokens, wire }
  }

  private record(outcome: string, tokens = 0) {
    this.request({ op: "impact_record", outcome, tokens }).catch(() => {})
  }

  // The message left with these notes, or without any of the ones on offer.
  delivered(picked: Picked | null) {
    if (!picked) return
    const { selected, tokens } = picked
    if (!selected.length) return this.record("skip")
    this.record("used", tokens)
    for (const note of selected) this.included.add(fingerprint(note))
    this.show({
      title: "Sent " + count(selected.length, "saved note") + " · ~" + tokens + " tokens",
      notes: selected.map((note) => ({ note, rating: new Store<Rating>("") })),
    })
  }

  async rate({ note, rating }: Receipt["notes"][0], kind: "helpful" | "unhelpful") {
    if (rating.get()) return
    rating.set("sending")
    try {
      const reply = (await this.request({ op: "feedback", id: note.id, kind })) as MemoryChange
      if (!reply.item) throw new Error()
      rating.set(kind)
      this.record(kind)
    } catch {
      rating.set("failed")
    }
  }

  async loadUsage() {
    this.usage.set([])
    try {
      const { learning, weeks } = (await this.request({ op: "impact" })) as Impact
      if (!learning) return this.usage.set(["Usage totals are off. Enabling learning keeps daily counts locally for four weeks."])
      const { offered, included, skipped, helpful, unhelpful, estimated_added_tokens } = weeks[0]!, ratings = helpful + unhelpful
      this.usage.set(["Last 7 days", ...(offered || ratings ? [
        count(included, "message") + " with notes · " + skipped + " skipped · ~" + estimated_added_tokens + " added tokens",
        ratings ? helpful + " of " + ratings + " rated helpful." : "No ratings yet. Rate a sent note in chat.",
      ] : ["No recall feedback yet."])])
    } catch {
      this.usage.set(["Usage totals unavailable."])
    }
  }
}
