// The crew: while subagents run, the big gardener has friends in the garden, one for each, every one in its own
// color. They walk in from the edges and help him grow his fern on the same ground: watering its roots, misting
// its fronds, adding soil at its base, propping and tying a stem, unrolling a fiddlehead, and sweeping up the
// clippings when he prunes it. Over the scene each has its track: milestones reached of all (`3/5`), a segment for
// each, and the milestone it is on. A finished friend stretches and waves, then walks off. A wilted one sits a while
// and walks off quietly.
// Everything here follows from the board and the clock alone, with no engine calls and nothing kept between frames,
// so a test can draw any moment of it.
import { BAR_FULL, BAR_HALF, BAR_TRACK, CREW, DIM, DONE_MARK, EMBER, MOSS, SECONDARY, SEPARATOR, SPINNER, SPROUT, STILL_COIL, STILL_DOT, WILT_MARK, WORDS, cellsOf, fit } from './tokens'
import type { Tone } from './tokens'
import type { Badge, Card, Plan } from '../types'
import { badgeRuns } from './badge'
import { SCENE, sceneSize, stationsIn } from './garden'
import type { Arms, Art, Gardener, Legs, Size, Station } from './garden'

// At most this many friends are drawn at once, the rest are counted in a `+n` on the bottom row.
export const CREW_MAX = CREW.length
// A crew frame: four a second. A friend walks in and off two dots a frame.
export const CREW_MS = 250
const WALK_STEP = 2
// At its station a friend works at one chore after another, a new one every CHORE_MS, blinking now and then. A
// friend whose agent waits keeps working, at half the pace.
const CHORE_MS = 7000
const BLINK_EVERY_MS = 4500
// When its agent reaches a milestone it hops with a thumbs up a moment, and the new segment sparkles.
const CHEER_MS = 2500
const HOPS = [0, 2, 3, 2, 0, 0]
// The finish: a stretch and a wave (or for a wilt, a quiet sit), a beat, then it walks off the nearer edge.
const MOMENT_MS = 2500
const BEAT_MS = 1500
// The lines over the scene, a cell of gutter either side: a friend's track takes at least ENTRY_MIN cells. Its
// segments show while its milestone's name keeps LABEL_MIN cells beside them, and the name while it keeps that
// many beside the count, else the count stands alone. An agent with no milestones has no count: its bar is
// SHIMMER_CELLS of track with a brighter dot drifting along it a cell every SHIMMER_MS, as nothing says how far it is.
export const ENTRY_MIN = 16
export const LABEL_MIN = 6
const TITLE_MIN = 4
// A track a line to itself reads best, so friends share a line only when lines of their own would take more than
// this share of the body.
const LEGEND_SHARE = 0.25
export const SHIMMER_CELLS = 4
const SHIMMER_MS = 1000
const GUTTER = 1
// A milestone just reached: its segment flickers between these while its friend cheers.
export const SPARKLE = ['⡪', '⢕'] as const

// A friend's size: `mini` beside the big gardener, `tiny` beside the small one, and its width in dots.
export type Build = 'mini' | 'tiny'
export const BUILDS: Readonly<Record<Build, { w: number }>> = { mini: { w: 10 }, tiny: { w: 4 } }

export type MateState = 'working' | 'waiting' | 'done' | 'failed'
// A friend as drawn: its color, where its agent stands, its milestones reached of all (none declared is 0 of 0),
// its task title, the milestone or mood it is on, when its agent started and ended, and when it last reached a
// milestone.
export type Mate = { id: string; color: number; state: MateState; reached: number; total: number; title?: string; label: string; model?: string; startTime: number; finishedAt?: number; grewAt?: number; badge?: Badge }
// The chores a friend does for the big fern, and a friend's pose with the chore it is at and its beat in it.
export type Chore = 'water' | 'mist' | 'soil' | 'tie' | 'unroll' | 'sweep'
export type Pose = Gardener & { chore?: Chore; beat?: number }
// How the big fern is doing, which sets the chores: how wilted, whether it is a young shrub, whether it is being
// pruned now.
export type Need = { wilt: number; isYoung: boolean; isPruning: boolean }
// The whole pane body: `legend` rows of words on top, `perRow` friends to a row and `trackRows` rows to a track (two
// when friends wear a badge over their track), then the big gardener's scene (none when there is no room for it)
// with a station for each friend shown, and how many more there are.
export type CrewPlan = { build: Build; cells: number; rows: number; legend: number; perRow: number; trackRows: number; main?: Size; slots: Station[]; more: number }
// What garden.ts draws.
export type Crew = { plan: CrewPlan; mates: readonly Mate[]; poses: ReadonlyArray<Pose | undefined> }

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

