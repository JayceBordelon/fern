import type { Readable } from "@app/state/store"

// The values of several stores as one. The list stays the same until a value in it changes.
export function all<T>(stores: readonly Readable<T>[]): Readable<readonly T[]> {
  let last: readonly T[] = []
  return {
    get: () => {
      const now = stores.map((store) => store.get())
      if (now.length !== last.length || now.some((value, i) => value !== last[i])) last = now
      return last
    },
    subscribe: (listener) => {
      const stops = stores.map((store) => store.subscribe(listener))
      return () => {
        for (const stop of stops) stop()
      }
    },
  }
}
