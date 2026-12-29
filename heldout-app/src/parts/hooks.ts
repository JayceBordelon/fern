import { useCallback, useEffect, useState, useSyncExternalStore, type RefObject } from "react"
import type { Readable } from "@app/state/store"

// The height of an element, also while it changes, and the ref for that element.
export function useHeight() {
  const [height, setHeight] = useState(0)
  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return
    const measure = () => setHeight(node.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return [height, ref] as const
}

// A part of what a store holds. The component renders again only when this part is another one, which takes a plain value.
export function useValue<T, Part extends string | number | boolean>(store: Readable<T>, read: (value: T) => Part) {
  // oxlint-disable-next-line typescript/unbound-method -- Readable declares methods, but every store binds them.
  return useSyncExternalStore(store.subscribe, () => read(store.get()))
}

// Says at which edge of a scrolling element more of its content lies, on the element around it.
export function useEdges(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const node = scroller.current, around = node?.parentElement
    if (!node || !around || !content.current) return
    const look = () => {
      const { scrollTop, scrollHeight, clientHeight } = node
      around.toggleAttribute("data-above", scrollTop > 0)
      around.toggleAttribute("data-below", scrollTop + clientHeight < scrollHeight - 1)
    }
    const observer = new ResizeObserver(look)
    observer.observe(node)
    observer.observe(content.current)
    node.addEventListener("scroll", look, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener("scroll", look)
    }
  }, [scroller, content])
}

// Text only moves up, to make room for something new. When what stands below it gets smaller, it stays where it is, and what
// comes next fills the room.
export function useSteady(content: RefObject<HTMLElement | null>, below: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const text = content.current, foot = below.current
    if (!text || !foot) return
    let height = text.offsetHeight, taken = foot.offsetHeight
    const observer = new ResizeObserver(() => {
      const more = foot.offsetHeight - taken
      if (more) text.style.minHeight = height - more + "px"
      // The room is filled.
      if (text.offsetHeight > height - more) text.style.minHeight = ""
      height = text.offsetHeight
      taken += more
    })
    observer.observe(text)
    observer.observe(foot)
    return () => {
      observer.disconnect()
      text.style.minHeight = ""
    }
  }, [content, below])
}
