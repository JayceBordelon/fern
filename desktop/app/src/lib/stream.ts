// Text of a running reply, revealed at an even pace. It says only which text is visible now.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
export const catchUpMs = 160
// One or two backticks at the start of the last line can still become the fence of a code block.
const undecided = /^[ \t]*`{1,2}$/

// A delta can extend the last visible grapheme, even after the queue drained.
function prefix(text: string, tail: string, step: number, finish: boolean) {
  const input = tail + text
  const end = finish ? input.length : tail.length + Math.min(step, text.length)
  const segments = graphemes.segment(input)
  const { index, segment } = segments.containing(end - 1)!
  // Give a trailing joiner time to receive the rest of its emoji.
  if (!finish && segment.endsWith("\u200d") && index + segment.length === input.length) {
    return { length: Math.max(0, index - tail.length), tail: segments.containing(index - 1)?.segment ?? "" }
  }
  return { length: index + segment.length - tail.length, tail: segment }
}

export interface Clock {
  now(): number
  requestFrame(callback: () => void): number
  cancelFrame(id: number): void
  reducedMotion(): boolean
}
export const pageClock: Clock = {
  now: () => performance.now(),
  requestFrame: callback => requestAnimationFrame(callback),
  cancelFrame: id => cancelAnimationFrame(id),
  reducedMotion: () => matchMedia("(prefers-reduced-motion: reduce)").matches,
}

interface Queued { text: string, last: number, until: number, rate: number }

export class Stream {
  #visible = new Map<string, string>()
  #painted = new Map<string, string>()
  #tails = new Map<string, string>()
  #pending = new Map<string, Queued>()
  #frame: number | null = null
  #scheduledAt = 0

  constructor(private readonly paint: (id: string, text: string) => void, private readonly clock: Clock = pageClock) {}

  append(id: string, delta: string) {
    if (!delta) return
    const now = this.clock.now()
    const row = this.#pending.get(id) ?? { text: "", last: now, until: now, rate: 0 }
    row.text += delta
    row.until = now + catchUpMs
    // A new deadline must not slow down text already in flight.
    row.rate = Math.max(row.rate, row.text.length / (row.until - row.last))
    this.#pending.set(id, row)
    if (this.clock.reducedMotion()) {
      this.#cancel()
      this.#advance(true)
    } else this.#schedule()
  }

  replace(id: string, text: string) {
    this.#pending.delete(id)
    if (!this.#pending.size) this.#cancel()
    this.#show(id, text, text, true)
  }

  // With `ended`, nothing can follow the text any more.
  flush(ended = false) {
    this.#cancel()
    this.#advance(true)
    if (ended) for (const [id, text] of this.#visible) this.#paint(id, text)
  }

  // WebKit may suspend animation frames in a covered window.
  flushIfStalled() {
    if (this.#frame !== null && this.clock.now() - this.#scheduledAt >= catchUpMs) this.flush()
  }

  clear() {
    this.#cancel()
    this.#pending.clear()
    this.#visible.clear()
    this.#painted.clear()
    this.#tails.clear()
  }

  #show(id: string, text: string, tail: string, whole = false) {
    this.#visible.set(id, text)
    this.#tails.set(id, tail)
    const line = text.lastIndexOf("\n") + 1
    this.#paint(id, !whole && undecided.test(text.slice(line)) ? text.slice(0, line) : text)
  }

  #paint(id: string, text: string) {
    if ((this.#painted.get(id) ?? "") === text) return
    this.#painted.set(id, text)
    this.paint(id, text)
  }

  #cancel() {
    if (this.#frame !== null) this.clock.cancelFrame(this.#frame)
    this.#frame = null
  }

  #schedule() {
    if (this.#frame !== null) return
    this.#scheduledAt = this.clock.now()
    this.#frame = this.clock.requestFrame(() => this.#advance())
  }

  #advance(direct = this.clock.reducedMotion()) {
    this.#frame = null
    const now = this.clock.now()
    for (const [id, row] of this.#pending) {
      // Wait for the low surrogate without polling for another delta.
      const text = row.text.replace(/[\ud800-\udbff]$/, "")
      if (!text) continue
      const shown = this.#visible.get(id) ?? ""
      const step = Math.max(shown ? 1 : 6, Math.ceil(row.rate * (now - row.last)))
      const next = prefix(text, this.#tails.get(id) ?? "", step, direct || now >= row.until)
      row.last = now
      row.text = row.text.slice(next.length)
      if (!row.text) this.#pending.delete(id)
      else if (next.length < text.length) this.#schedule()
      if (next.length) this.#show(id, shown + text.slice(0, next.length), next.tail)
    }
  }
}
