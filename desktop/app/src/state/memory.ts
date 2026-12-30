// Settings > Personalization. The local daemon owns every rule about notes, which are files, and quotes.
// This store holds all it keeps, asks before a conflict or a deletion, and adds nothing to a message on its
// own. The replies are described in cli/src/memory.rs.
import type { MemoryBody, MemoryChange, MemoryList, Note, Suggestion, UnusedFile } from "../bridge/data"
import { product } from "../product"
import { Store } from "./store"

export const places: Record<string, string> = { workspace: "This workspace", everywhere: "All workspaces" }
const day = (at: number) => new Date(at).toLocaleDateString([], { dateStyle: "medium" })
const only = (stage: string) => (stage !== "any" ? "Only in " + stage.replaceAll("_", " ") : "")
const joined = (parts: unknown[]) => parts.filter(Boolean).join(" · ")
const quoted = (texts: string[]) => texts.map((text) => "“" + text + "”").join(", ")

// What a reset could not delete, because nobody knows what is in it.
const left = (files: UnusedFile[] = []) => {
  if (!files.length) return ""
  const one = files.length === 1, named = files.slice(0, 3).map(({ file, reason }) => file + " (" + reason + ")").join(", ")
  return " " + (one ? "1 file stays" : files.length + " files stay") + ", because " + product + " can’t use " + (one ? "it" : "them") + ": " +
    named + (files.length > 3 ? " and " + (files.length - 3) + " more, listed below" : "")
}

// One line about a note: where it came from, where it applies and how it did.
export const aboutNote = ({ source, scope, stage, always, helpful, enabled }: Note) =>
  joined([
    (source.kind === "learned" ? "From your corrections, confirmed " : "Saved by " + (source.author ?? "you") + " ") + day(source.at),
    source.edited && "Edited " + day(source.edited), places[scope], only(stage), always && "Any message",
    helpful != null && (helpful ? "Rated helpful" : "Rated not helpful"), !enabled && "Paused",
  ])
export const aboutSuggestion = ({ days, scope, stage }: Suggestion) =>
  joined(["Said on " + days + (days === 1 ? " day" : " days"), places[scope], only(stage)])
export const clashes = ({ conflicts = [] }: Pick<Note, "conflicts">) =>
  conflicts.length ? "Goes against " + quoted(conflicts.map(({ text }) => text)) : ""

export interface Draft {
  // The note that is being edited. A new one has no id.
  id?: string
  // The state of its file when the edit began.
  version?: string
  text: string
  scope: "workspace" | "everywhere"
  always: boolean
}

export interface Question {
  text: string
  choices: { label: string; danger: boolean; choose: () => void }[]
}

export interface MemoryState {
  list: MemoryList | null
  status: { text: string; bad: boolean }
  // Nothing happens before the user has chosen.
  question: Question | null
  draft: Draft
}

const empty: Draft = { text: "", scope: "workspace", always: false }

export class Memory {
  readonly state = new Store<MemoryState>({ list: null, status: { text: "", bad: false }, question: null, draft: empty })
  private busy = false
  private serial = 0

  // `request` rejects with a reason to show. It also keeps the offers for a draft up to date.
  constructor(private readonly request: (body: MemoryBody) => Promise<unknown>) {}

  private say(text: string, bad = false) {
    this.state.patch({ status: { text, bad } })
  }

  readonly dismiss = () => this.state.patch({ question: null })

  private ask(text: string, choices: [label: string, choose: () => unknown, danger?: boolean][]) {
    this.state.patch({
      question: { text, choices: choices.map(([label, choose, danger = true]) => ({ label, danger, choose: () => void choose() })) },
    })
  }

