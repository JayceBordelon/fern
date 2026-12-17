// The crew: while subagents run, the big gardener has friends in the garden, one for each, every one in its own
// color. Each friend grows a small fern in a bed under the big one, its fern filling out as its agent reaches its
// milestones, and says what it is on in a line over its plot. Now and then it walks over to tend a neighbour's
// fern or goes round its own, and a friend under the big gardener looks up and waves as it passes. A finished
// friend stretches and waves, then walks off. A wilted one sits a while by its drooping fern and walks off quietly.
// Everything here follows from the board and the clock alone, with no engine calls and nothing kept between frames,
// so a test can draw any moment of it.
import { CREW, WORDS } from './tokens'
import type { Card, Plan } from '../types'
import { SCENE, sceneSize } from './garden'
import type { Arms, Gardener, Legs, Size } from './garden'

// At most this many friends are drawn at once, the rest are counted in a `+n` on the bottom row.
export const CREW_MAX = CREW.length
// A crew frame: a walking friend steps one dot, four steps a second, half the big gardener's pace.
export const CREW_MS = 250
const LEAVE_STEP = 2
// How the day goes: in each slot a friend may make one trip, out and back, holding a while where it went.
const SLOT_MS = 24_000
const HOLD_MS = 4000
const VISIT_CHANCE = 0.24
const ROUND_CHANCE = 0.18
// At home it changes what it is doing every few seconds and blinks now and then.
const FIDGET_MS = 3000
const BLINK_EVERY_MS = 4500
// Glad a moment when its agent reaches a milestone.
const CHEER_MS = 2500
// The finish: a stretch and a wave (or for a wilt, a quiet sit), a beat, then it walks off the nearer edge.
const MOMENT_MS = 2500
const BEAT_MS = 1500
// With no milestones the fern grows with time, easing toward this share and never reaching full.
const EASE_MS = 4 * 60_000
const EASE_TOP = 0.85
// A line over a plot worth having. Below this the beds take more rows, if the pane has them, for wider plots,
// so long as the garden keeps this share of the body.
const LABEL_GOOD = 18
const MAIN_SHARE = 0.4
// How close, in dots, the big gardener passes over a friend for it to look up.
const NEAR = 4

// A friend's size: `mini` beside the big gardener, `tiny` beside the small one. In dots its width and height, its
// fern's height and its reach either side of the crown. In cells the rows a bed of them takes, its line included,
// and the least plot one needs.
export type Build = 'mini' | 'tiny'
export const BUILDS: Readonly<Record<Build, { w: number; tall: number; fern: number; reach: number; bedRows: number; plot: number }>> = {
  mini: { w: 10, tall: 12, fern: 11, reach: 7, bedRows: 5, plot: 14 },
  tiny: { w: 4, tall: 4, fern: 7, reach: 4, bedRows: 4, plot: 8 },
}

export type MateState = 'working' | 'waiting' | 'done' | 'failed'
// A friend as drawn: its color, where its agent stands, how grown its fern is (0 to 1) and what it says.
export type Mate = { id: string; color: number; state: MateState; progress: number; label: string; finishedAt?: number; grewAt?: number }

// A plot, in scene dots: its left edge and width, its fern's crown, where its friend stands (left edge, facing the
// fern) and the spot just left of its fern where a visitor stands. Its line: the row, the first cell, how many
// cells it may take and the cell it centers on.
export type Slot = { bed: number; x: number; w: number; fern: number; home: number; spot: number; label: { row: number; from: number; cells: number; center: number } }
// A bed: its line's row and the dot row of its ground.
export type Bed = { row: number; ground: number }
// The whole scene: the big gardener's garden on top (none when there is no room for it), then the beds.
export type CrewPlan = { build: Build; cells: number; rows: number; main?: Size; beds: Bed[]; slots: Slot[]; more: number }
// What garden.ts draws.
export type Crew = { plan: CrewPlan; mates: readonly Mate[]; poses: ReadonlyArray<Gardener | undefined> }

