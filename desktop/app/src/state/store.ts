// One value that React and other code can watch. A store tells only its own listeners, so an event reaches
// exactly the components that show what it changed.
export interface Readable<T> {
  get(): T
  subscribe(listener: () => void): () => void
}

export class Store<T> implements Readable<T> {
  private readonly listeners = new Set<() => void>()

  constructor(private value: T) {}

  readonly get = () => this.value

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  set(value: T) {
    if (Object.is(value, this.value)) return
    this.value = value
    for (const listener of [...this.listeners]) listener()
  }

  // Changes some fields. Nobody hears about a patch that changes none.
  patch(fields: Partial<T>) {
    for (const key in fields) {
      if (Object.is(fields[key], this.value[key])) continue
      this.set({ ...this.value, ...fields })
      return
    }
  }
}

// Values that outlast the window, in the storage of the web view. Without storage they last as long as the
// window does.
export const saved = {
  read(key: string): unknown {
    try {
      return JSON.parse(localStorage.getItem(key)!)
    } catch {
      return null
    }
  },
  write(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch { /* The value still holds for this window. */ }
  },
}
