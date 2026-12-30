import { expect, test, vi } from "vitest"
import { Stream } from "../src/lib/stream"

function setup() {
  let time = 0, token = 0
  const frames = new Map<number, () => void>(), paints: [string, string][] = []
  const motion = { reduced: false }
  const stream = new Stream((id, text) => paints.push([id, text]), {
    now: () => time,
    requestFrame(callback) {
      expect(frames.size, "only one frame may be pending").toBe(0)
      frames.set(token, callback)
      return token++
    },
    cancelFrame: id => frames.delete(id),
    reducedMotion: () => motion.reduced,
  })
  function tick(ms = 16) {
    time += ms
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback()
  }
  return { stream, frames, paints, motion, tick }
}

test("A suspended webview still reveals pending text without duplicate frames", () => {
  let now = 0
  const paints: string[] = [], cancelled: number[] = []
  const stream = new Stream((_, text) => paints.push(text),
    { now: () => now, requestFrame: () => 7, cancelFrame: id => cancelled.push(id), reducedMotion: () => false })
  stream.append("answer","Checking 🧭")
  stream.flushIfStalled()
  expect(paints).toEqual([])
  now=250
  stream.flushIfStalled()
  stream.flushIfStalled()
  expect(paints).toEqual(["Checking 🧭"])
  expect(cancelled).toEqual([7])
})

test("A burst speeds up the reveal and preserves repeated deltas in order", () => {
  const {stream, frames, paints, tick} = setup()
  const start = "Here is the sequence: "
  stream.append("a", start)
  tick()
  const first = paints[0][1]
  expect(first.startsWith("Here") && first.length < start.length).toBe(true)

  for (let i = 0; i < 1000; i++) stream.append("a", "ha ")
  stream.append("a", "end")
  const full = start + "ha ".repeat(1000) + "end"
  tick()
  expect(paints.length).toBe(2)
  expect(paints[1][1].length > first.length * 2 && paints[1][1].length < full.length).toBe(true)
  for (const ms of [8, 37, 12, 58, 42, 32]) tick(ms)
  let last = ""
  for (const [id, text] of paints) {
    expect(id).toBe("a")
    expect(full.startsWith(text) && text.length > last.length).toBe(true)
    last = text
  }
  expect(last).toBe(full)
  expect(frames.size).toBe(0)
})

test("Each frame ends on a grapheme boundary, including across delta splits", () => {
  const {stream, frames, paints, tick} = setup()
  const clusters = ["start", "👩🏽‍💻", "e\u0301", "🇯🇵", "\r\n", "👨‍👩‍👧‍👦", "!"]
  const full = clusters.join("")
  for (const unit of full.split("")) stream.append("1", unit)
  for (let i = 0; i < 12; i++) tick()
  const prefixes = clusters.map((_, i) => clusters.slice(0, i + 1).join(""))
  expect(paints.length > 1).toBe(true)
  for (const [, text] of paints) expect(prefixes.includes(text)).toBe(true)
  expect(paints.at(-1)).toEqual(["1", full])
  expect(frames.size).toBe(0)
})

test("A trailing joiner waits for the rest of the emoji within the catch-up window", () => {
  const {stream, frames, paints, tick} = setup()
  stream.append("1", "Hi 👩‍")
  tick()
  expect(paints).toEqual([["1", "Hi "]])
  stream.append("1", "💻")
  tick()
  expect(paints.at(-1)).toEqual(["1", "Hi 👩‍💻"])
  stream.append("1", "\u200d")
  tick(220)
  expect(paints.at(-1)).toEqual(["1", "Hi 👩‍💻\u200d"])
  expect(frames.size).toBe(0)
})

test("An already painted emoji can grow across frames and a flush", () => {
  const {stream, frames, paints, tick} = setup()
  stream.append("1", "👩🏽👩‍")
  tick()
  stream.replace("1", "👩🏽")
  stream.append("1", "\u200d\ud83d")
  tick()
  expect(paints).toEqual([["1", "👩🏽"]])
  stream.append("1", "\udcbb + ")
  tick()
  expect(paints.at(-1)).toEqual(["1", "👩🏽‍💻"])
  stream.append("1", "\ud83c")
  stream.flush()
  expect(paints.at(-1)).toEqual(["1", "👩🏽‍💻 + "])
  expect(frames.size).toBe(0)
  stream.append("1", "\udf3f")
  stream.flush()
  expect(paints.at(-1)).toEqual(["1", "👩🏽‍💻 + 🧭"])
  expect(frames.size).toBe(0)
})

