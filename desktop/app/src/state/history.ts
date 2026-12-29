// The local record of what agents did. It never holds messages, commands, screenshots or credentials.
import type { LedgerBody, LedgerRow } from "../bridge/data"
import { Store } from "./store"

const page = 40

export interface HistoryState {
  rows: readonly LedgerRow[]
  status: string
  more: boolean
}

const empty: HistoryState = { rows: [], status: "", more: false }

export class History {
  readonly state = new Store<HistoryState>(empty)
  private epoch = 0
  private after = 0
  private filter = ""

  constructor(private readonly request: (body: LedgerBody) => Promise<unknown>) {}

  reset() {
    this.epoch++
    this.after = 0
    this.filter = ""
    this.state.set(empty)
  }

  search(query = "") {
    this.filter = query.trim()
    this.after = 0
    this.state.set(empty)
    return this.more()
  }

  async more() {
    const token = ++this.epoch, { after } = this
    this.state.patch({ status: "Loading…", more: false })
    try {
      const data = (await this.request({ op: "search", query: this.filter, after, limit: page })) as { items?: LedgerRow[]; events?: LedgerRow[] }
      if (token !== this.epoch) return
      const found = data.items ?? data.events ?? data
      if (!Array.isArray(found)) throw new Error("Unexpected local history format.")
      for (const { seq } of found) this.after = Math.max(this.after, Number(seq) || 0)
      const rows = [...this.state.get().rows, ...found]
      this.state.set({ rows, more: found.length >= page && this.after !== after, status: rows.length ? rows.length + " events" : "No matching events." })
    } catch (reason) {
      if (token === this.epoch) this.state.patch({ status: String(reason) })
    }
  }

  async export(query = "") {
    const token = ++this.epoch
    try {
      const { cancelled, count } = (await this.request({ op: "export", query: query.trim() })) as { cancelled?: boolean; count?: number }
      if (token === this.epoch) this.state.patch({ status: cancelled ? "Export cancelled." : "Exported " + count + " events." })
    } catch (reason) {
      if (token === this.epoch) this.state.patch({ status: String(reason) })
    }
  }

  // The screen asks first.
  async erase() {
    try {
      await this.request({ op: "delete" })
      this.reset()
      await this.search()
    } catch (reason) {
      this.state.patch({ status: String(reason) })
    }
  }
}

// What a row says, in two lines.
export const describeRow = ({ kind, tool, status, ts_ms, recv_ms, harness, model, agent_id }: LedgerRow) => {
  const at = ts_ms || recv_ms
  return {
    title: [kind, tool, status].filter(Boolean).join(" · "),
    detail: [at && new Date(at).toLocaleString(), harness, model, agent_id].filter(Boolean).join(" · "),
  }
}
