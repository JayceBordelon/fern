// Settings that the daemon or the app keep, and what this window remembers about its looks.
import type { Bridge } from "../bridge/bridge"
import type { AgentFailures, Awake, DockIcon, Failure } from "../bridge/data"
import { pageTimers, type Timers } from "../lib/clock"
import { Store } from "./store"

export type Appearance = "system" | "light" | "dark"
const appearanceKey = "fern.appearance.v1"

function storedAppearance(): Appearance {
  // The old page stores the bare word.
  let mode: string | null = null
  try {
    mode = localStorage.getItem(appearanceKey)
  } catch { /* Dark without storage. */ }
  return mode === "light" || mode === "system" ? mode : "dark"
}

// The theme of the page: `data-appearance` on its root is always "light" or "dark".
export function followAppearance(root: HTMLElement, night = matchMedia("(prefers-color-scheme: dark)")) {
  const mode = new Store<Appearance>(storedAppearance())
  const show = () => {
    const choice = mode.get()
    root.dataset.appearance = choice !== "system" ? choice : night.matches ? "dark" : "light"
  }
  night.addEventListener("change", show)
  mode.subscribe(() => {
    show()
    try {
      localStorage.setItem(appearanceKey, mode.get())
    } catch { /* The choice still holds for this window. */ }
  })
  show()
  return mode
}

export interface Setting<T> {
  value: T | null
  // A change is on its way, or the daemon gave no answer to begin with.
  disabled: boolean
  problem: string
}

const unknown = { value: null, disabled: true, problem: "" }

export class Settings {
  // Whether the computer stays awake while agents work.
  readonly awake = new Store<Setting<Awake>>(unknown)
  // Whether the results of tasks are kept.
  readonly results = new Store<Setting<boolean>>(unknown)
  // The icon in the Dock. It has no value outside macOS.
  readonly dockIcon = new Store<Setting<DockIcon>>(unknown)
  readonly failures = new Store<{ rows: readonly Failure[]; problem: string }>({ rows: [], problem: "" })
  // What went wrong with the work of the agents. It is null until the daemon has counted.
  readonly agentFailures = new Store<{ counts: AgentFailures | null; problem: string }>({ counts: null, problem: "" })
  // Rosetta runs the Intel app on a Mac with Apple silicon.
  readonly translated = new Store({ shown: false, problem: "" })
  private latest = 0
  private open = false
  private stopTimer?: () => void

  constructor(private readonly bridge: Bridge, private readonly timers: Timers = pageTimers) {}

  // The daemon can change how the computer sleeps at any time, so Settings asks while it is open.
  setOpen(open: boolean) {
    this.open = open
    if (!open) return
    void this.setAwake()
    void this.setResults()
  }

  async setAwake(mode?: string) {
    this.stopTimer?.()
    const mine = ++this.latest
    let next: Setting<Awake>
    try {
      next = { value: await this.bridge.invoke("awake", { mode }), disabled: false, problem: "" }
    } catch (reason) {
      next = { value: this.awake.get().value, disabled: true, problem: String(reason) }
    }
    // A later question has a newer answer.
    if (mine !== this.latest) return
    if (JSON.stringify(next) !== JSON.stringify(this.awake.get())) this.awake.set(next)
    if (this.open) this.stopTimer = this.timers.later(2000, () => void (this.open && this.setAwake()))
  }

  // Turning it off deletes the results, so the screen asks first.
  async setResults(on?: boolean) {
    this.results.patch({ disabled: true })
    try {
      this.results.set({ value: (await this.bridge.invoke("results", { on })).on, disabled: false, problem: "" })
    } catch (reason) {
      this.results.patch({ disabled: on === undefined, problem: String(reason) })
    }
  }

  async setDockIcon(mode: DockIcon | null = null) {
    this.dockIcon.patch({ disabled: true, problem: "" })
    try {
      const value = await this.bridge.invoke("dock_icon", { mode })
      this.dockIcon.set({ value, disabled: value === null, problem: "" })
    } catch (reason) {
      this.dockIcon.patch({ disabled: this.dockIcon.get().value === null, problem: String(reason) })
    }
  }

  async loadFailures() {
    this.failures.set({ rows: [], problem: "" })
    try {
      const rows = await this.bridge.invoke("recent_failures")
      this.failures.set({ rows, problem: rows.length ? "" : "No desktop failures recorded." })
    } catch {
      this.failures.set({ rows: [], problem: "Could not load the local history." })
    }
  }

  readonly loadAgentFailures = async () => {
    this.agentFailures.set({ counts: null, problem: "" })
    try {
      this.agentFailures.set({ counts: await this.bridge.invoke("agent_failures"), problem: "" })
    } catch (reason) {
      this.agentFailures.set({ counts: null, problem: String(reason) })
    }
  }

  async checkTranslated() {
    this.translated.patch({ shown: await this.bridge.invoke("translated").catch(() => false) })
  }

  async downloadNative() {
    await this.bridge.invoke("download_native").catch((reason) => this.translated.patch({ problem: String(reason) }))
  }
}

export const awakeNote = ({ mode, state, note }: Awake) =>
  [state, note, mode === "closed" && "With the lid closed, keep it on a hard surface, not in a bag."].filter(Boolean).join("\n")

