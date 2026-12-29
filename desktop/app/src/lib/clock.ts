// Time as the logic sees it. Tests hand in their own.
export interface Timers {
  now(): number
  // Runs `act` once after that many milliseconds, unless what comes back is called before.
  later(ms: number, act: () => void): () => void
}

export const pageTimers: Timers = {
  now: () => performance.now(),
  later(ms, act) {
    const timer = setTimeout(act, ms)
    return () => clearTimeout(timer)
  },
}
