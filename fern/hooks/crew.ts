// The crew: while subagents run, the big gardener has friends in the garden, one for each, every one in its own
// color. They walk in from the edges and help him grow his fern on the same ground: watering its roots, misting
// its fronds, adding soil at its base, propping and tying a stem, unrolling a fiddlehead, and sweeping up the
// clippings when he prunes it. Over its head a thought bubble says what its agent is doing, and beside it a sprig
// gains a leaf for each milestone reached. A finished friend stretches and waves, then walks off. A wilted one sits
// a while and walks off quietly.
// Everything here follows from the board and the clock alone, with no engine calls and nothing kept between frames,
// so a test can draw any moment of it.
import { CREW, WORDS } from './tokens'
import type { Card, Plan } from '../types'
import { SCENE, sceneSize, stationsIn } from './garden'
import type { Arms, Gardener, Legs, Size, Station } from './garden'
import { THINKING, thoughtAt } from './thoughts'
import type { Call } from './thoughts'

// At most this many friends are drawn at once, the rest are counted in a `+n` on the bottom row.
export const CREW_MAX = CREW.length
// A crew frame: four a second. A friend walks in and off two dots a frame.
export const CREW_MS = 250
const WALK_STEP = 2
// At its station a friend works at one chore after another, a new one every CHORE_MS, blinking now and then. A
// friend whose agent waits keeps working, at half the pace.
const CHORE_MS = 7000
const BLINK_EVERY_MS = 4500
// When its agent reaches a milestone it hops with a thumbs up a moment, and the new leaf on its sprig sparkles.
export const CHEER_MS = 2500
const HOPS = [0, 2, 3, 2, 0, 0]
// The finish: a stretch and a wave (or for a wilt, a quiet sit), a beat, then it walks off the nearer edge.
const MOMENT_MS = 2500
const BEAT_MS = 1500
// A friend's size: `mini` beside the big gardener, `tiny` beside the small one, and its width in dots.
export type Build = 'mini' | 'tiny'
export const BUILDS: Readonly<Record<Build, { w: number }>> = { mini: { w: 10 }, tiny: { w: 4 } }

export type MateState = 'working' | 'waiting' | 'done' | 'failed'
// A friend as drawn: its color, where its agent stands, its milestones reached of all (none declared is 0 of 0),
// what it thinks while no tool runs (or its word once it ends), the tool call it thinks of now if any, when it was
// last busy, when its agent started and ended, and when it last reached a milestone.
export type Mate = { id: string; color: number; state: MateState; reached: number; total: number; label: string; thought?: string; activeAt: number; startTime: number; finishedAt?: number; grewAt?: number }
// The chores a friend does for the big fern, and a friend's pose with the chore it is at and its beat in it.
export type Chore = 'water' | 'mist' | 'soil' | 'tie' | 'unroll' | 'sweep'
export type Pose = Gardener & { chore?: Chore; beat?: number }
// How the big fern is doing, which sets the chores: how wilted, whether it is a young shrub, whether it is being
// pruned now.
export type Need = { wilt: number; isYoung: boolean; isPruning: boolean }
// The whole pane body: the big gardener's scene (none when there is no room for it) with a station for each friend
// shown, and how many more there are.
export type CrewPlan = { build: Build; cells: number; rows: number; main?: Size; slots: Station[]; more: number }
// What garden.ts draws, at `now`, held still under reduced motion.
export type Crew = { plan: CrewPlan; mates: readonly Mate[]; poses: ReadonlyArray<Pose | undefined>; now?: number; isStill?: boolean }

// How long a finished friend stays in the scene: its moment, a beat and its walk off the nearer edge, from as far in
// as a friend can stand.
export function leaveMs(cells: number) {
  return MOMENT_MS + BEAT_MS + Math.ceil((cells + BUILDS.mini.w) / WALK_STEP) * CREW_MS
}

// How far a friend has got: milestones reached of all it declared. A finished agent has reached them all.
export function progressOf(card: Card, plan: Plan | undefined) {
  const total = plan?.names.length ?? 0
  return { reached: card.outcome === 'done' ? total : (plan?.reached.filter(Boolean).length ?? 0), total }
}

// What a friend thinks while no tool runs: the milestone it is on, else that it is thinking. Once it ends, its word
// for how it ended.
export function labelOf(card: Card, plan: Plan | undefined) {
  if (card.outcome === 'done') return card.mood ?? WORDS.done
  if (card.outcome === 'failed') return card.mood ?? WORDS.failed
  const next = plan === undefined ? undefined : plan.names[plan.reached.indexOf(false)]
  return next ?? THINKING
}

function stateOf(card: Card): MateState {
  if (card.outcome === 'running') return card.isWaiting === true ? 'waiting' : 'working'
  return card.outcome
}

