import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import type { RefObject } from "react"
import { Stream } from "@app/lib/stream"
import type { Readable } from "@app/state/store"
import type { AgentRow } from "../state/agents"
import type { Time } from "../state/chat"

// The width of an element, also while the window or a panel is resized.
export function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const node = ref.current!, measure = () => setWidth(node.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref])
  return width
}

// A text about the time. The component renders again only when the text is another one.
export const useTime = (beat: Readable<number>, text: () => string) => useSyncExternalStore(beat.subscribe, text)

export function useElapsed({ startedAt, endedAt }: Pick<AgentRow, "startedAt" | "endedAt">, time: Time, words: (ms: number) => string) {
  return useTime(time.beat, () => (startedAt === null ? "" : words((endedAt ?? time.now()) - startedAt)))
}

// A new text streams in at the pace of a reply. The first one is there at once.
export function useStreamed(text: string, time: Time) {
  const [shown, setShown] = useState(text), stream = useRef<Stream>(null), latest = useRef(text)
  useEffect(() => {
    const own = (stream.current = new Stream((_, part) => setShown(part), time.clock))
    return () => own.clear()
  }, [time])
  useEffect(() => {
    if (latest.current === text) return
    latest.current = text
    stream.current!.clear()
    setShown("")
    stream.current!.append("text", text)
  }, [text])
  return shown
}

// The values of several stores. The list of stores has to stay the same array while nothing in it changes.
export function useAll<T>(stores: readonly Readable<T>[]): readonly T[] {
  const last = useRef<readonly T[]>([])
  const subscribe = useCallback((act: () => void) => {
    const stops = stores.map((store) => store.subscribe(act))
    return () => stops.forEach((stop) => stop())
  }, [stores])
  return useSyncExternalStore(subscribe, () => {
    const now = stores.map((store) => store.get()), { current } = last
    return now.length === current.length && now.every((value, i) => value === current[i]) ? current : (last.current = now)
  })
}

// Keeps the end of a scrolling element in view until the reader scrolls up.
export function useNewest(log: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const node = log.current!
    let follows = true
    const scrolled = () => {
      follows = node.scrollHeight - node.clientHeight - node.scrollTop < 40
    }
    const observer = new ResizeObserver(() => {
      if (follows) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    observer.observe(content.current!)
    node.addEventListener("scroll", scrolled, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener("scroll", scrolled)
    }
  }, [log, content])
}
