import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import type { RefObject } from "react"
import type { Readable } from "@app/state/store"

// The width of an element, also while the window is resized.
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

// Says at which edge of a scrolling element more of its content lies, on the element around it.
export function useEdges(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const node = scroller.current!, around = node.parentElement!
    const look = () => {
      const { scrollTop, scrollHeight, clientHeight } = node
      around.toggleAttribute("data-above", scrollTop > 0)
      around.toggleAttribute("data-below", scrollTop + clientHeight < scrollHeight - 1)
    }
    const observer = new ResizeObserver(look)
    observer.observe(node)
    observer.observe(content.current!)
    node.addEventListener("scroll", look, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener("scroll", look)
    }
  }, [scroller, content])
}
