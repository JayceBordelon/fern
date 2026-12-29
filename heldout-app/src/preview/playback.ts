// The time of the scripted session. It can stand still, run at half speed and jump ahead. Everything that belongs to
// the session takes its time from here: the texts that stream in, the messages between agents and the script itself.
import type { Clock } from "@app/lib/stream"
import type { Timers } from "@app/lib/clock"
import { Store } from "@app/state/store"

const reduced = matchMedia("(prefers-reduced-motion: reduce)")
// A page in the background gets no frames. It goes on where it was, not where it would be by now.
const longest = 100
const quarter = 250

export class Playback implements Timers {
  readonly playing = new Store(true)
  readonly slow = new Store(false)
  // The time, but only every quarter of a second, for everything that shows how long something takes.
  readonly beat = new Store(0)
  readonly clock: Clock = {
    now: () => this.time,
    requestFrame: (act) => {
      this.frames.set(++this.serial, act)
      return this.serial
    },
    cancelFrame: (id) => void this.frames.delete(id),
    reducedMotion: () => reduced.matches || this.jumping,
  }

  // Sessions of other chats. They move along once their chat has been opened, so each one waits in its first state.
  private readonly parts: Playback[] = []
  private time = 0
  private serial = 0
  private jumping = false
  private due = new Map<number, { at: number; act: () => void }>()
  private frames = new Map<number, () => void>()

  readonly now = () => this.time

  later(ms: number, act: () => void) {
    const id = ++this.serial
    this.due.set(id, { at: this.time + ms, act })
    return () => void this.due.delete(id)
  }

  part() {
    const part = new Playback()
    part.playing.set(false)
    this.parts.push(part)
    return part
  }

  // Runs until the returned function is called.
  start() {
    let last = performance.now(), frame = 0
    const loop = (at: number) => {
      const passed = Math.min(longest, Math.max(0, at - last))
      last = at
      if (this.playing.get()) for (const session of [this, ...this.parts]) if (session.playing.get()) session.pass(passed / (this.slow.get() ? 2 : 1))
      frame = requestAnimationFrame(loop)
    }
    frame = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(frame)
  }

  // Everything up to then happens at once and without motion.
  jump(ms: number) {
    this.jumping = true
    this.pass(ms)
    this.jumping = false
  }

  // As far as it takes until something is true.
  seek(ready: () => boolean) {
    for (let steps = 0; !ready() && steps < 2000; steps++) this.jump(100)
  }

  private pass(ms: number) {
    const end = this.time + ms
    for (;;) {
      let next: [id: number, at: number, act: () => void] | undefined
      for (const [id, { at, act }] of this.due) if (at <= end && (!next || at < next[1])) next = [id, at, act]
      if (!next) break
      const [id, at, act] = next
      this.due.delete(id)
      this.time = at
      act()
    }
    this.time = end
    const frames = [...this.frames.values()]
    this.frames.clear()
    for (const act of frames) act()
    this.beat.set(end - (end % quarter))
  }
}