// How long a finished friend stays in the scene: its moment, a beat and its walk off the nearer edge, from as far in
// as a friend can stand.
export function leaveMs(cells: number) {
  return MOMENT_MS + BEAT_MS + Math.ceil((cells + BUILDS.mini.w) / LEAVE_STEP) * CREW_MS
}

// How grown a friend's fern is: the share of milestones reached, else time easing toward EASE_TOP. Done is full.
export function progressOf(card: Card, plan: Plan | undefined, now: number) {
  if (card.outcome === 'done') return 1
  if (plan !== undefined && plan.names.length > 0) return plan.reached.filter(Boolean).length / plan.names.length
  const ran = Math.max(0, (card.finishedAt ?? now) - card.startTime)
  return EASE_TOP * (1 - Math.exp(-ran / EASE_MS))
}

// What a friend says: the milestone it is on, else its task. Once it ends, its word for how it ended.
export function labelOf(card: Card, plan: Plan | undefined) {
  if (card.outcome === 'done') return card.mood ?? WORDS.done
  if (card.outcome === 'failed') return card.mood ?? WORDS.failed
  const next = plan === undefined ? undefined : plan.names[plan.reached.indexOf(false)]
  return next ?? (card.description !== '' ? card.description : card.type !== '' ? card.type : card.id)
}

function stateOf(card: Card): MateState {
  if (card.outcome === 'running') return card.isWaiting === true ? 'waiting' : 'working'
  return card.outcome
}

// When each finished card's friend leaves the scene with its plot: once it has walked off, or, while another
// finished friend is still on its way out, with that one, so the beds are laid out afresh only once nobody is
// mid-goodbye.
export function leavesAt(board: readonly Card[], cells: number) {
  const hold = leaveMs(cells)
  const ends = board.flatMap(card => (card.outcome === 'running' || card.finishedAt === undefined ? [] : [card.finishedAt])).sort((a, b) => b - a)
  const cleared = new Map<number, number>()
  let next: { end: number; at: number } | undefined
  for (const end of ends) {
    const at = next !== undefined && next.end < end + hold ? next.at : end + hold
    cleared.set(end, at)
    next = { end, at }
  }
  return (card: Card) => (card.finishedAt === undefined ? Infinity : (cleared.get(card.finishedAt) ?? card.finishedAt + hold))
}

// The friends in the scene, oldest first: every running agent and those still finishing. Each keeps the color its
// card was given while that is free, and one without takes the first free color.
export function matesOf(board: readonly Card[], plans: Readonly<Record<string, Plan>>, now: number, cells: number): Mate[] {
  const leaves = leavesAt(board, cells)
  const on = board
    .filter(card => card.outcome === 'running' || now < leaves(card))
    .sort((a, b) => a.startTime - b.startTime || (a.id < b.id ? -1 : 1))
  const taken = new Set<number>()
  const kept = on.map(card => {
    const color = card.color
    if (color === undefined || color < 0 || color >= CREW.length || taken.has(color)) return undefined
    taken.add(color)
    return color
  })
  return on.map((card, i) => {
    let color = kept[i]
    if (color === undefined) {
      color = CREW.findIndex((_, k) => !taken.has(k))
      if (color === -1) color = i % CREW.length
      taken.add(color)
    }
    const plan = plans[card.id]
    return {
      id: card.id,
      color,
      state: stateOf(card),
      progress: progressOf(card, plan, now),
      label: labelOf(card, plan),
      ...(card.finishedAt === undefined ? {} : { finishedAt: card.finishedAt }),
      ...(plan?.grewAt === undefined ? {} : { grewAt: plan.grewAt }),
    }
  })
}

// The first color no live card holds, for a card that starts: kept on the card so a friend never changes color.
export function freeColor(board: readonly Card[], now: number, cells: number) {
  const leaves = leavesAt(board, cells)
  const held = new Set(board.filter(card => card.outcome === 'running' || now < leaves(card)).map(card => card.color))
  const free = CREW.findIndex((_, k) => !held.has(k))
  return free === -1 ? undefined : free
}

