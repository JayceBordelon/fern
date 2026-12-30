// Runs scripts. A script is a generator that says what it waits for: some time, or until something is true.
import type { Timers } from "@app/lib/clock"

export type Step = number | (() => boolean)
export type Script<Result = void> = Generator<Step, Result, void>

interface Wait {
  ready: () => boolean
  go: () => void
}

export class Stage {
  private readonly waits = new Set<Wait>()
  private closed = false

  constructor(private readonly timers: Timers) {}

  // Starts a script. What comes back stops it.
  play(script: Script<unknown>) {
    let cancel: (() => void) | undefined, over = false
    const go = () => {
      if (this.closed) return
      const { value, done } = script.next()
      if (done || over || this.closed) return
      if (typeof value === "number") {
        cancel = this.timers.later(value, () => {
          go()
          this.look()
        })
        return
      }
      const wait = { ready: value, go }
      this.waits.add(wait)
      cancel = () => void this.waits.delete(wait)
    }
    go()
    this.look()
    return () => {
      over = true
      cancel?.()
    }
  }

  // Something changed, so everybody whose wait is over goes on.
  look() {
    for (;;) {
      const wait = [...this.waits].find(({ ready }) => ready())
      if (!wait) return
      this.waits.delete(wait)
      wait.go()
    }
  }

  // Nobody goes on after this.
  close() {
    this.closed = true
    this.waits.clear()
  }
}