  // Every change goes through here, one at a time. Refusals arrive as a sentence to show.
  private async act(body: MemoryBody, done = "") {
    if (this.busy) return null
    this.busy = true
    this.dismiss()
    try {
      const reply = ((await this.request(body)) ?? {}) as MemoryChange
      if (reply.refused) {
        this.say(reply.refused.message, true)
        return null
      }
      if (!reply.conflicts && (await this.load())) this.say(reply.changed ? "" : done + left(reply.kept))
      return reply
    } catch (reason) {
      this.say(String((reason as Error)?.message || reason), true)
      return null
    } finally {
      this.busy = false
    }
  }

  // Nothing is stored while notes disagree. Only the user can settle that.
  private async settle(body: Extract<MemoryBody, { op: "save" | "confirm" }>, done = () => {}): Promise<void> {
    const reply = await this.act(body, "Saved.")
    if (!reply) return
    // Somebody changed the note since the edit began, in another window or in its file.
    const { changed } = reply
    if (changed)
      return this.ask("This note has changed since you opened it. It now says " + quoted([changed.text]) + ".", [
        ["Save mine", () => this.settle({ ...body, version: changed.version } as typeof body, done)],
        ["Edit the new text", () => this.edit(changed), false],
      ])
    if (!reply.conflicts) return done()
    const rivals = reply.conflicts.map(({ text, scope }) => quoted([text]) + " (" + places[scope] + ")").join(", ")
    this.ask("You already have a note on this: " + rivals + ". If you keep both, the narrower one wins, then the newer one.", [
      ["Replace it", () => this.settle({ ...body, resolve: "replace" }, done)],
      ["Keep both", () => this.settle({ ...body, resolve: "keep" }, done), false],
    ])
  }

  private async load() {
    const token = ++this.serial
    try {
      const list = (await this.request({ op: "list" })) as MemoryList
      if (token !== this.serial) return false
      this.state.patch({ list })
      return true
    } catch (reason) {
      if (token !== this.serial) return false
      this.state.patch({ list: null })
      this.say(String((reason as Error)?.message || reason), true)
      return false
    }
  }

  // The workspace can change between visits, so the last notes never show while the new ones load.
  async refresh() {
    this.state.patch({ list: null, question: null, ...(this.state.get().draft.id ? { draft: empty } : {}) })
    this.say("Loading…")
    if (await this.load()) this.say("")
  }

  readonly set = (setting: { recall?: boolean; learning?: boolean; saves?: boolean }) => this.act({ op: "settings", ...setting })
  readonly write = (fields: Partial<Draft>) => this.state.patch({ draft: { ...this.state.get().draft, ...fields } })
  readonly edit = ({ id, version, text, scope, always }: Note) =>
    this.state.patch({ question: null, draft: { id, version, text, scope, always: !!always } })
  readonly discard = () => this.state.patch({ draft: empty })
  readonly save = () => this.settle({ op: "save", ...this.state.get().draft }, this.discard)
  readonly pause = ({ id, enabled }: Note) => this.settle({ op: "save", id, enabled: !enabled })
  readonly clearRating = ({ id }: Note) => this.act({ op: "feedback", id, kind: "none" })
  readonly confirm = ({ id }: Suggestion) => this.settle({ op: "confirm", id })
  readonly forget = ({ id }: Suggestion) => this.act({ op: "forget", id }, "Deleted.")
  readonly never = ({ id }: Suggestion) => this.act({ op: "reject", id }, product + " won’t suggest this again here.")

  readonly remove = ({ id, text }: Note) =>
    this.ask("Delete " + quoted([text]) + " and the quotes behind it?", [["Delete", async () => {
      if ((await this.act({ op: "forget", id }, "Deleted.")) && this.state.get().draft.id === id) this.discard()
    }]])

  readonly reset = () =>
    this.ask("Clear correction history across workspaces and keep saved notes, or delete personalization for this workspace or everywhere?", [
      ["Corrections only", () => this.act({ op: "reset", scope: "corrections" }, "Cleared correction history. Notes kept.")],
      ["This workspace", () => this.act({ op: "reset", scope: "workspace" }, "Deleted for this workspace.")],
      ["Everything", () => this.act({ op: "reset", scope: "all" }, "Deleted everything.")],
    ])
}