// How the beds can hold `shown` friends of a build: a plot each, `perBed` to a bed, the garden on top in the size
// that matches the build. The fewest beds whose lines are worth reading win, else the widest lines, and either
// way the garden keeps MAIN_SHARE of the body where it can.
function arrange(cells: number, rows: number, shown: number, build: Build) {
  const size = BUILDS[build]
  const fits: Array<{ perBed: number; beds: number; label: number }> = []
  for (let perBed = 1; perBed <= shown && perBed * size.plot <= cells; perBed++) {
    const beds = Math.ceil(shown / perBed)
    const mainRows = rows - beds * size.bedRows - 1
    const isBig = cells >= SCENE.bigCells && mainRows >= SCENE.bigRows
    if (sceneSize(cells, mainRows) === undefined || isBig !== (build === 'mini')) continue
    fits.push({ perBed, beds, label: Math.floor(cells / perBed) - 1 })
  }
  const roomy = fits.filter(one => rows - one.beds * size.bedRows - 1 >= rows * MAIN_SHARE)
  const pool = roomy.length > 0 ? roomy : fits
  const good = pool.filter(one => one.label >= LABEL_GOOD).sort((a, b) => a.beds - b.beds)[0]
  return good ?? pool.sort((a, b) => b.label - a.label)[0]
}

// The scene for `count` friends in a pane body `cells` by `rows`: as many as fit, up to eight, the mini friends
// before the tiny ones. Too small for even one, the garden stands alone, and too small for that, nothing but the
// count. The bottom row is kept for the count.
export function crewPlan(cells: number, rows: number, count: number): CrewPlan {
  for (let shown = Math.min(count, CREW_MAX); shown >= 1; shown--) {
    for (const build of ['mini', 'tiny'] as const) {
      const fit = arrange(cells, rows, shown, build)
      if (fit !== undefined) return planOf(cells, rows, build, shown, fit.perBed, count)
    }
  }
  return { build: 'tiny', cells, rows, main: sceneSize(cells, rows - 1), beds: [], slots: [], more: count }
}

function planOf(cells: number, rows: number, build: Build, shown: number, perBed: number, count: number): CrewPlan {
  const size = BUILDS[build]
  const beds = Math.ceil(shown / perBed)
  const mainRows = rows - beds * size.bedRows - 1
  const plan: CrewPlan = { build, cells, rows, main: { cells, rows: mainRows }, beds: [], slots: [], more: count - shown }
  for (let b = 0; b < beds; b++) {
    const row = mainRows + b * size.bedRows
    plan.beds.push({ row, ground: (row + size.bedRows - 1) * 4 })
    const n = Math.min(perBed, shown - b * perBed)
    for (let i = 0; i < n; i++) {
      const [c0, c1] = [Math.floor((i * cells) / n), Math.floor(((i + 1) * cells) / n)]
      const [x, w] = [c0 * 2, (c1 - c0) * 2]
      // The fern and its friend centered in the plot, the friend on an even dot so it sits square in its cells.
      const need = 2 * size.reach + 3 + size.w
      const off = Math.floor((w - need) / 2)
      const fern = x + off + ((x + off + 2 * size.reach + 2) % 2) + size.reach + 1
      const home = fern + size.reach + 1
      const from = Math.max(c0, 1)
      const to = Math.min(c1, cells) - 1
      const center = Math.round((fern - size.reach + home + size.w) / 4)
      plan.slots.push({ bed: b, x, w, fern, home, spot: Math.max(x, fern - size.reach - size.w + 2), label: { row, from, cells: Math.max(0, to - from), center } })
    }
  }
  return plan
}

function hash(a: number, b: number, salt: number) {
  let n = (Math.imul(a, 374761393) + Math.imul(b, 668265263) + Math.imul(salt, 982451653)) | 0
  n = Math.imul(n ^ (n >>> 13), 1274126177)
  return ((n ^ (n >>> 16)) >>> 0) / 2 ** 32
}