test("A steady trickle cannot postpone an earlier burst past its deadline", () => {
  const {stream, frames, paints, tick} = setup()
  const burst = "a".repeat(10000)
  stream.append("1", burst)
  for (let i = 0; i < 10; i++) {
    if (i) stream.append("1", ".")
    tick()
  }
  expect(paints.at(-1)?.[1].startsWith(burst)).toBe(true)
  tick(160)
  expect(paints.at(-1)).toEqual(["1", burst + ".".repeat(9)])
  expect(frames.size).toBe(0)
})

test("Long mixed streams keep grapheme work proportional to incoming text", () => {
  const {stream, frames, paints, tick} = setup()
  const segment = Intl.Segmenter.prototype.segment
  let units = 0
  const spy = vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementation(function (this: Intl.Segmenter, text) {
    units += text.length
    return segment.call(this, text)
  })
  const delta = "some ASCII words 👩🏽‍💻 e\u0301 東京 🇯🇵\r\n".repeat(3)
  for (let i = 0; i < 1000; i++) {
    stream.append("1", delta)
    tick()
  }
  tick(160)
  const full = delta.repeat(1000)
  expect(paints.at(-1)).toEqual(["1", full])
  expect(frames.size).toBe(0)
  // A delta can stay in the backlog for ten 16 ms frames, plus boundary context.
  spy.mockRestore()
  expect(units < 12 * full.length, "segmented " + units + " units for " + full.length).toBe(true)
})

test("A split surrogate pair never paints a lone half or keeps a frame running", () => {
  for (const reduced of [false, true]) {
    const {stream, frames, paints, motion, tick} = setup()
    motion.reduced = reduced
    stream.append("1", "\ud83c")
    tick()
    expect(paints).toEqual([])
    expect(frames.size).toBe(0)
    stream.append("1", "\udf3f")
    tick()
    expect(paints).toEqual([["1", "🧭"]])
    expect(frames.size).toBe(0)
  }
})

test("A snapshot supersedes queued text without disturbing another row", () => {
  const {stream, frames, paints, tick} = setup()
  stream.append("a", "draft ".repeat(30))
  stream.append("b", "other ".repeat(30))
  tick()
  expect(paints.map(([id]) => id)).toEqual(["a", "b"])
  stream.replace("a", "corrected")
  stream.replace("a", "corrected")
  tick(500)
  expect(paints.slice(2)).toEqual([["a", "corrected"], ["b", "other ".repeat(30)]])
  expect(frames.size).toBe(0)
  stream.append("a", "!")
  tick()
  expect(paints.at(-1)).toEqual(["a", "corrected!"])
  stream.append("a", "obsolete")
  stream.replace("a", "")
  expect(paints.at(-1)).toEqual(["a", ""])
  expect(frames.size).toBe(0)
})

test("Flush finishes each dirty row immediately and clear discards pending and visible text", () => {
  const {stream, frames, paints, tick} = setup()
  stream.append("1", "ready")
  stream.append("2", "next")
  stream.flush()
  stream.flush()
  expect(paints).toEqual([["1", "ready"], ["2", "next"]])
  expect(frames.size).toBe(0)
  stream.append("1", " discarded")
  stream.clear()
  expect(frames.size).toBe(0)
  tick()
  expect(paints.length).toBe(2)
  stream.append("1", "fresh")
  tick()
  expect(paints.at(-1)).toEqual(["1", "fresh"])
  expect(frames.size).toBe(0)
})

test("Backticks that may become a fence wait for the next character, and show if the reply ends with them", () => {
  const {stream, motion, paints} = setup()
  motion.reduced = true
  const shown = () => paints.at(-1)?.[1]
  const cases: [deltas: string[], wanted: string][] = [
    [["Run:\n", "`", "`"], "Run:\n"], [["Run:\n", "``", "`ts\n"], "Run:\n```ts\n"], [["```ts\na\n", "  ``"], "```ts\na\n"],
    [["\n", "`", "src`"], "\n`src`"], [["Use `"], "Use `"], [["a\n``", "b"], "a\n``b"],
  ]
  for (const [deltas, wanted] of cases) {
    stream.clear()
    for (const delta of deltas) stream.append("a", delta)
    expect(shown()).toBe(wanted)
    stream.flush()
    expect(shown()).toBe(wanted)
    stream.flush(true)
    expect(shown()).toBe(deltas.join(""))
  }
  stream.replace("b", "Done\n``")
  expect(paints.at(-1)).toEqual(["b", "Done\n``"])
})

test("Reduced motion drains a running reveal and paints new text synchronously", () => {
  const {stream, motion, frames, paints, tick} = setup()
  const text = "still streaming ".repeat(10)
  stream.append("1", text)
  tick()
  motion.reduced = true
  tick()
  expect(paints.at(-1)).toEqual(["1", text])
  stream.append("1", "!")
  expect(paints.at(-1)).toEqual(["1", text + "!"])
  expect(frames.size).toBe(0)
})