// What a friend is working on: a title refined by milestones, its badge title, its task description, else its type or id.
export function titleOf(card: Card, plan: Plan | undefined) {
  if (plan?.title !== undefined && plan.title !== '') return plan.title
  if (card.badge?.title !== undefined && card.badge.title !== '') return card.badge.title
  return card.description !== '' ? card.description : card.type !== '' ? card.type : card.id
}

// What a friend is currently on: the next unreached milestone, or its word for how it ended once finished.
export function labelOf(card: Card, plan: Plan | undefined) {
  if (card.outcome === 'done') return card.mood ?? WORDS.done
  if (card.outcome === 'failed') return card.mood ?? WORDS.failed
  if (plan === undefined) return ''
  return plan.names[plan.reached.indexOf(false)] ?? ''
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
    const title = titleOf(card, plan)
    const badge = card.badge === undefined ? undefined : plan?.title ? { ...card.badge, title: plan.title } : card.badge
    return {
      id: card.id,
      color,
      state: stateOf(card),
      ...progressOf(card, plan),
      title,
      label: labelOf(card, plan),
      ...(badge === undefined && card.model !== undefined && card.model !== '' ? { model: card.model } : {}),
      startTime: card.startTime,
      ...(card.finishedAt === undefined ? {} : { finishedAt: card.finishedAt }),
      ...(plan?.grewAt === undefined ? {} : { grewAt: plan.grewAt }),
      ...(badge === undefined ? {} : { badge }),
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

// The plan for `colors.length` friends, in start order, in a pane body `cells` by `rows`: as many as fit, up to
// eight, with a line of tracks for every `perRow` of them over the scene (as few to a line as LEGEND_SHARE allows)
// and a station each on its ground, the mini friends before the tiny ones. Too small for even one, the garden stands alone with the count, and too small for
// that, nothing but the count.
export function crewPlan(cells: number, rows: number, colors: readonly number[], trackRows = 1): CrewPlan {
  const count = colors.length
  const fits = Math.max(1, Math.floor((cells - 2 * GUTTER) / ENTRY_MIN))
  for (let shown = Math.min(count, CREW_MAX); shown >= 1; shown--) {
    const most = Math.max(1, Math.floor((rows * LEGEND_SHARE) / trackRows))
    const perRow = Math.min(fits, Math.max(1, Math.ceil(shown / most)))
    const legend = Math.ceil(shown / perRow) * trackRows
    const main = sceneSize(cells, rows - legend)
    if (main === undefined) continue
    const isBig = main.cells >= SCENE.bigCells && main.rows >= SCENE.bigRows
    for (const build of isBig ? (['mini', 'tiny'] as const) : (['tiny'] as const)) {
      const stations = stationsIn(main, build)
      if (stations.length >= shown) return { build, cells, rows, legend, perRow, trackRows, main, slots: slotsFor(stations, colors.slice(0, shown)), more: count - shown }
    }
  }
  return { build: 'tiny', cells, rows, legend: 0, perRow: 1, trackRows, main: sceneSize(cells, rows), slots: [], more: count }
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

type Run = readonly [string, Tone | undefined]

// The mark a friend's track opens on: the coil, stepping with the crew's frames, while its agent works, the coil
// held still while it waits, a dot for either under reduced motion, a check once done, and the wilt mark, dim, once
// wilted. One cell, so every track's count starts in the same column.
export function markOf(mate: Mate, now: number, isStill: boolean): Run {
  const tone = CREW[mate.color]
  if (mate.state === 'done') return [DONE_MARK, tone]
  if (mate.state === 'failed') return [WILT_MARK, DIM]
  if (isStill) return [STILL_DOT, tone]
  return [mate.state === 'waiting' ? STILL_COIL : SPINNER[Math.floor(now / CREW_MS) % SPINNER.length]!, tone]
}

function cellsIn(runs: readonly Run[]) {
  return runs.reduce((sum, [text]) => sum + cellsOf(text), 0)
}

// A friend's track in `cells` cells at `now`, without its trailing gap. Unbadged tracks lead with the task title,
// then progress (`2/5`), segments, milestone label and dim model. Short of room the model and segments drop first,
// then the milestone label is cut, then dropped, then the title is cut, keeping the count last. Badged tracks sit
// under a badge that already leads with the title, so they draw progress and milestone label alone.
export function trackOf(mate: Mate, cells: number, now: number, isStill: boolean, isMarked = true): Run[] {
  if (cells < 1) return []
  const tone = CREW[mate.color]!
  const lead: Run[] = isMarked ? [markOf(mate, now, isStill), [' ', undefined]] : [['  ', undefined]]
  const whole = (runs: Run[]) => (cellsIn(runs) <= cells ? runs : undefined)
  const shown = (runs: Run[]) => runs.filter(([text]) => text !== '')
  const title = isMarked && mate.title !== undefined && mate.title !== '' ? mate.title : undefined
  const hasLabel = mate.label !== ''
  const labelTone = mate.state === 'failed' ? EMBER : mate.state === 'done' ? tone : title !== undefined ? SECONDARY : tone
  const model: Run[] = isMarked && mate.model !== undefined && mate.model !== '' ? [[SEPARATOR + mate.model, DIM]] : []

  if (mate.total === 0) {
    const isFull = mate.state === 'done'
    const at = isStill ? 0 : Math.floor(now / SHIMMER_MS) % SHIMMER_CELLS
    const bar: Run[] = isFull ? [[BAR_FULL.repeat(SHIMMER_CELLS), tone]] : [[BAR_TRACK.repeat(at), MOSS], [BAR_HALF, tone], [BAR_TRACK.repeat(SHIMMER_CELLS - at - 1), MOSS]]
    if (title !== undefined) {
      const head: Run = [title, tone]
      if (hasLabel) {
        const words: Run = [mate.label, labelTone]
        const full = whole([...lead, head, [' ', undefined], ...bar, [' ', undefined], words, ...model])
          ?? whole([...lead, head, [' ', undefined], ...bar, [' ', undefined], words])
          ?? whole([...lead, head, [SEPARATOR, DIM], words])
        if (full !== undefined) return shown(full)
        const labelRoom = cells - cellsIn([...lead, head, [SEPARATOR, DIM]])
        if (labelRoom >= LABEL_MIN) return shown([...lead, head, [SEPARATOR, DIM], [fit(mate.label, labelRoom), labelTone]])
        const titleRoom = cells - cellsIn([...lead, [SEPARATOR, DIM], words])
        if (titleRoom >= TITLE_MIN) return shown([...lead, [fit(title, titleRoom), tone], [SEPARATOR, DIM], words])
        const barRoom = cells - cellsIn([...lead, ...bar]) - 1
        if (barRoom >= LABEL_MIN) return shown([...lead, ...bar, [' ', undefined], [fit(mate.label, barRoom), labelTone]])
        return shown(whole([...lead, ...bar]) ?? whole(bar) ?? [[fit(mate.label, cells), labelTone]])
      }
      const full = whole([...lead, head, [' ', undefined], ...bar, ...model]) ?? whole([...lead, head, [' ', undefined], ...bar])
      if (full !== undefined) return shown(full)
      const room = cells - cellsIn([...lead, [' ', undefined], ...bar])
      if (room >= TITLE_MIN) return shown([...lead, [fit(title, room), tone], [' ', undefined], ...bar])
      const plainRoom = cells - cellsIn(lead)
      if (plainRoom >= TITLE_MIN) return shown([...lead, [fit(title, plainRoom), tone]])
      return shown(whole([...lead, ...bar]) ?? whole(bar) ?? [[fit(title, cells), tone]])
    }
    const named = (start: Run[]) => {
      if (!hasLabel) return undefined
      const room = cells - cellsIn(start) - 1
      return room >= LABEL_MIN ? [...start, [' ', undefined] as Run, [fit(mate.label, room), labelTone] as Run] : undefined
    }
    return shown(named([...lead, ...bar]) ?? whole([...lead, ...bar]) ?? whole(bar) ?? (hasLabel ? [[fit(mate.label, cells), labelTone]] : [[fit(BAR_HALF, cells), tone]]))
  }

  const count: Run = [`${mate.reached}/${mate.total}`, tone]
  const isCheering = !isStill && mate.grewAt !== undefined && now - mate.grewAt >= 0 && now - mate.grewAt < CHEER_MS && mate.reached > 0
  const fresh = isCheering ? mate.reached - 1 : -1
  const segments: Run[] = Array.from({ length: mate.total }, (_, k): Run => (k === fresh ? [SPARKLE[Math.floor(now / CREW_MS) % SPARKLE.length]!, SPROUT] : k < mate.reached ? [BAR_FULL, tone] : [BAR_TRACK, MOSS]))

  if (title !== undefined) {
    const head: Run = [title, tone]
    const sep: Run = [SEPARATOR, DIM]
    const labelRun: Run[] = hasLabel ? [[' ', undefined], [mate.label, labelTone]] : []
    const full = whole([...lead, head, sep, count, [' ', undefined], ...segments, ...labelRun, ...model])
      ?? whole([...lead, head, sep, count, [' ', undefined], ...segments, ...labelRun])
      ?? (hasLabel ? whole([...lead, head, sep, count, ...labelRun]) : undefined)
    if (full !== undefined) return shown(full)
    if (hasLabel) {
      const labelRoom = cells - cellsIn([...lead, head, sep, count]) - 1
      if (labelRoom >= LABEL_MIN) return shown([...lead, head, sep, count, [' ', undefined], [fit(mate.label, labelRoom), labelTone]])
    }
    const withoutLabel = whole([...lead, head, sep, count, [' ', undefined], ...segments]) ?? whole([...lead, head, sep, count])
    if (withoutLabel !== undefined) return shown(withoutLabel)
    const titleRoom = cells - cellsIn([...lead, sep, count])
    if (titleRoom >= TITLE_MIN) return shown([...lead, [fit(title, titleRoom), tone], sep, count])
    return shown(whole([...lead, count]) ?? whole([count]) ?? [[fit(count[0], cells), DIM]])
  }

  const named = (start: Run[]) => {
    if (!hasLabel) return undefined
    const room = cells - cellsIn(start) - 1
    return room >= LABEL_MIN ? [...start, [' ', undefined] as Run, [fit(mate.label, room), labelTone] as Run] : undefined
  }
  return shown(
    named([...lead, count, [' ', undefined], ...segments])
      ?? named([...lead, count])
      ?? whole([...lead, count, [' ', undefined], ...segments])
      ?? whole([...lead, count])
      ?? whole([count])
      ?? [[fit(count[0], cells), DIM]],
  )
}

// A badge line over a friend's track: its mark, then its badge.
function badgeOf(mate: Mate, cells: number, now: number, isStill: boolean): Run[] {
  const lead: Run[] = [markOf(mate, now, isStill), [' ', undefined]]
  if (cells <= 2) return [[fit(lead[0]![0], cells), lead[0]![1]]]
  return [...lead, ...badgeRuns(mate.badge ?? { family: 'neutral' }, CREW[mate.color]!, cells - 2)]
}

// The lines over the scene: each friend's track, `perRow` to a line, each kept to its share of the line. With two
// rows to a track the first is its badge and the second its track under it.
export function legendOf(plan: CrewPlan, mates: readonly Mate[], now = 0, isStill = true): Art {
  const share = Math.floor((plan.cells - 2 * GUTTER) / plan.perRow)
  const shown = mates.slice(0, plan.slots.length)
  return Array.from({ length: plan.legend }, (_, line) => {
    const row = Math.floor(line / plan.trackRows)
    const isBadge = plan.trackRows === 2 && line % 2 === 0
    const runs: Run[] = [[' '.repeat(GUTTER), undefined]]
    let used = GUTTER
    for (const mate of shown.slice(row * plan.perRow, (row + 1) * plan.perRow)) {
      const track = isBadge ? badgeOf(mate, share - 1, now, isStill) : trackOf(mate, share - 1, now, isStill, plan.trackRows === 1)
      const width = track.reduce((sum, [text]) => sum + cellsOf(text), 0)
      runs.push(...track, [' '.repeat(share - width), undefined])
      used += share
    }
    runs.push([' '.repeat(Math.max(0, plan.cells - used)), undefined])
    return runs.filter(([text]) => text !== '')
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
