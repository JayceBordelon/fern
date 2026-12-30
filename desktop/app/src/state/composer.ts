// The message field: its text, the "/" menu and the prompts that the arrow keys bring back. Those stay in this
// session, and nothing here saves a prompt or a draft.
import { Store } from "./store"

export interface MenuAction {
  title: string
  run: () => void
  // Runs only after its whole name, because it ends something.
  whole?: boolean
}

export interface Menu {
  rows: readonly { name: string; title: string }[]
  cursor: number
}

// A key and where the selection is.
export interface Press {
  key: string
  shiftKey: boolean
  metaKey: boolean
  altKey: boolean
  ctrlKey: boolean
  start: number
  end: number
}

const closed: Menu = { rows: [], cursor: 0 }
const historySize = 32

// What the window can do with the field: `select` moves the caret once the new text is on screen, `attach` opens the file
// picker and `model` the menu with the models.
interface Field {
  focus: () => void
  select: (at: number) => void
  selection: () => [start: number, end: number]
  attach: () => void
  model: () => void
}

export class Composer {
  readonly text = new Store("")
  readonly menu = new Store<Menu>(closed)
  // An input method is composing a word.
  composing = false
  field: Field | null = null

  // The field is on screen until the returned function is called.
  readonly show = (field: Field) => {
    this.field = field
    return () => {
      this.field = null
    }
  }

  private prompts: string[] = []
  private index = 0
  private draft = ""

  constructor(
    private readonly actions: Record<string, MenuAction>,
    private readonly enabled: () => boolean,
    private readonly changed: () => void,
  ) {}

  // The user typed.
  readonly type = (text: string) => {
    this.text.set(text)
    this.index = this.prompts.length
    this.search(text)
    this.changed()
  }

  // The app changes the text.
  write(text: string) {
    this.text.set(text)
    this.hide()
  }

  // Puts a text where the caret is.
  insert(value: string) {
    const text = this.text.get(), [start, end] = this.field?.selection() ?? [text.length, text.length]
    this.type(text.slice(0, start) + value + text.slice(end))
    this.field?.select(start + value.length)
    this.field?.focus()
  }

  private search(text: string) {
    this.hide()
    if (!this.enabled() || !/^\/[a-z]*$/i.test(text)) return
    const query = text.slice(1).toLowerCase()
    const rows = Object.entries(this.actions).filter(([name]) => name.startsWith(query)).map(([name, { title }]) => ({ name, title }))
    if (rows.length) this.menu.set({ rows, cursor: 0 })
  }

  readonly hide = () => this.menu.set(closed)

  readonly point = (cursor: number) => {
    const { rows } = this.menu.get()
    this.menu.patch({ cursor: (cursor + rows.length) % rows.length })
  }

  // Runs the command under the cursor. False if the menu is closed.
  select() {
    const { rows, cursor } = this.menu.get(), name = rows[cursor]?.name
    if (!name || !this.enabled()) return false
    const { run, whole } = this.actions[name]!
    if (whole && this.text.get() !== "/" + name) {
      this.type("/" + name)
      return true
    }
    this.type("")
    run()
    return true
  }

  // Whether the menu or the history took the key.
  press({ key, shiftKey, metaKey, altKey, ctrlKey, start, end }: Press) {
    if (shiftKey || metaKey || altKey || ctrlKey) return false
    const step = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0, { rows, cursor } = this.menu.get()
    if (rows.length) {
      if (step) this.point(cursor + step)
      else if (key === "Escape") this.hide()
      else if (key === "Enter" || key === "Tab") this.select()
      else return false
      return true
    }
    const text = this.text.get(), { prompts, index } = this
    if (!step || !prompts.length || start !== end || start !== (step < 0 ? 0 : text.length)) return false
    const next = Math.max(0, Math.min(prompts.length, index + step))
    if (next === index) return false
    if (index === prompts.length) this.draft = text
    const value = prompts[next] ?? this.draft
    this.type(value)
    this.hide()
    this.index = next
    this.field?.select(step < 0 ? 0 : value.length)
    return true
  }

  remember(prompt: string) {
    if (prompt && prompt !== this.prompts.at(-1)) {
      this.prompts.push(prompt)
      if (this.prompts.length > historySize) this.prompts.shift()
    }
    this.index = this.prompts.length
  }

  forget() {
    this.hide()
    this.prompts = []
    this.index = 0
    this.draft = ""
  }
}