function seedOf(id: string) {
  let n = 0
  for (const char of id) n = (Math.imul(n, 31) + (char.codePointAt(0) ?? 0)) | 0
  return n
}

// One trip in a slot: out from home to a spot, a hold there, and back, starting `start` ms into the slot.
type Trip = { spot: number; start: number; steps: number }

// The trips each friend makes in slot `k`. A friend may go to tend its right neighbour's fern from its free side,
// or walk round to the far side of its own. No two friends make for the same spot, so they never stand on each
// other. Only a friend at work goes anywhere.
function tripsOf(plan: CrewPlan, mates: readonly Mate[], k: number): Array<Trip | undefined> {
  const claimed = new Set<number>()
  return plan.slots.map((slot, i) => {
    const mate = mates[i]
    if (mate === undefined || mate.state !== 'working') return undefined
    const seed = seedOf(mate.id)
    const roll = hash(seed, k, 1)
    const next = plan.slots[i + 1]
    const target = roll < VISIT_CHANCE && next?.bed === slot.bed && !claimed.has(i + 1) ? i + 1 : roll < VISIT_CHANCE + ROUND_CHANCE && !claimed.has(i) ? i : undefined
    if (target === undefined) return undefined
    const spot = plan.slots[target]!.spot
    const steps = Math.abs(slot.home - spot)
    const span = 2 * steps * CREW_MS + HOLD_MS
    if (steps === 0 || span > SLOT_MS) return undefined
    claimed.add(target)
    const start = Math.floor((hash(seed, k, 2) * (SLOT_MS - span)) / CREW_MS) * CREW_MS
    return { spot, start, steps }
  })
}

// A friend's walk keeps its feet on the ground with no bob, so its sprout never rises into the line over its bed.
const GAIT: readonly Legs[] = ['stride', 'stand', 'stride', 'stand']
const SWING: readonly Arms[] = ['swing', 'rest', 'swang', 'rest']
const STAND: Gardener = { x: 0, facing: -1, legs: 'stand', face: 'open', gx: 0, gy: 0, arms: 'rest', lean: 0 }

function walking(x: number, facing: 1 | -1, step: number): Gardener {
  return { ...STAND, x, facing, legs: GAIT[step % 4]!, arms: SWING[step % 4]!, lean: step % 2 === 0 ? -1 : 0 }
}

// Where a working friend is at `now`: at home, out on a trip or holding at its spot, and whether it is walking.
function whereAt(slot: Slot, trip: Trip | undefined, now: number) {
  const into = now - Math.floor(now / SLOT_MS) * SLOT_MS
  const at = { x: slot.home, facing: -1 as 1 | -1, step: -1, isAway: false }
  if (trip === undefined || into < trip.start) return at
  const e = into - trip.start
  const out: 1 | -1 = trip.spot < slot.home ? -1 : 1
  const walk = trip.steps * CREW_MS
  if (e < walk) {
    const step = Math.floor(e / CREW_MS)
    return { x: slot.home + out * (step + 1), facing: out, step, isAway: true }
  }
  if (e < walk + HOLD_MS) return { x: trip.spot, facing: 1 as const, step: -1, isAway: true }
  if (e < 2 * walk + HOLD_MS) {
    const step = Math.floor((e - walk - HOLD_MS) / CREW_MS)
    return { x: trip.spot - out * (step + 1), facing: (out === 1 ? -1 : 1) as 1 | -1, step, isAway: true }
  }
  return at
}

