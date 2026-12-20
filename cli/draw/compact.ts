// The compact sidebar: the header with the context fill, the big gardener's scene under it, then a line for each
// subagent or worker. Plain layout, the scene's stepping and the row diff, so cli/tui.ts only wakes when a frame is
// due: the scene's next behavior or easing step, a friend's expiry, or the retention sweep.
import { FULL_MARK } from './badge'
import { progressOf } from './crew'
import { EASE_MS, FRAME_MS, GARDEN, act, drawGarden, easedTo, grownTo, heightOf, pruneTo, regrounded, sceneSize, seeded, wiltOf } from './garden'
import type { Garden, Shot, Size } from './garden'
import type { Lines, Segment } from './pane'
import { CREW, DIM, DONE_MARK, EMBER, SECONDARY, SPINNER, STILL_DOT, TEXT, TIP, WILT_MARK, WORDS, cellsOf, display, fit, paint } from './tokens'
import type { Tone } from './tokens'
import type { Card, Plan } from './types'
import { LINGER_MS } from '../view'

// The scene is this many rows down and at most this many cells across.
export const COMPACT_ROWS = 8
export const COMPACT_CAP = 26
// A cell of gutter either side of the scene and the header.
const GUTTER = 1

// The big gardener's scene, played on from frame to frame: behaviors in turn, the fern easing toward the driver's
// fill, and a pruning whenever the run reports one. It holds no timer: `wakeAt` says when it next has a frame due,
// and under reduced motion it never does.
export class Scene {
  garden: Garden = grownTo(GARDEN, 0)
  private shots: Shot[] = []
  private due = 0
  private eased = 0
  private size: Size | undefined
  private random = seeded(Date.now())
  private run: string | undefined
  private prunes = 0

  step(now: number, size: Size | undefined, run: string | undefined, prunes: number, prunedTo: number, percent: number) {
    if (run !== this.run) {
      this.run = run
      this.prunes = prunes
      this.garden = grownTo(this.garden, percent)
    }
    if (size !== undefined && (this.size === undefined || size.cells !== this.size.cells || size.rows !== this.size.rows)) {
      this.garden = regrounded(this.garden, size)
      this.shots = []
      this.due = now
    }
    this.size = size
    if (prunes > this.prunes) {
      this.prunes = prunes
      this.garden = display.isStill ? grownTo(this.garden, prunedTo) : pruneTo(this.garden, prunedTo)
      this.shots = []
      this.due = now
    }
    if (display.isStill || size === undefined) {
      this.garden = grownTo(this.garden, percent)
      return
    }
    // Resume where we left off after sleep instead of simulating missed hours.
    if (now - this.due > 1000) this.due = now
    while (now >= this.due) {
      if (this.shots.length === 0) this.shots = act(this.garden, size, this.random)
      const shot = this.shots.shift()!
      this.garden = shot.garden.prune === undefined ? { ...shot.garden, fern: { ...shot.garden.fern, tall: this.garden.fern.tall, wilt: this.garden.fern.wilt } } : shot.garden
      this.due += Math.max(FRAME_MS, shot.ms)
    }
    if (now - this.eased >= EASE_MS && this.garden.prune === undefined) {
      this.eased = now
      this.garden = easedTo(this.garden, percent)
    }
  }

  // When the scene next has a frame due: its next behavior, or the fern's next easing step while it is short of the
  // context window's fill. Undefined when it is still or has no room, so nothing is due for it.
  wakeAt(percent: number): number | undefined {
    if (display.isStill || this.size === undefined) return undefined
    const easing = this.garden.prune === undefined && (heightOf(percent) !== this.garden.fern.tall || wiltOf(percent) !== this.garden.fern.wilt)
    return easing ? Math.min(this.due, this.eased + EASE_MS) : this.due
  }
}

