// The diffs below the tool calls that changed files. Opening every call can bring up hundreds, so the screen
// watches only the ones in view.
import type { Bridge } from "../bridge/bridge"
import type { FileRow } from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import { colorDiff, newestHunk, parseDiff, type Hunk } from "../lib/diff"
import { Store, type Readable } from "./store"

export type Edit = { hunks: ReturnType<typeof colorDiff>["hunks"]; plus: number; minus: number; fresh: number; problem: string } | null

interface Reader {
  store: Store<Edit>
  watchers: number
  text?: string
  known?: Hunk[]
  request: number
}

export class Edits {
  private run = ""
  private readers = new Map<string, Reader>()
  private pending = new Set<string>()
  private stopTimer?: () => void

  constructor(private readonly bridge: Bridge, private readonly timers: Timers = pageTimers) {}

  reset(run: string) {
    this.run = run
    this.readers.clear()
    this.pending.clear()
    this.stopTimer?.()
    this.stopTimer = undefined
  }

  // The change to one file in the Orchestrator's folder. It stays up to date until `release`.
  watch(path: string): { edit: Readable<Edit>; release: () => void } {
    const reader = this.readers.get(path) ?? { store: new Store<Edit>(null), watchers: 0, request: 0 }
    this.readers.set(path, reader)
    if (!reader.watchers++) void this.load(path, reader)
    return { edit: reader.store, release: () => void reader.watchers-- }
  }

  private async load(path: string, reader: Reader) {
    const token = ++reader.request
    let text
    try {
      text = await this.bridge.invoke("code_preview", { run: this.run, author: "lead", path, side: "diff" })
    } catch (reason) {
      if (token !== reader.request) return
      reader.text = reader.known = undefined
      reader.store.set({ hunks: [], plus: 0, minus: 0, fresh: -1, problem: String(reason) })
      return
    }
    if (token !== reader.request || text === reader.text) return
    const hunks = parseDiff(text), fresh = reader.known && newestHunk(reader.known, hunks)
    reader.text = text
    reader.known = hunks
    reader.store.set({ ...colorDiff(path, hunks), fresh: fresh ? hunks.indexOf(fresh) : -1, problem: "" })
  }

  // Without a file, every edit on screen can have changed.
  change(file?: Pick<FileRow, "agent_id" | "path">) {
    if (file && file.agent_id !== "lead") return
    for (const [path, { watchers }] of this.readers)
      if (watchers && (!file || path === file.path || path.endsWith("/" + file.path))) this.pending.add(path)
    if (!this.pending.size || this.stopTimer) return
    this.stopTimer = this.timers.later(100, () => {
      this.stopTimer = undefined
      for (const path of this.pending) {
        const reader = this.readers.get(path)
        if (reader?.watchers) void this.load(path, reader)
      }
      this.pending.clear()
    })
  }
}