// Every friend's pose at `now`, or none once it has walked off. `mainX` is the middle of the big gardener, for the
// friends in the first bed to look up at as it passes over them. Under reduced motion each stands at home.
export function posesOf(plan: CrewPlan, mates: readonly Mate[], now: number, isStill: boolean, mainX?: number): Array<Gardener | undefined> {
  const size = BUILDS[plan.build]
  const slotOf = (t: number) => Math.floor(t / SLOT_MS)
  const tripsAt = new Map<number, Array<Trip | undefined>>()
  const trips = (k: number) => {
    if (!tripsAt.has(k)) tripsAt.set(k, tripsOf(plan, mates, k))
    return tripsAt.get(k)!
  }
  return plan.slots.map((slot, i): Gardener | undefined => {
    const mate = mates[i]
    if (mate === undefined) return undefined
    const seed = seedOf(mate.id)
    const frame = Math.floor(now / CREW_MS)
    const ended = mate.finishedAt
    if (mate.state === 'done' || mate.state === 'failed') {
      const isDone = mate.state === 'done'
      if (isStill || ended === undefined) return isDone ? { ...STAND, x: slot.home, arms: 'up', face: 'happy' } : { ...STAND, x: slot.home, legs: 'sit', face: 'sleepy', gy: 1 }
      const from = whereAt(slot, trips(slotOf(ended))[i], ended)
      const e = now - ended
      if (e < MOMENT_MS) {
        if (!isDone) return { ...STAND, x: from.x, legs: 'sit', face: 'sleepy', gy: 1 }
        if (e < MOMENT_MS / 2) return { ...STAND, x: from.x, facing: -1, arms: 'up', lean: 1, face: 'happy' }
        return { ...STAND, x: from.x, facing: -1, arms: frame % 2 === 0 ? 'wave' : 'wag', face: 'happy' }
      }
      if (e < MOMENT_MS + BEAT_MS) return { ...STAND, x: from.x, face: isDone ? 'happy' : 'open', gy: isDone ? 0 : 1 }
      const step = Math.floor((e - MOMENT_MS - BEAT_MS) / CREW_MS)
      const away: 1 | -1 = from.x + size.w / 2 < plan.cells ? -1 : 1
      const x = from.x + away * LEAVE_STEP * (step + 1)
      if (x + size.w <= 0 || x >= plan.cells * 2) return undefined
      return { ...walking(x, away, step), face: isDone ? 'happy' : 'open', gy: isDone ? 0 : 1 }
    }
    if (mate.state === 'waiting') return { ...STAND, x: slot.home, legs: 'sit', face: !isStill && (now + seed) % BLINK_EVERY_MS < CREW_MS ? 'blink' : 'sleepy' }
    if (isStill) return { ...STAND, x: slot.home }
    const at = whereAt(slot, trips(slotOf(now))[i], now)
    if (at.step >= 0) return walking(at.x, at.facing, at.step)
    const isBlink = (now + seed) % BLINK_EVERY_MS < CREW_MS
    if (at.isAway) return { ...STAND, x: at.x, facing: at.facing, legs: frame % 16 < 8 ? 'kneel' : 'stand', arms: 'push', face: isBlink ? 'blink' : 'happy' }
    if (mate.grewAt !== undefined && now - mate.grewAt >= 0 && now - mate.grewAt < CHEER_MS) return { ...STAND, x: at.x, arms: frame % 4 < 2 ? 'up' : 'palm', face: 'happy' }
    if (slot.bed === 0 && mainX !== undefined && Math.abs(mainX - (at.x + size.w / 2)) <= NEAR + size.w / 2) {
      return { ...STAND, x: at.x, facing: mainX < at.x + size.w / 2 ? -1 : 1, gy: -1, face: 'happy', arms: frame % 2 === 0 ? 'wave' : 'wag' }
    }
    const mood = Math.floor(hash(seed, Math.floor(now / FIDGET_MS), 3) * 4)
    const face = isBlink ? 'blink' : 'open'
    if (mood === 0) return { ...STAND, x: at.x, arms: 'push', face }
    if (mood === 1) return { ...STAND, x: at.x, legs: 'kneel', arms: 'push', face, gy: 1 }
    if (mood === 2) return { ...STAND, x: at.x, arms: 'palm', face: isBlink ? 'blink' : 'happy' }
    return { ...STAND, x: at.x, face, gx: 1 }
  })
}
