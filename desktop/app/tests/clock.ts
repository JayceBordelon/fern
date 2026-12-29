import type { Timers } from "../src/lib/clock"

// Time that moves only when a test says so.
export function handClock() {
  let time = 0
  const due = new Map<symbol, { at: number; act: () => void }>()
  const timers: Timers = {
    now: () => time,
    later(ms, act) {
      const key = Symbol()
      due.set(key, { at: time + ms, act })
      return () => void due.delete(key)
    },
  }
  return {
    timers,
    due,
    pass(ms: number) {
      const end = time + ms
      for (;;) {
        const [next] = [...due].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)
        if (!next) break
        const [key, { at, act }] = next
        time = at
        due.delete(key)
        act()
      }
      time = end
    },
  }
}
