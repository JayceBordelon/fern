import { useEffect, useState, useSyncExternalStore, type RefObject } from "react"
import type { Readable } from "@app/state/store"

// Which lines of a scrolling element show, if each has this height: the number of the first one, and of the one after the last.
export function useLines(scroller: RefObject<HTMLElement | null>, height: number) {
  const [lines, setLines] = useState<readonly [first: number, end: number]>([0, Infinity])
  useEffect(() => {
    const node = scroller.current
    if (!node) return
    const look = () => setLines((before) => {
      const first = Math.ceil(node.scrollTop / height), end = Math.floor((node.scrollTop + node.clientHeight) / height)
      return first === before[0] && end === before[1] ? before : [first, end]
    })
    const observer = new ResizeObserver(look)
    observer.observe(node)
    node.addEventListener("scroll", look, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener("scroll", look)
    }
  }, [scroller, height])
  return lines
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