// The scene the sidebar draws `cells` wide and `rows` down with `friends` lines to show. It is as wide as the pane
// less a gutter each side, at most COMPACT_CAP, and gives way to the lines when they would have no room: one line
// for a friend, or two when there are more.
export function compactSize(cells: number, rows: number, friends: number): Size | undefined {
  if (rows - 1 - COMPACT_ROWS < Math.min(friends, 2)) return undefined
  return sceneSize(Math.min(COMPACT_CAP, cells - 2 * GUTTER), COMPACT_ROWS)
}

// The friends the sidebar shows: those still running and those finished within the linger time, oldest first.
export function liveOf(cards: readonly Card[], now: number): Card[] {
  return cards
    .filter(card => card.outcome === 'running' || card.finishedAt === undefined || now - card.finishedAt < LINGER_MS)
    .sort((a, b) => a.startTime - b.startTime || (a.id < b.id ? -1 : 1))
}

// When the first finished friend leaves the sidebar, or undefined when none has finished.
export function expiryAt(cards: readonly Card[]): number | undefined {
  const ends = cards.flatMap(card => (card.outcome === 'running' || card.finishedAt === undefined ? [] : [card.finishedAt + LINGER_MS]))
  return ends.length === 0 ? undefined : Math.min(...ends)
}

// A replay may be dated months ahead of the system clock. Bun treats an overflowing delay as 1 ms.
export function wakeDelay(now: number, due: number): number {
  return Math.min(0x7fffffff, Math.max(0, due - now))
}

export type Compact = {
  cards: readonly Card[]
  plans: Readonly<Record<string, Plan>>
  cells: number
  rows: number
  now: number
  garden: Garden
  isStill: boolean
  // The context window's fill in percent, or undefined while the harness reports none.
  percent?: number
  // What the bottom row says, if anything: a daemon note, or how far a replay has got.
  diag?: string | null
}

// The sidebar as exactly `rows` rows of segments: the header, the scene and a line for each friend, then the
// diagnostic line when there is one. Nothing in it moves by itself: a friend's mark is the same every frame.
export function compactLines(c: Compact): Lines {
  if (c.rows < 1) return []
  const live = liveOf(c.cards, c.now)
  const size = compactSize(c.cells, c.rows, live.length)
  const tiny = size === undefined && c.cells >= 4 && c.rows > 1 + live.length
  const body = c.rows - 1 - (size === undefined ? Number(tiny) : COMPACT_ROWS)
  const hasDiag = !!c.diag && body > Math.min(live.length, 1)
  const slots = body - (hasDiag ? 1 : 0)
  const out: Lines = [headerOf(c.percent, c.cells)]
  if (size !== undefined) out.push(...sceneOf(c, size, live.length === 0 ? WORDS.idle : ''))
  if (tiny) out.push([gap(Math.floor((c.cells - 2) / 2)), run(TIP, SECONDARY)])
  out.push(...friendsOf(live, slots, c))
  while (out.length < c.rows - (hasDiag ? 1 : 0)) out.push([])
  if (hasDiag) out.push([{ text: fit(` ${c.diag}`.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), c.cells), color: paint(DIM) }])
  return out.slice(0, c.rows)
}

// The name at the left and the context window's fill at the right, `--` while the harness reports none.
function headerOf(percent: number | undefined, cells: number): Segment[] {
  const left = [gap(GUTTER), run('fern', TEXT)]
  const fill = percent === undefined ? run('--', DIM) : run(`${Math.round(percent)}%`, SECONDARY)
  for (const right of [[fill, run(' context', DIM)], [fill]]) {
    const room = cells - GUTTER - width(left) - width(right)
    if (room >= 1) return [...left, gap(room), ...right, gap(GUTTER)]
  }
  return left
}

// The big gardener's scene, centered in the sidebar, with its caption on the bottom row.
function sceneOf(c: Compact, size: Size, caption: string): Lines {
  return drawGarden(c.garden, size, caption).map(line => [gap(Math.floor((c.cells - size.cells) / 2)), ...line.map(([text, tone]): Segment => (tone === undefined ? { text } : run(text, tone)))])
}

