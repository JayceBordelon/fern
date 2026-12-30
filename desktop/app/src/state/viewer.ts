// The file beside the conversation: what is open, the way back, and what the Orchestrator suggests. The screen
// draws `shown` and tells how far the reader got.
import type { Bridge } from "../bridge/bridge"
import type { ChangedFiles, Document, FileRow, ViewRequest } from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import type { Hunk } from "../lib/diff"
import { fileLabel, preview, sameHunk, views, type Preview } from "../lib/preview"
import { fileName, initialMode, pictured, type Mode } from "../lib/files"
import type { FileRequest } from "../lib/links"
import { visibleText } from "../lib/text"
import { Store, saved } from "./store"

// Only navigation goes into storage. The contents of files do not belong there.
const limit = 20
const modes = new Set<unknown>(["file", "diff", "render"])

// Where the reader is. Lines and hunks survive another width and new text above, pixels do not.
export interface Position {
  place?: { group?: number; row: number; px: number; tall?: number }
  top?: number
  left?: number
  listTop?: number
}

export interface Item extends Position {
  request: Omit<ViewRequest, "run">
  mode: Mode
  path?: string
  // Set once the path starts at the root of the repository. Until then it is as somebody named it.
  rooted?: boolean
  start?: string
  agent?: string
  line?: number
  endLine?: number
  hunk?: number
  zoom?: boolean
  // The Orchestrator opened it, not the user.
  shown?: boolean
}

interface Trail {
  entries: Item[]
  index: number
  open: boolean
  wide: boolean
  // Stays in storage only if the app ended while it read or drew the file.
  reading: boolean
}

// Whether somebody who names a file from where the chat or the agent started means this one.
const names = ({ path, start = "" }: Item, name?: string) => path === (name && start + name)

export function affects(item: Item, file: Pick<FileRow, "agent_id" | "path">) {
  const { mode, request, agent } = item
  if (mode === "diff") return !request.agent || file.agent_id === request.agent
  return file.agent_id === (agent || "lead") && names(item, file.path)
}

function readTrail(run: string | null): Trail {
  const known = run ? (saved.read("heldout.viewer.v1." + run) as Partial<Trail> | null) : null
  const entries = known?.entries, index = known?.index ?? -1
  if (!Array.isArray(entries) || entries.length > limit || !Number.isInteger(index) || !entries[index] ||
    !entries.every((item) => item?.request && modes.has(item.mode) && (item.path == null || typeof item.path === "string")))
    return { entries: [], index: -1, open: false, wide: false, reading: false }
  const open = known?.open === true && known.reading !== true
  return { entries, index, open, wide: open && known?.wide === true, reading: false }
}

export interface Shown {
  item: Item
  title: string
  // What kind of file it is.
  label: string
  // Whether the file manager can show it.
  reveal: boolean
  views: { mode: Mode; label: string }[]
  // The changed files by agent. Empty if the document says all there is to say.
  groups: readonly ChangedFiles[]
  preview: Preview
}

export interface ViewerState {
  open: boolean
  wide: boolean
  canBack: boolean
  canForward: boolean
  // It reads a file, so what is on screen can be old.
  busy: boolean
  // Null until the first answer for this document.
  shown: Shown | null
  // A file from the Orchestrator that waits because the user is reading or typing.
  offer: { request: ViewRequest; label: string } | null
  problem: string
}

export interface ViewerOptions {
  bridge: Bridge
  // The agent whose files are on screen. The daemon keeps its worktree until then.
  viewing: (agent: string | null) => void
  // The user writes a message, and the viewer would cover it.
  covered?: () => boolean
  timers?: Timers
}

const authorName = (agent?: string) => (agent === "lead" ? "Orchestrator" : agent)

export class Viewer {
  readonly state = new Store<ViewerState>({
    open: false, wide: false, canBack: false, canForward: false, busy: false, shown: null, offer: null, problem: "",
  })
  // Set by the screen. The first tells where the reader is, the others move the focus.
  position: () => Position = () => ({})
  focus: () => void = () => {}
  closed: () => void = () => {}

  private run: string | null = null
  private trail = readTrail(null)
  private version = 0
  private after = -1
  private stopTimer?: () => void
  private dirty = false
  private opening = 0
  private touched = false
  private viewing: string | null = null
  private hunks: Hunk[] | undefined
  private readonly timers: Timers

  constructor(private readonly options: ViewerOptions) {
    this.timers = options.timers ?? pageTimers
  }

  private get current(): Item | undefined {
    return this.trail.entries[this.trail.index]
  }

  private write() {
    if (this.run) saved.write("heldout.viewer.v1." + this.run, this.trail)
  }

  // Keeps where the reader is.
  save() {
    const item = this.current
    if (item && this.trail.open && !this.state.get().busy) Object.assign(item, this.position())
    this.write()
  }

  // Nothing is being read, so the next start can open this file again.
  readonly settle = () => {
    this.trail.reading = false
    this.save()
  }

