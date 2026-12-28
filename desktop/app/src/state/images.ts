// The images that go out with the next message.
import { imageTypes, maxImages, openImage, unsupported } from "../lib/images"
import { Store } from "./store"

export interface Attached {
  key: number
  name: string
  // Null while it loads.
  url: string | null
}

export class Images {
  readonly tiles = new Store<readonly Attached[]>([])
  // Why a file is missing.
  readonly note = new Store("")
  private problems: string[] = []
  private serial = 0

  constructor(
    // The images belong to a message that is being sent.
    private readonly locked: () => boolean,
    private readonly changed: () => void,
    private readonly open = openImage,
  ) {}

  get urls() {
    return this.tiles.get().flatMap(({ url }) => url ?? [])
  }

  // Hold a message back while this is true, or it leaves without an image.
  get loading() {
    return this.tiles.get().some(({ url }) => !url)
  }

  private refuses() {
    if (this.locked()) this.note.set("Images cannot change while a message is being sent.")
    return this.locked()
  }

  private report(name: string, problem: string) {
    this.problems.push(name + " " + problem + ".")
    const more = this.problems.length - 1
    this.note.set(this.problems[0] + (more ? " " + more + " more skipped." : ""))
  }

  clearNote() {
    this.problems = []
    this.note.set("")
  }

  readonly add = (files: Iterable<File>) => {
    if (this.refuses()) return
    this.clearNote()
    for (const file of files) {
      if (!imageTypes.includes(file.type)) this.report(file.name, unsupported)
      else if (this.tiles.get().length >= maxImages) this.report(file.name, "is over the limit of " + maxImages + " images")
      else void this.load(file)
    }
    this.changed()
  }

  private async load(file: File) {
    const key = ++this.serial
    this.tiles.set([...this.tiles.get(), { key, name: file.name, url: null }])
    const opened = await this.open(file).catch(() => ({ problem: "could not be opened" }))
    // It was removed or cleared in the meantime.
    if (!this.tiles.get().some((tile) => tile.key === key)) return
    if ("url" in opened) this.tiles.set(this.tiles.get().map((tile) => (tile.key === key ? { ...tile, url: opened.url } : tile)))
    else {
      this.drop(key)
      this.report(file.name, opened.problem)
    }
    this.changed()
  }

  private drop(key: number) {
    this.tiles.set(this.tiles.get().filter((tile) => tile.key !== key))
  }

  readonly remove = (key: number) => {
    if (this.refuses()) return
    this.drop(key)
    this.clearNote()
    this.changed()
  }

  // Images of a message that the client never took.
  restore(urls: readonly string[]) {
    const tiles = this.tiles.get()
    if (tiles.length + urls.length > maxImages) {
      this.note.set("Reattach the previous images after removing other attachments.")
      return
    }
    this.tiles.set([...tiles, ...urls.map((url, i) => ({ key: ++this.serial, name: "Restored image " + (i + 1), url }))])
    this.changed()
  }

  clear() {
    this.tiles.set([])
    this.clearNote()
  }
}
