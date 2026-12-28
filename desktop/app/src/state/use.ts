import { useSyncExternalStore } from "react"
import type { Readable } from "./store"

// The value of a store. The component renders again when it changes, and for nothing else.
export const useStore = <T>(store: Readable<T>) => useSyncExternalStore(store.subscribe, store.get)
