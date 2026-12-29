// A client's own terminal in the window: sign-in, preferences and other commands of the command line. The screen
// brings the emulator, this keeps its session.
import type { Bridge } from "../bridge/bridge"
import type { Harness } from "../bridge/data"
import { Store } from "./store"

export interface TerminalState {
  title: string
  note: string
  // The process ended. Until then closing asks first.
  done: boolean
}

export class Terminal {
  readonly state = new Store<TerminalState | null>(null)
  // Set by the emulator.
  output: (bytes: Uint8Array) => void = () => {}
  private key = 0
  private inputs: Promise<unknown> = Promise.resolve()

  constructor(private readonly bridge: Bridge, private readonly error: (reason: unknown) => void) {}

  start() {
    return this.bridge.listen("console-event", (event) => {
      if (!this.state.get() || event.key !== this.key) return
      if (event.type === "output") this.output(Uint8Array.from(event.bytes))
      else this.state.patch({ done: true, note: event.code === 0 ? "Session ended" : "Session ended · " + (event.code ?? "disconnected") })
    })
  }

  private readonly report = (key: number) => (reason: unknown) => {
    if (key === this.key && this.state.get()?.done === false) this.state.patch({ note: String(reason) })
  }

  async open(title: string, options: { mode: string; workspace: string; driver: Harness; model: string; effort: string; cols: number; rows: number }) {
    if (this.state.get()) return
    const key = ++this.key
    this.inputs = Promise.resolve()
    this.state.set({ title, note: "Starting…", done: false })
    try {
      await this.bridge.invoke("console_open", { options: { key, ...options } })
    } catch (reason) {
      if (key === this.key) await this.close()
      this.error(reason)
      return
    }
    // It was closed while it opened.
    if (key !== this.key || !this.state.get()) return void (await this.bridge.invoke("console_close", { key }))
    if (!this.state.get()!.done) this.state.patch({ note: "Interactive session · " + options.workspace })
  }

  // Keys arrive in the order they were typed.
  input(data: string) {
    const { key } = this
    if (this.state.get()?.done === false) this.inputs = this.inputs.then(() => this.bridge.invoke("console_input", { key, data })).catch(this.report(key))
  }

  resize(cols: number, rows: number) {
    const { key } = this
    if (this.state.get()?.done === false) this.bridge.invoke("console_resize", { key, cols, rows }).catch(this.report(key))
  }

  async close() {
    if (!this.state.get()) return
    this.state.set(null)
    await this.bridge.invoke("console_close", { key: this.key }).catch(this.error)
  }
}