// When each finished card's friend leaves the scene with its station and its line: once it has walked off, or,
// while another finished friend is still on its way out, with that one, so the scene is laid out afresh only once
// nobody is mid-goodbye.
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
// card was given while that is free, and one without takes the first free color. `minds` holds each agent's recent
// tool calls, which a running friend thinks of, one at a time, unless the scene is held still.
export function matesOf(board: readonly Card[], plans: Readonly<Record<string, Plan>>, now: number, cells: number, minds: Readonly<Record<string, readonly Call[]>> = {}, isStill = false): Mate[] {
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
    const calls = minds[card.id] ?? []
    const thought = card.outcome !== 'running' || isStill ? undefined : thoughtAt(calls, now)
    const heard = isStill ? [] : calls.filter(call => call.at <= now).map(call => call.at)
    const activeAt = card.finishedAt ?? Math.max(card.startTime, plan?.grewAt ?? -Infinity, ...heard)
    return {
      id: card.id,
      color,
      state: stateOf(card),
      ...progressOf(card, plan),
      label: labelOf(card, plan),
      ...(thought === undefined ? {} : { thought: thought.text }),
      activeAt,
      startTime: card.startTime,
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

// The plan for `colors.length` friends, in start order, in a pane body `cells` by `rows`: the whole body is the
// scene, with a station each on its ground for as many as fit, up to eight, the mini friends before the tiny ones.
// Too small for even one, the garden stands alone with the count, and too small for that, nothing but the count.
export function crewPlan(cells: number, rows: number, colors: readonly number[]): CrewPlan {
  const count = colors.length
  const main = sceneSize(cells, rows)
  if (main !== undefined) {
    const isBig = main.cells >= SCENE.bigCells && main.rows >= SCENE.bigRows
    for (let shown = Math.min(count, CREW_MAX); shown >= 1; shown--) {
      for (const build of isBig ? (['mini', 'tiny'] as const) : (['tiny'] as const)) {
        const stations = stationsIn(main, build)
        if (stations.length >= shown) return { build, cells, rows, main, slots: slotsFor(stations, colors.slice(0, shown)), more: count - shown }
      }
    }
  }
  return { build: 'tiny', cells, rows, main, slots: [], more: count }
}

// Each friend's station: the one its color names while the scene has it, so it keeps its place as others come and
// go, else the first one free.
function slotsFor(stations: readonly Station[], colors: readonly number[]) {
  const taken = new Set<number>()
  const own = colors.map(color => {
    if (color < 0 || color >= stations.length || taken.has(color)) return undefined
    taken.add(color)
    return color
  })
  return own.map(index => {
    const at = index ?? stations.findIndex((_, k) => !taken.has(k))
    taken.add(at)
    return stations[at]!
  })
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

// A friend's walk keeps its feet on the ground with no bob.
const GAIT: readonly Legs[] = ['stride', 'stand', 'stride', 'stand']
const SWING: readonly Arms[] = ['swing', 'rest', 'swang', 'rest']
const STAND: Pose = { x: 0, facing: -1, legs: 'stand', face: 'open', gx: 0, gy: 0, arms: 'rest', lean: 0 }
const CALM: Need = { wilt: 0, isYoung: false, isPruning: false }

function walking(x: number, facing: 1 | -1, step: number): Pose {
  return { ...STAND, x, facing, legs: GAIT[step % 4]!, arms: SWING[step % 4]!, lean: step % 2 === 0 ? -1 : 0 }
}

// The chores for each need, with how often each is picked: after a pruning they replant and tend the shrub, while
// it wilts they water it and prop it up, while he prunes they sweep up the clippings.
const CHORES: Readonly<Record<'pruning' | 'wilting' | 'young' | 'growing', ReadonlyArray<readonly [Chore, number]>>> = {
  pruning: [['sweep', 1]],
  wilting: [['water', 3], ['tie', 3], ['mist', 1], ['soil', 1]],
  young: [['soil', 3], ['water', 2], ['unroll', 1], ['mist', 1]],
  growing: [['water', 2], ['mist', 2], ['unroll', 2], ['soil', 1], ['tie', 1]],
}

function choreOf(need: Need, roll: number): Chore {
  const list = CHORES[need.isPruning ? 'pruning' : need.wilt > 0 ? 'wilting' : need.isYoung ? 'young' : 'growing']
  let left = roll * list.reduce((sum, [, weight]) => sum + weight, 0)
  return (list.find(([, weight]) => (left -= weight) < 0) ?? list[0]!)[0]
}

// A friend at its chore on frame `frame`: tipping a can over the roots, puffing a sprayer at the fronds, kneeling to
// pat soil in, holding a stem to a stake, kneeling to coax a fiddlehead open, or sweeping.
function doing(stand: Pose, chore: Chore, frame: number, isBlink: boolean): Pose {
  const face = isBlink ? 'blink' : 'open'
  const at = { ...stand, chore, beat: frame }
  if (chore === 'water') return { ...at, arms: 'pour', tool: 'pour', face, gy: 1 }
  if (chore === 'mist') return { ...at, arms: frame % 4 < 2 ? 'mist' : 'carry', tool: 'mister', face, gy: -1 }
  if (chore === 'soil') return { ...at, legs: 'kneel', arms: frame % 2 === 0 ? 'push' : 'lap', face, gy: 1 }
  if (chore === 'tie') return { ...at, arms: frame % 4 < 2 ? 'push' : 'palm', face, gy: -1 }
  if (chore === 'unroll') return { ...at, legs: frame % 16 < 8 ? 'kneel' : 'stand', arms: 'push', face: isBlink ? 'blink' : 'happy' }
  return { ...at, arms: 'push', tool: 'broom', face, gy: 1, lean: frame % 2 === 0 ? -1 : 0 }
}

// Where a friend walking in from the nearer edge is at `now`, or nothing once it has reached its station. It
// comes in whole on the frame its agent starts.
function walkIn(slot: Station, w: number, width: number, start: number, now: number): Pose | undefined {
  const edge = slot.x + w / 2 < width / 2 ? 0 : width - w
  const dir: 1 | -1 = slot.x >= edge ? 1 : -1
  const steps = Math.ceil(Math.abs(slot.x - edge) / WALK_STEP)
  const step = Math.max(0, Math.floor((now - start) / CREW_MS))
  if (step >= steps) return undefined
  return walking(edge + dir * WALK_STEP * step, dir, step)
}

// Every friend's pose at `now`, or none once it has walked off. `need` is how the big fern is doing, which sets
// the chores. Under reduced motion each stands still at its station.
export function posesOf(plan: CrewPlan, mates: readonly Mate[], now: number, isStill: boolean, need: Need = CALM): Array<Pose | undefined> {
  const w = BUILDS[plan.build].w
  const width = plan.cells * 2
  return plan.slots.map((slot, i): Pose | undefined => {
    const mate = mates[i]
    if (mate === undefined) return undefined
    const seed = seedOf(mate.id)
    const frame = Math.floor(now / CREW_MS)
    const stand: Pose = { ...STAND, x: slot.x, facing: slot.facing }
    const ended = mate.finishedAt
    if (mate.state === 'done' || mate.state === 'failed') {
      const isDone = mate.state === 'done'
      if (isStill || ended === undefined) return isDone ? { ...stand, arms: 'up', face: 'happy' } : { ...stand, legs: 'sit', face: 'sleepy', gy: 1 }
      const from = walkIn(slot, w, width, mate.startTime, ended)?.x ?? slot.x
      const e = now - ended
      if (e < MOMENT_MS) {
        if (!isDone) return { ...stand, x: from, legs: 'sit', face: 'sleepy', gy: 1 }
        if (e < MOMENT_MS / 2) return { ...stand, x: from, arms: 'up', lean: 1, face: 'happy' }
        return { ...stand, x: from, arms: frame % 2 === 0 ? 'wave' : 'wag', face: 'happy' }
      }
      if (e < MOMENT_MS + BEAT_MS) return { ...stand, x: from, face: isDone ? 'happy' : 'open', gy: isDone ? 0 : 1 }
      const step = Math.floor((e - MOMENT_MS - BEAT_MS) / CREW_MS)
      const away: 1 | -1 = from + w / 2 < width / 2 ? -1 : 1
      const x = from + away * WALK_STEP * (step + 1)
      if (x + w <= 0 || x >= width) return undefined
      return { ...walking(x, away, step), face: isDone ? 'happy' : 'open', gy: isDone ? 0 : 1 }
    }
    const shifted = now + (Math.abs(seed) % CHORE_MS)
    const chore = choreOf(need, hash(seed, isStill ? 0 : Math.floor(shifted / CHORE_MS), 4))
    if (isStill) return doing(stand, chore, 0, false)
    const coming = walkIn(slot, w, width, mate.startTime, now)
    if (coming !== undefined) return coming
    const isBlink = (now + seed) % BLINK_EVERY_MS < CREW_MS
    const since = mate.grewAt === undefined ? Infinity : now - mate.grewAt
    if (since >= 0 && since < CHEER_MS) return { ...stand, arms: 'up', face: 'happy', hop: Math.round(HOPS[frame % HOPS.length]! * (w > 4 ? 1 : 0.5)) }
    return doing(stand, chore, mate.state === 'waiting' ? Math.floor(frame / 2) : frame, isBlink)
  })
}