// A line for each friend in `slots` rows. When they do not all fit, the ones that matter most stay: failures and
// full access first, then running ones, then finished ones, each kind in start order. The rest are counted last.
function friendsOf(live: readonly Card[], slots: number, c: Compact): Lines {
  if (slots < 1 || live.length === 0) return []
  const keep = live.length <= slots ? live.length : Math.max(1, slots - 1)
  const kept = new Set(
    live
      .map((card, i) => ({ i, rank: rankOf(card) }))
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
      .slice(0, keep)
      .map(one => one.i),
  )
  const lines: Lines = live.flatMap((card, i) => (kept.has(i) ? [friendLine(card, c.plans[card.id], i, c)] : []))
  if (keep < live.length && keep < slots) {
    const hidden = live.filter((_, i) => !kept.has(i))
    const failed = hidden.some(card => card.outcome === 'failed')
    const full = hidden.some(card => card.badge?.full)
    const warning = (failed ? WILT_MARK + ' ' : '') + (full ? FULL_MARK + ' ' : '')
    lines.push([run(warning + '+' + hidden.length + ' more', warning ? EMBER : DIM)])
  }
  return lines
}

function rankOf(card: Card) {
  if (card.outcome === 'failed' || card.badge?.full) return 0
  return card.outcome === 'running' ? 1 : 2
}

// One friend: its mark, its title in its color, and at the right its count of milestones, or `wilted` when it
// failed, then `! full` for a worker with full access, which is never cut. The title gives way first.
function friendLine(card: Card, plan: Plan | undefined, i: number, c: Compact): Segment[] {
  const tone = CREW[(card.color ?? i) % CREW.length]!
  const { reached, total } = progressOf(card, plan)
  const tails: Segment[][] = []
  if (card.outcome === 'failed') tails.push([run(WORDS.failed, EMBER)])
  else if (total > 0 && card.outcome === 'running') {
    const fraction = `${reached}/${total}`
    const reserved = card.badge?.full ? FULL_MARK.length + 1 : 0
    if (cellsOf(card.description) + 3 + fraction.length + reserved <= c.cells) tails.push([run(fraction, tone)])
  }
  if (card.badge?.full) tails.push([run(FULL_MARK, EMBER)])
  const right = tails.flatMap((part, k) => (k === 0 ? part : [gap(1), ...part]))
  const rightCells = width(right)
  if (card.badge?.full && c.cells < rightCells + 3) return [run(FULL_MARK, EMBER)]
  const title = fit(card.description.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), c.cells - 2 - (rightCells > 0 ? rightCells + 1 : 0))
  const used = 2 + cellsOf(title) + rightCells
  const mark = card.outcome === 'failed' ? run(WILT_MARK, DIM) : card.outcome === 'done' ? run(DONE_MARK, tone) : run(c.isStill ? STILL_DOT : SPINNER[2]!, tone)
  return [mark, gap(1), run(title, tone), gap(c.cells - used), ...right]
}

// The ANSI that moves the drawn screen to the next one: each row that changed, written where it goes, and any row
// the frame no longer has cleared, so nothing stale is left below it.
export function diffRows(drawn: readonly string[], next: readonly string[]): string {
  let out = ''
  next.forEach((line, r) => {
    if (drawn[r] !== line) out += `\x1b[${r + 1};1H${line}`
  })
  for (let r = next.length; r < drawn.length; r++) out += `\x1b[${r + 1};1H\x1b[2K`
  return out
}

function run(text: string, tone: Tone): Segment {
  return { text, color: paint(tone) }
}

function gap(cells: number): Segment {
  return { text: ' '.repeat(Math.max(0, cells)) }
}

function width(line: readonly Segment[]) {
  return line.reduce((sum, one) => sum + cellsOf(one.text), 0)
}