  private update() {
    const { open, wide, index, entries } = this.trail, item = open ? this.current : undefined
    this.state.patch({ open, wide, canBack: index > 0, canForward: index < entries.length - 1 })
    const agent = item?.agent && /^w\d+$/.test(item.agent) ? item.agent : null
    if (agent !== this.viewing) this.options.viewing((this.viewing = agent))
    this.write()
  }

  private clear() {
    this.version++
    this.stopTimer?.()
    this.stopTimer = undefined
    this.dirty = false
    this.hunks = undefined
    this.state.patch({ busy: false, shown: null, problem: "" })
  }

  reset(run: string) {
    this.settle()
    this.clear()
    this.run = run
    this.after = -1
    this.trail = readTrail(run)
    this.state.patch({ offer: null })
    this.update()
    if (this.trail.open) void this.load()
  }

  readonly close = () => {
    const { open } = this.trail
    if (open) this.settle()
    this.clear()
    if (!open) return
    this.trail.open = this.trail.wide = false
    this.state.patch({ offer: null })
    this.update()
    this.closed()
  }

  readonly toggle = () => {
    if (this.trail.open) this.close()
    else if (this.state.get().offer) void this.accept()
    else void this.open()
  }

  readonly widen = () => {
    if (!this.trail.open) return void this.open(undefined, true)
    this.trail.wide = !this.trail.wide
    this.update()
  }

  readonly move = (step: 1 | -1) => {
    if (!this.trail.entries[this.trail.index + step]) return
    this.save()
    this.trail.index += step
    this.update()
    return this.load()
  }

  readonly accept = () => {
    const request = this.state.get().offer?.request
    this.state.patch({ offer: null })
    return this.open(request)
  }

  readonly decline = () => this.state.patch({ offer: null })

  // The reader did something here.
  readonly touch = () => {
    this.touched = true
  }

  // The Orchestrator opens what matters by itself. It never replaces what the user opened or has started to
  // read, never takes the keyboard, and never covers a message being written.
  readonly suggest = (request: ViewRequest) => {
    if (request.run && request.run !== this.run) return
    const { open } = this.trail, item = this.current
    const reading = this.opening > 0 || (open && !!item && (this.touched || !item.shown))
    if (!reading && !(!open && this.options.covered?.())) return this.enter(request, this.trail.wide, true)
    if (reading && item && !request.line && names(item, request.path) && (request.agent || "lead") === (item.agent || "lead") &&
      initialMode(request) === item.mode) return
    const label = request.path ? visibleText(fileName(request.path)) : authorName(request.agent) + " · Changes"
    this.state.patch({ offer: { request, label } })
    return
  }

  // Without a request it opens where the reader left.
  readonly open = async (request?: ViewRequest | FileRequest, wide = this.trail.wide) => {
    this.opening++
    try {
      await this.enter(request, wide, false)
    } finally {
      this.opening--
    }
  }

  private async enter(request: ViewRequest | undefined, wide: boolean, quiet: boolean) {
    if (request?.run && request.run !== this.run) return
    this.save()
    let result: Document | undefined
    // A link to a folder goes to the file manager. The open document and the way forward stay.
    if (request?.path && initialMode(request) !== "diff") {
      const { agent, path, rooted } = request, token = ++this.version, file = { run: this.run ?? undefined, agent, path, rooted, view: initialMode(request) }
      this.state.patch({ busy: true })
      try {
        result = await this.options.bridge.invoke("view_load", { request: file })
        if (token !== this.version) return
        if (result.kind === "folder") {
          await this.options.bridge.invoke("view_reveal", { request: file, browser: false })
          return
        }
      } catch (reason) {
        result = { kind: "notice", notice: String(reason) }
      } finally {
        if (token === this.version) this.state.patch({ busy: false })
      }
      if (token !== this.version) return
    }
    if (request || !this.current) this.push(request ?? {}, quiet)
    this.trail.open = true
    this.trail.wide = wide
    if (quiet) this.state.patch({ offer: null })
    this.touched = false
    this.update()
    if (!quiet) this.focus()
    await this.load(false, result)
  }

  private push({ path, rooted, agent, view, title, line, endLine, hunk }: ViewRequest, shown: boolean) {
    const { trail } = this, request = { path, rooted, agent, view, title, line, endLine, hunk }
    trail.entries.splice(trail.index + 1, Infinity, { request, mode: initialMode(request), path, rooted, agent, line, endLine, hunk, shown })
    if (trail.entries.length > limit) trail.entries.shift()
    trail.index = trail.entries.length - 1
  }

  private request({ path, rooted, agent, mode }: Item): ViewRequest {
    // A picture has no text diff, so a change to it shows the file.
    return { run: this.run ?? undefined, path, rooted, agent, view: mode === "diff" && path && pictured(path) ? "render" : mode }
  }

