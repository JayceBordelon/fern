// Opens folders and files in Zed, or shows them in the file manager of a computer without it. The shell knows the folders.
import type { Bridge } from "../bridge/bridge"
import { mac } from "../lib/keys"
import { Store } from "./store"

export interface Place {
  // Without one, the Orchestrator.
  author?: string
  // Without one, the whole folder.
  path?: string
  line?: number | undefined
}

export class Editor {
  // What the buttons say.
  readonly label = new Store("Open in Zed")

  constructor(private readonly bridge: Bridge, private readonly run: () => string, private readonly error: (reason: unknown) => void) {}

  // Zed can come or go while the window is open.
  readonly check = async () => {
    const zed = await this.bridge.invoke("has_zed").catch(() => true)
    this.label.set(zed ? "Open in Zed" : mac ? "Show in Finder" : "Show in files")
  }

  readonly open = async (place: Place = {}) => {
    const run = this.run()
    await this.invoke(run, place, false).catch((reason) => {
      if (run === this.run()) this.error(reason)
    })
  }

  // The folder of a chat that has just begun. The user did not ask for it, so nobody hears of a failure.
  readonly begin = (run: string) => void this.invoke(run, {}, true).catch(() => {})

  private invoke(run: string, { author = "lead", path, line }: Place, quiet: boolean) {
    return this.bridge.invoke("open_in_zed", { run, author, path: path ?? null, line: line ?? null, quiet })
  }
}
