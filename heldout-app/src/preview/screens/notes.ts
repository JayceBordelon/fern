// The notes of the preview. They can be changed like the ones of the daemon, until the page loads again.
import type { LocalResult } from "@app/bridge/bridge"
import type { MemoryBody, Note, Suggestion, UnusedFile } from "@app/bridge/data"

const day = 86_400_000
const ago = (days: number) => Date.now() - days * day

const written = (): Note[] => [
  { id: "n1", text: "Use pnpm instead of npm.", scope: "everywhere", stage: "any", enabled: true, helpful: true, source: { kind: "user", at: ago(41) } },
  { id: "n2", text: "Money is an integer in cents, never a float.", scope: "workspace", stage: "any", enabled: true, always: true, source: { kind: "learned", at: ago(18) },
    for: [{ quote: "amounts are cents, no floats please", at: ago(23) }, { quote: "again: cents, not floats", at: ago(19) }] },
  { id: "n3", text: "Run the load test with 64 workers. With fewer, the locks never collide and the numbers look too good.", scope: "workspace", stage: "any", enabled: true, source: { kind: "model", author: "Claude Code, claude-opus-5-6", at: ago(6) } },
  { id: "n4", text: "Every migration has a way back, and a test for it.", scope: "workspace", stage: "review", enabled: true, helpful: false, source: { kind: "model", author: "Codex, gpt-6.3-astra", at: ago(12) } },
  { id: "n5", text: "The staging database is reset every night at 02:00 UTC.", scope: "workspace", stage: "any", enabled: false, source: { kind: "user", at: ago(64) } },
]

const heard = (): Suggestion[] => [
  { id: "s1", text: "Name a test after what breaks, not after the function.", scope: "workspace", stage: "any", ready: true, days: 2,
    for: [{ quote: "call the test after what breaks", at: ago(4) }, { quote: "no, not the function name, say what breaks", at: ago(1) }] },
  { id: "s2", text: "Use npm in the examples of the docs.", scope: "workspace", stage: "any", ready: true, days: 3, conflicts: [{ text: "Use pnpm instead of npm.", scope: "everywhere" }],
    for: [{ quote: "the examples should say npm", at: ago(2) }] },
  { id: "s3", text: "Keep a pull request below 400 lines.", scope: "workspace", stage: "any", ready: false, days: 1, for: [{ quote: "that is too much for one pull request", at: ago(5) }] },
  { id: "s4", text: "Never change the vendor folder.", scope: "workspace", stage: "any", ready: false, days: 1, for: [{ quote: "leave vendor alone", at: ago(16) }], against: [{ quote: "you can update vendor for this one", at: ago(9) }] },
]

const skipped: readonly UnusedFile[] = [
  { file: "global/style-guide.md", reason: "This file is over 16 KB." },
  { file: "projects/payments-api-5f3c9a1e/staging.md", reason: "This looks like a password or a key. Keep those out of notes." },
]

export class Notes {
  private items: Note[]
  private suggestions: Suggestion[]
  private readonly unreadable: UnusedFile[]
  private recall = true
  private learning = true
  private saves = true
  private made = 0
  private versions = 0

  // `raced` means that somebody changes the file of a note while the user edits it.
  constructor(empty: boolean, private raced: boolean) {
    this.items = empty ? [] : written().map((note) => this.change(note))
    this.suggestions = empty ? [] : heard()
    this.unreadable = empty ? [] : [...skipped]
  }

  private readonly change = (note: Note, fields: Partial<Note> = {}): Note => ({ ...note, ...fields, version: String(++this.versions) })

  private keep(note: Note, resolve: string | undefined, rivals: Note["conflicts"] = []): LocalResult {
    if (rivals.length && !resolve) return { conflicts: rivals.map(({ text, scope = "workspace" }) => ({ text, scope })) }
    const replaced = resolve === "replace" ? rivals.map(({ text }) => text) : []
    this.items = [note, ...this.items.filter(({ id, text }) => id !== note.id && !replaced.includes(text))]
    return { item: note }
  }

  answer(body: MemoryBody): LocalResult {
    switch (body.op) {
      case "list": return { recall: this.recall, learning: this.learning, saves: this.saves, items: this.items, suggestions: this.suggestions, unreadable: this.unreadable }
      case "recall": return { recall: this.recall, tokens: 0, heading: "", items: [] }
      case "impact": return { learning: this.learning, weeks: [{ offered: this.items.length * 4, included: 14, skipped: 3, helpful: 5, unhelpful: 1, estimated_added_tokens: 610 }] }
      case "impact_record": return null
      case "settings":
        this.recall = body.recall ?? this.recall
        this.learning = body.learning ?? this.learning
        this.saves = body.saves ?? this.saves
        return {}
      case "feedback":
        this.items = this.items.map((note) => (note.id === body.id ? this.change(note, { helpful: body.kind === "none" ? null : body.kind === "helpful" }) : note))
        return {}
      case "save": {
        if (this.raced && body.version) {
          this.raced = false
          this.items = this.items.map((note) => (note.id === body.id ? this.change(note, { text: "Use pnpm 10 instead of npm, also in CI." }) : note))
        }
        const old = this.items.find(({ id }) => id === body.id), { text = old?.text ?? "", always = old?.always ?? false, enabled = old?.enabled ?? true } = body
        if (old && body.version && body.version !== old.version) return { changed: old }
        const scope = (body.scope ?? old?.scope) === "everywhere" ? "everywhere" : "workspace"
        // A note that the user words anew is theirs.
        const source = old && text === old.text ? old.source : { kind: "user", at: old?.source.at ?? Date.now(), ...(old ? { edited: Date.now() } : {}) }
        const note = this.change({ stage: "any", ...old, id: old?.id ?? "new" + ++this.made, text, scope, always, enabled, source })
        if (old) {
          this.items = this.items.map((item) => (item.id === old.id ? note : item))
          return { item: note }
        }
        return this.keep(note, body.resolve)
      }
      case "confirm": {
        const found = this.suggestions.find(({ id }) => id === body.id)
        if (!found) return {}
        const { conflicts, ready: _, days: __, ...rest } = found, reply = this.keep(this.change({ ...rest, enabled: true, source: { kind: "learned", at: Date.now() } }), body.resolve, conflicts)
        if (reply && "item" in reply) this.drop(body.id)
        return reply
      }
      case "forget": case "reject":
        this.items = this.items.filter(({ id }) => id !== body.id)
        this.drop(body.id)
        return {}
      case "reset":
        if (body.scope !== "workspace") this.suggestions = []
        if (body.scope === "corrections") return {}
        this.items = this.items.filter(({ scope }) => body.scope === "workspace" && scope === "everywhere")
        return { kept: this.unreadable.filter(({ file }) => body.scope === "all" || file.startsWith("projects/")) }
    }
  }

  private drop(id: string) {
    this.suggestions = this.suggestions.filter((suggestion) => suggestion.id !== id)
  }
}
