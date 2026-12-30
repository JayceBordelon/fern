// Keeps the newest text of a scrolling element in view until the reader scrolls up, and keeps what they look at
// in place from then on. Only the reader ends following. Layout moves a page too, and WebKit can go back to a
// position that the page has already left.
import { flushSync } from "react-dom"
import type { Conversation } from "./conversation"
import { Store } from "./store"

// How long drawing older turns may take from one frame, and how many screens of them are ready above.
const sliceMs = 8, ahead = 3
// How long after a key or a turn of the wheel the page can still move because of it.
const gestureMs = 500
// Closer to the end than this follows.
const near = 56

export class Follower {
  readonly following = new Store(true)

  private acting: ReturnType<typeof setTimeout> | null = null
  private later: ReturnType<typeof setTimeout> | undefined
  private drawing = 0
  private pulling = false
  private held = false
  // The last scroll of the reader went up.
  private raised = false
  private focused: EventTarget | null = null
  private selected: unknown[] = []
  // Where this put the page, where the reader wants it, and the positions that older turns have moved.
  private placed = 0
  private at = 0
  private left = new Set<number>()

  constructor(private readonly log: HTMLElement, private readonly content: HTMLElement, private readonly conversation: Conversation) {}

  // Listens until the returned function is called.
  attach() {
    const { log, content, conversation } = this, gone = new AbortController(), act = () => this.act()
    const on = <Type extends keyof DocumentEventMap>(node: HTMLElement | Document, type: Type, run: (event: DocumentEventMap[Type]) => void) =>
      node.addEventListener(type, run as EventListener, { passive: true, signal: gone.signal })
    on(log, "scroll", () => this.scrolled())
    on(log, "wheel", ({ deltaX, deltaY }) => {
      if (!this.sticky || (deltaY < 0 && -deltaY > Math.abs(deltaX))) act()
    })
    on(log, "touchmove", act)
    on(document, "keydown", ({ key, target }) => {
      if (key === "Tab" || log.contains(target as Node)) act()
    })
    // A screen reader moves the focus without a key. The page scrolls in the same frame.
    on(log, "focusin", ({ target }) => {
      this.focused = target
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (this.focused === target) this.focused = null
      }))
    })
    // Only the scroll bar and the margins belong to the log itself.
    on(log, "pointerdown", ({ target }) => {
      this.held = target === log
    })
    on(document, "pointerup", () => {
      if (!this.held) return
      this.held = false
      act()
    })
    // The release of a scroll bar does not reach every page.
    on(document, "pointermove", ({ buttons }) => {
      if (!buttons) this.held = false
    })
    on(document, "selectionchange", () => this.select())
    on(content, "click", ({ target }) => {
      if (!(target as Element).closest("[aria-expanded]")) return
      this.sticky = false
      requestAnimationFrame(() => this.settle())
    })
    const observer = new ResizeObserver(() => {
      this.scroll()
      // Shorter content pushed the reader up. They go back as soon as there is room again.
      if (!this.sticky && !this.user() && log.scrollTop < this.at) {
        log.scrollTop = this.at
        this.placed = log.scrollTop
      }
    })
    observer.observe(log)
    observer.observe(content)
    // A covered window may not hear of its layout, but it keeps its timers.
    const beat = () => this.scroll()
    conversation.beats.add(beat)
    let asked = false
    const stop = [conversation.opened.subscribe(() => this.reset()), conversation.older.subscribe(() => {
      const now = conversation.older.get(), failed = asked && !now.asked && !now.waiting
      asked = now.asked
      // The next scroll asks again. While turns are drawn, the page is not at its new place yet.
      if (!failed && !this.pulling) this.reach()
    })]
    this.reach()
    return () => {
      gone.abort()
      observer.disconnect()
      conversation.beats.delete(beat)
      for (const act of stop) act()
      cancelAnimationFrame(this.drawing)
      this.drawing = 0
      clearTimeout(this.later)
    }
  }

  private get sticky() {
    return this.following.get()
  }

  private set sticky(following) {
    this.following.set(following)
  }

  // Another conversation starts at its end.
  private reset() {
    clearTimeout(this.acting ?? undefined)
    this.acting = null
    this.held = this.raised = false
    this.focused = null
    this.left.clear()
    this.sticky = true
  }

  // The reader asked for the newest text.
  readonly follow = () => {
    this.reset()
    this.scroll()
  }

  private scrolled() {
    const { scrollTop } = this.log, user = this.user() || !!this.focused, up = scrollTop < this.placed
    if (scrollTop === this.placed) return
    if (this.sticky && !(user && up)) this.scroll()
    else if (!user && this.left.has(scrollTop)) this.place(this.at)
    // Shorter content pushed the reader to the end. The observer puts them back.
    else if (!user && up && this.below() < 1) this.placed = scrollTop
    else {
      this.settle()
      this.raised = up && this.below() >= 1
      this.reach()
    }
  }

  // Find in page and a selection dragged past the edge scroll without any other event. The scroll can arrive
  // before `selectionchange`.
  private select() {
    const now = getSelection()
    const ends = [now?.anchorNode, now?.anchorOffset, now?.focusNode, now?.focusOffset]
    if (ends.every((end, i) => end === this.selected[i])) return
    this.selected = ends
    if (now && !now.isCollapsed && this.log.contains(now.anchorNode)) this.act()
  }

  // A stalled page reports the scroll late, but always before the callbacks of the next frame.
  private act() {
    clearTimeout(this.acting ?? undefined)
    const mine = (this.acting = setTimeout(() => requestAnimationFrame(() => {
      if (this.acting === mine) this.acting = null
    }), gestureMs))
  }

  private user() {
    this.select()
    return this.held || !!this.acting
  }

  // New text must not pull against someone who is scrolling up.
  private pulls() {
    return this.sticky && !(this.user() && (this.raised || this.log.scrollTop < this.placed))
  }

  private below() {
    return this.log.scrollHeight - this.log.clientHeight - this.log.scrollTop
  }

  private place(top: number) {
    this.log.scrollTop = top
    this.placed = this.at = this.log.scrollTop
    this.raised = false
  }

  // The reader stays here, or follows if this is the end.
  private settle() {
    this.placed = this.at = this.log.scrollTop
    this.left.clear()
    this.sticky = this.below() < near
  }

  scroll() {
    clearTimeout(this.later)
    if (!this.sticky) return
    // Whoever stops within reach of the end is followed again, also when no more text comes.
    if (this.pulls()) this.place(this.log.scrollHeight)
    else this.later = setTimeout(() => this.scroll(), gestureMs)
  }

  // Draws older turns before the reader gets to the top, a slice per frame, and asks for more. The first frame
  // fills the screen.
  private reach() {
    const { log, content, conversation } = this, { waiting, more, asked } = conversation.older.get()
    if (!waiting) {
      if (more && !asked && log.scrollTop < log.clientHeight * ahead) void conversation.askOlder()
      return
    }
    this.drawing ||= requestAnimationFrame(() => {
      this.drawing = 0
      const end = performance.now() + sliceMs
      do this.pull(end)
      while (conversation.older.get().waiting && content.offsetHeight < log.clientHeight)
      this.reach()
    })
  }

  private pull(end: number) {
    const { log, conversation } = this, below = log.scrollHeight - log.scrollTop, before = conversation.past.get()
    let first = true
    this.pulling = true
    flushSync(() => conversation.reveal(() => {
      const go = first || performance.now() < end
      first = false
      return go
    }))
    this.pulling = false
    if (conversation.past.get() === before) return
    // What the reader looks at stays where it is.
    if (this.pulls()) return this.scroll()
    this.left.add(log.scrollTop)
    this.place(log.scrollHeight - below)
  }
}
