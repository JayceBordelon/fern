const graphemes = new Intl.Segmenter(undefined, {granularity: "grapheme"});
const catchUpMs = 160;
// One or two backticks at the start of the last line can still become the fence of a code block.
const undecided = /^[ \t]*`{1,2}$/;

// A delta can extend the last visible grapheme, even after the queue drained.
function prefix(text, tail, step, finish) {
  const input = tail + text;
  const end = finish ? input.length : tail.length + Math.min(step, text.length);
  const segments = graphemes.segment(input);
  const {index, segment} = segments.containing(end - 1);
  // Give a trailing joiner time to receive the rest of its emoji.
  if (!finish && segment.endsWith("\u200d") && index + segment.length === input.length) {
    return {length: Math.max(0, index - tail.length), tail: segments.containing(index - 1)?.segment};
  }
  return {length: index + segment.length - tail.length, tail: segment};
}

export class Stream {
  constructor({
    paint,
    reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    now = () => performance.now(),
    requestFrame = callback => requestAnimationFrame(callback),
    cancelFrame = id => cancelAnimationFrame(id),
  }) {
    this.paint = paint;
    this.reducedMotion = reducedMotion;
    this.now = now;
    this.requestFrame = requestFrame;
    this.cancelFrame = cancelFrame;
    this.visible = new Map();
    this.painted = new Map();
    this.tails = new Map();
    this.pending = new Map();
    this.frame = null;
  }

  append(id, delta) {
    if (!delta) return;
    const now = this.now();
    const row = this.pending.get(id) ?? {text: "", last: now, rate: 0};
    row.text += delta;
    row.until = now + catchUpMs;
    // A new deadline must not slow down text already in flight.
    row.rate = Math.max(row.rate, row.text.length / (row.until - row.last));
    this.pending.set(id, row);
    if (this.reducedMotion()) {
      this.#cancel();
      this.#advance(true);
    } else this.#schedule();
  }

  replace(id, fullText) {
    this.pending.delete(id);
    if (!this.pending.size) this.#cancel();
    this.#show(id, fullText, fullText, true);
  }

  // With `ended`, nothing can follow the text any more.
  flush(ended = false) {
    this.#cancel();
    this.#advance(true);
    if (ended) for (const [id, text] of this.visible) this.#paint(id, text);
  }

  // WebKit may suspend animation frames in a covered window.
  flushIfStalled() {
    if (this.frame !== null && this.now() - this.scheduledAt >= catchUpMs) this.flush();
  }

  clear() {
    this.#cancel();
    this.pending.clear();
    this.visible.clear();
    this.painted.clear();
    this.tails.clear();
  }

  #show(id, text, tail, whole = false) {
    this.visible.set(id, text);
    this.tails.set(id, tail);
    const line = text.lastIndexOf("\n") + 1;
    this.#paint(id, !whole && undecided.test(text.slice(line)) ? text.slice(0, line) : text);
  }

  #paint(id, text) {
    if ((this.painted.get(id) ?? "") === text) return;
    this.painted.set(id, text);
    this.paint(id, text);
  }

  #cancel() {
    if (this.frame !== null) this.cancelFrame(this.frame);
    this.frame = null;
  }

  #schedule() {
    if (this.frame !== null) return;
    this.scheduledAt = this.now();
    this.frame = this.requestFrame(() => this.#advance());
  }

  #advance(direct = this.reducedMotion()) {
    this.frame = null;
    const now = this.now();
    for (const [id, row] of this.pending) {
      // Wait for the low surrogate without polling for another delta.
      const text = row.text.replace(/[\ud800-\udbff]$/, "");
      if (!text) continue;
      const shown = this.visible.get(id) ?? "";
      const step = Math.max(shown ? 1 : 6, Math.ceil(row.rate * (now - row.last)));
      const next = prefix(text, this.tails.get(id) ?? "", step, direct || now >= row.until);
      row.last = now;
      row.text = row.text.slice(next.length);
      if (!row.text) this.pending.delete(id);
      else if (next.length < text.length) this.#schedule();
      if (next.length) this.#show(id, shown + text.slice(0, next.length), next.tail);
    }
  }
}