  async reveal(browser: boolean) {
    const { version, current } = this
    if (!current) return
    try {
      await this.options.bridge.invoke("view_reveal", { request: this.request(current), browser })
    } catch (reason) {
      if (version === this.version) this.state.patch({ problem: String(reason) })
    }
  }

  // Another way to look at this file, or another file of the list, where each path starts at the root.
  show(mode: Mode, file?: { path: string; agent: string }) {
    const item = this.current
    if (!item || (!file && mode === item.mode)) return
    if (file) Object.assign(item, file, { rooted: true, line: undefined, endLine: undefined, listTop: this.position().listTop })
    Object.assign(item, { mode, place: undefined, top: undefined, left: undefined, hunk: undefined, zoom: false })
    this.write()
    return this.load()
  }

  // The reader marks lines, or lets go of them.
  mark(line?: number, endLine = line) {
    const item = this.current
    if (!item) return
    Object.assign(item, { line, endLine })
    this.redraw()
    this.save()
  }

  zoom() {
    const item = this.current
    if (!item) return
    item.zoom = !item.zoom
    this.redraw()
    this.save()
  }

  private redraw() {
    const { shown } = this.state.get()
    if (shown) this.state.patch({ shown: { ...shown, item: { ...this.current! } } })
  }

  private async load(live = false, result?: Document) {
    const item = this.current!, token = ++this.version, { bridge } = this.options
    this.trail.reading = true
    this.write()
    this.state.patch({ busy: true, problem: "", ...(live ? {} : { shown: null }) })
    if (!live) this.hunks = undefined
    let groups: ChangedFiles[] = []
    try {
      if (item.mode === "diff") {
        if (this.run) groups = await bridge.invoke("code_files", { run: this.run, author: item.request.agent || null })
        if (token !== this.version) return
        if (!item.path) {
          const group = groups.find(({ files }) => Object.keys(files ?? {}).length)
          if (group) Object.assign(item, { agent: group.author, path: Object.keys(group.files)[0], rooted: true })
          else result = { kind: "notice", notice: groups.find(({ notice }) => notice)?.notice || "No changes yet" }
        } else item.agent ||= "lead"
      }
      result ??= await bridge.invoke("view_load", { request: this.request(item) })
      if (result.kind === "folder") result = { kind: "notice", notice: "This path is a folder.", reveal: true }
    } catch (reason) {
      result = { kind: "notice", notice: String(reason) }
    }
    if (token !== this.version) return
    if (live) Object.assign(item, this.position())
    if (result.path) Object.assign(item, { path: result.path, rooted: true, start: result.start })
    if (result.agent) item.agent = result.agent
    this.present(item, result, groups)
    this.state.patch({ busy: false })
    this.update()
    this.settle()
    if (this.dirty) this.schedule()
  }

  private present(item: Item, result: Document, groups: readonly ChangedFiles[]) {
    const path = item.path ?? "", full = visibleText(path)
    let content: Preview
    try {
      content = preview(path, result, this.hunks)
    } catch {
      content = { kind: "notice", text: "Could not display this file.", status: "" }
    }
    if (content.kind === "diff") {
      const { parsed } = content, { place } = item, same = sameHunk(this.hunks?.[place?.group ?? -1], parsed)
      if (place && same >= 0) item.place = { ...place, group: same }
      this.hunks = parsed
    } else this.hunks = undefined
    const counted = ({ files }: ChangedFiles) => Object.keys(files ?? {}).length
    const listed = groups.filter((group) => counted(group) || group.notice), alone = listed.length < 2 && !listed.some(counted)
    const about = [authorName(item.agent), alone && listed[0] && visibleText(listed[0].project)].filter(Boolean).join(" · ")
    this.state.patch({
      shown: {
        item: { ...item }, preview: content, reveal: !!result.reveal, label: fileLabel(path, result),
        title: (result.title && visibleText(result.title)) || (full ? fileName(full) : (about || "Run") + " · Changes"),
        views: full ? views(full, result, item.mode, initialMode(item.request) === "diff" || item.mode === "diff") : [],
        // The document already shows a notice that is alone, under the name of its project.
        groups: alone ? [] : listed,
      },
    })
  }

  private schedule() {
    this.dirty = true
    if (this.stopTimer || this.state.get().busy) return
    this.stopTimer = this.timers.later(100, () => {
      this.stopTimer = undefined
      if (this.state.get().busy || !this.trail.open) return
      this.dirty = false
      void this.load(true)
    })
  }

  // An agent changed a file.
  file(row: FileRow, live: boolean) {
    const { seq = NaN } = row
    if (row.run_id !== this.run || !Number.isSafeInteger(seq) || seq <= this.after || !/^(lead|w\d+)$/.test(row.agent_id)) return false
    this.after = seq
    if (live && this.trail.open && this.current && affects(this.current, row)) this.schedule()
    return live
  }

  // What changed while the connection was gone comes back as history, so read what is on screen again.
  refresh() {
    if (this.trail.open) this.schedule()
  }
}
