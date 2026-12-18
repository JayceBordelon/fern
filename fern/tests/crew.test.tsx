import { expect, test } from 'claude-code/testing'
import { BUILDS, CREW_MAX, CREW_MS, ENTRY_MIN, SPARKLE, labelOf, leaveMs, legendOf, markOf, matesOf, posesOf, progressOf, titleOf, trackOf } from '../hooks/crew'
import type { CrewPlan, Mate, Need, Pose } from '../hooks/crew'
import { GARDEN, drawCrew, grownTo, needOf, pruneTo } from '../hooks/garden'
import { crewFor, paneLines } from '../hooks/register'
import type { Lines } from '../hooks/register'
import { BACKGROUND, BAR_FULL, BAR_HALF, BAR_TRACK, BUDDY, CREW, CROZIER, DIM, DONE_MARK, EMBER, FROND, MOSS, SPINNER, SPROUT, STILL_COIL, STILL_DOT, WILT_MARK, ansiHex, cellsOf, hsv, paint } from '../hooks/tokens'
import { IDLE_PHRASES } from '../hooks/words'
import type { Card, Plan } from '../types'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

// Set to print the scenes while reviewing the look.
const SHOW = false

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const TASKS = ['Restyle the countdown', 'Review the diff', 'Find the timer API', 'Cover the tick', 'Update the README', 'Check contrast', 'Trim the bundle', 'Profile the tick', 'Write the changelog', 'Add a pause button', 'Find dead styles', 'Pick the digits font']
// Pane bodies from the narrowest the pane fits to a wide one, and from a sliver to a tall one, header included.
const WIDTHS = [16, 20, 24, 28, 32, 40, 44, 50, 60, 72, 90, 120]
const HEIGHTS = [5, 7, 9, 12, 16, 20, 24, 30, 40, 50, 62]

function card(i: number, over: Partial<Card> = {}): Card {
  return { id: `a${i}`, description: TASKS[i % TASKS.length]!, type: 'implementer', model: 'opus', startTime: T0 + i * SECOND, outcome: 'running', mood: 'sprouting', color: i < CREW.length ? i : undefined, ...over }
}

function crew(n: number) {
  return Array.from({ length: n }, (_, i) => card(i))
}

function text(lines: Lines) {
  return lines.map(row => row.map(one => one.text).join(''))
}

function colors(lines: Lines) {
  return new Set(lines.flatMap(row => row.flatMap(one => (one.color === undefined ? [] : [one.color]))))
}

// The friends on screen, by their colors: each friend and its track are drawn in its own color.
function friendsIn(lines: Lines) {
  const used = colors(lines)
  return CREW.filter(tone => used.has(paint(tone))).length
}

function show(title: string, lines: Lines) {
  if (SHOW) console.log(`\n${title}\n${text(lines).join('\n')}`)
}

// WCAG contrast between two `#rrggbb` colors.
function contrast(a: string, b: string) {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number]
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

// CIEDE2000, the difference people see between two colors: about 2 is just noticeable, past 10 they read as different.
function difference(a: string, b: string) {
  const lab = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number]
    const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
    const [x, y, z] = [(0.4124 * r + 0.3576 * g + 0.1805 * bl) / 0.95047, 0.2126 * r + 0.7152 * g + 0.0722 * bl, (0.0193 * r + 0.1192 * g + 0.9505 * bl) / 1.08883]
    return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))] as const
  }
  const rad = (d: number) => (d * Math.PI) / 180
  const [[L1, a1, b1], [L2, a2, b2]] = [lab(a), lab(b)]
  const Cbar = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)))
  const [p1, p2] = [a1 * (1 + G), a2 * (1 + G)]
  const [C1, C2] = [Math.hypot(p1, b1), Math.hypot(p2, b2)]
  const angle = (y: number, x: number) => ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
  const [h1, h2] = [angle(b1, p1), angle(b2, p2)]
  let dh = h2 - h1
  if (C1 * C2 === 0) dh = 0
  else if (dh > 180) dh -= 360
  else if (dh < -180) dh += 360
  const dH = 2 * Math.sqrt(C1 * C2) * Math.sin(rad(dh / 2))
  const [Lb, Cb] = [(L1 + L2) / 2, (C1 + C2) / 2]
  let hb = h1 + h2
  if (C1 * C2 !== 0) hb = Math.abs(h1 - h2) > 180 ? (hb + 360) / 2 : hb / 2
  const T = 1 - 0.17 * Math.cos(rad(hb - 30)) + 0.24 * Math.cos(rad(2 * hb)) + 0.32 * Math.cos(rad(3 * hb + 6)) - 0.2 * Math.cos(rad(4 * hb - 63))
  const Rt = -Math.sin(rad(2 * 30 * Math.exp(-(((hb - 275) / 25) ** 2)))) * 2 * Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7))
  const [Sl, Sc, Sh] = [1 + (0.015 * (Lb - 50) ** 2) / Math.sqrt(20 + (Lb - 50) ** 2), 1 + 0.045 * Cb, 1 + 0.015 * Cb * T]
  return Math.sqrt(((L2 - L1) / Sl) ** 2 + ((C2 - C1) / Sc) ** 2 + (dH / Sh) ** 2 + Rt * ((C2 - C1) / Sc) * (dH / Sh))
}

test('the crew\'s eight colors read apart from each other, from the frond green, the buddy, the ember and the crozier, and stand out on the background', () => {
  expect(CREW.length).toBe(8)
  expect(CREW_MAX).toBe(8)
  for (const [i, a] of CREW.entries()) {
    expect(contrast(a.hex, BACKGROUND.hex)).toBeGreaterThanOrEqual(6)
    expect(contrast(ansiHex(a.ansi), BACKGROUND.hex)).toBeGreaterThanOrEqual(5.5)
    for (const other of [FROND, SPROUT, BUDDY, EMBER, CROZIER]) expect(difference(a.hex, other.hex)).toBeGreaterThanOrEqual(14)
    for (const b of CREW.slice(i + 1)) {
      expect(difference(a.hex, b.hex)).toBeGreaterThanOrEqual(13)
      expect(difference(ansiHex(a.ansi), ansiHex(b.ansi))).toBeGreaterThanOrEqual(13)
    }
    // The 256 color keeps the hue, or for the one near white, falls to a grey.
    const [exact, fallback] = [hsv(a.hex), hsv(ansiHex(a.ansi))]
    if (exact.saturation < 0.15) expect(fallback.saturation).toBe(0)
    else {
      const turn = Math.abs(exact.hue - fallback.hue) % 360
      expect(Math.min(turn, 360 - turn)).toBeLessThanOrEqual(20)
    }
  }
  expect(new Set(CREW.map(tone => tone.hex)).size).toBe(8)
  expect(new Set(CREW.map(tone => tone.ansi)).size).toBe(8)
  // The first friends on screen get the colors furthest apart.
  for (const [i, a] of CREW.slice(0, 4).entries()) for (const b of CREW.slice(i + 1, 4)) expect(difference(a.hex, b.hex)).toBeGreaterThanOrEqual(20)
})

test('no agents is the idle garden alone, its phrase on the bottom row and not a friend in it', () => {
  const lines = paneLines([], {}, 44, T0, 40, GARDEN, false)
  show('no agents', lines)
  expect(lines.length).toBe(40)
  expect(friendsIn(lines)).toBe(0)
  expect(IDLE_PHRASES).toContain(text(lines).at(-1)?.replace(/[⠀-⣿]/gu, ' ').trim())
})

const READ: Plan = { names: ['Read the code', 'Make the change', 'Run the tests', 'Write it up'], reached: [false, false, false, false] }
const plansFor = (n: number): Record<string, Plan> => Object.fromEntries(crew(n).map((one, i) => [one.id, { ...READ, reached: READ.reached.map((_, k) => k < i % 5) }]))

// The left edge and width of each friend standing in the scene, in dots.
function boxes(plan: CrewPlan, poses: ReadonlyArray<Pose | undefined>) {
  const w = BUILDS[plan.build].w
  return poses.flatMap(pose => (pose === undefined ? [] : [{ x: pose.x, w, isWalking: pose.legs === 'stride' }]))
}

test('0, 1, 3, 8 and 12 agents share the big gardener\'s scene: a friend each in its own color on his ground, a track each over it, and 12 are eight and a +4', () => {
  for (const n of [0, 1, 3, 8, 12]) {
    const board = crew(n)
    const lines = paneLines(board, plansFor(n), 44, T0 + MINUTE, 40, GARDEN, false)
    show(`${n} agents`, lines)
    expect(lines.length).toBe(40)
    expect(friendsIn(lines)).toBe(Math.min(n, 8))
    if (n === 0) continue
    const out = text(lines)
    expect(out[0]).toContain(`${n} unfurling`)
    const mates = matesOf(board, plansFor(n), T0, 44)
    const plan = crewFor(44, 40, mates)
    // No beds: the scene fills every row under the tracks, and there is one ground, the big gardener's.
    expect(plan.legend + (plan.main?.rows ?? 0)).toBe(38)
    expect(plan.slots.length).toBe(Math.min(n, 8))
    if (n > 8) expect(out.at(-1)).toContain(` +${n - 8} `)
    else expect(out.at(-1)).not.toContain('+')
    // Every shown friend's track is on a line of its own color, its milestone or task readable.
    for (const mate of mates.slice(0, 8)) {
      const row = out.slice(2, 2 + plan.legend).find(line => line.includes(mate.label.slice(0, 8)))
      expect(row === undefined ? `no track for ${mate.label}` : mate.label).toBe(mate.label)
    }
  }
})

test('friends stand on the big gardener\'s ground a friend apart, never on each other beyond a walk past, and stay in the scene, at every pane size', () => {
  for (const cells of WIDTHS) {
    for (const rows of HEIGHTS) {
      for (const n of [1, 3, 8, 12]) {
        const mates = matesOf(crew(n), {}, T0, cells)
        const plan = crewFor(cells, rows, mates)
        if (plan.main === undefined) continue
        const width = plan.cells * 2
        for (const t of [0, 4, 30, 90, 300].map(s => T0 + s * SECOND + 20 * SECOND)) {
          const poses = posesOf(plan, mates, t, false)
          const all = boxes(plan, poses)
          for (const one of all) expect(one.x >= 0 && one.x + one.w <= width ? 'inside' : `a friend at ${one.x} in ${cells}x${rows}`).toBe('inside')
          const standing = all.filter(one => !one.isWalking)
          for (const [i, a] of standing.entries()) {
            for (const b of standing.slice(i + 1)) {
              const overlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
              expect(overlap <= 2 ? 'apart' : `friends overlap ${overlap} dots in ${cells}x${rows}`).toBe('apart')
            }
          }
        }
      }
    }
  }
})

test('a friend keeps its station while others come and go in a scene of the same size: its color names it', () => {
  let checked = 0
  for (const cells of WIDTHS) {
    for (const rows of HEIGHTS) {
      for (const n of [2, 3, 5, 8]) {
        const mates = matesOf(crew(n), {}, T0, cells)
        const plan = crewFor(cells, rows, mates)
        const fewer = crewFor(cells, rows, mates.slice(1))
        if (fewer.build !== plan.build || plan.slots.length !== n || fewer.main?.rows !== plan.main?.rows) continue
        for (const [i, slot] of fewer.slots.entries()) expect(slot).toEqual(plan.slots[i + 1]!)
        checked += fewer.slots.length
      }
    }
  }
  expect(checked).toBeGreaterThan(20)
})

test('the scene fits every pane size: every row whole and inside the pane, every track inside its share, and +n for friends that do not fit', () => {
  for (const cells of WIDTHS) {
    for (const rows of HEIGHTS) {
      for (const n of [1, 3, 8, 12]) {
        const board = crew(n)
        const lines = paneLines(board, plansFor(n), cells, T0 + MINUTE, rows, GARDEN, false)
        expect(lines.length).toBeLessThanOrEqual(rows)
        for (const line of lines.slice(2)) expect(line.reduce((sum, one) => sum + cellsOf(one.text), 0) <= cells ? 'fits' : `${cells}x${rows}: ${line.map(one => one.text).join('')}`).toBe('fits')
        const plan = crewFor(cells, rows, matesOf(board, {}, T0, cells))
        const shown = plan.slots.length
        if (plan.main !== undefined && shown > 0) {
          expect(lines.length).toBe(rows)
          // The tracks: one share each, at least ENTRY_MIN cells or the line's width, a blank cell after each.
          const share = Math.floor((cells - 2) / plan.perRow)
          expect(share >= Math.min(ENTRY_MIN, cells - 2) ? 'room' : `${cells}: ${share}`).toBe('room')
          const legend = legendOf(plan, matesOf(board, plansFor(n), T0, cells), T0, true)
          expect(legend.length).toBe(plan.legend)
          for (const row of legend) expect(row.reduce((sum, [text]) => sum + cellsOf(text), 0)).toBe(cells)
        }
        if (n > shown) expect(text(lines).join('\n')).toContain(`+${n - shown}`)
      }
    }
  }
})

function mate(over: Partial<Mate> = {}): Mate {
  return { id: 'a1', color: 2, state: 'working', reached: 0, total: 0, label: 'Read the code', startTime: T0, ...over }
}

function plain(runs: ReadonlyArray<readonly [string, unknown]>) {
  return runs.map(([text]) => text).join('')
}

// A track without its mark and the gap after it, the two cells every track opens on.
function body(runs: ReadonlyArray<readonly [string, unknown]>) {
  return plain(runs).slice(2)
}

test('a friend\'s track counts its milestones, a segment each filled in its color, and names the one it is on, at none, some and all reached', () => {
  const tone = CREW[2]!
  const none = trackOf(mate({ total: 5, label: 'Read the code' }), 40, T0, true)
  expect(plain(none)).toBe(`${STILL_DOT} 0/5 ${BAR_TRACK.repeat(5)} Read the code`)
  const some = trackOf(mate({ reached: 3, total: 5, label: 'Write it up' }), 40, T0, true)
  expect(plain(some)).toBe(`${STILL_DOT} 3/5 ${BAR_FULL.repeat(3)}${BAR_TRACK.repeat(2)} Write it up`)
  expect(some.filter(([text]) => text === BAR_FULL).every(([, color]) => color === tone)).toBe(true)
  expect(some.filter(([text]) => text === BAR_TRACK).every(([, color]) => color === MOSS)).toBe(true)
  expect(some.find(([text]) => text === 'Write it up')?.[1]).toBe(tone)
  const all = trackOf(mate({ reached: 5, total: 5, state: 'done', label: 'fluffed' }), 40, T0, true)
  expect(plain(all)).toBe(`${DONE_MARK} 5/5 ${BAR_FULL.repeat(5)} fluffed`)
  // Wilted, the word is ember and the segments stay where it stopped.
  const wilt = trackOf(mate({ reached: 2, total: 5, state: 'failed', label: 'sunscorched' }), 40, T0, true)
  expect(plain(wilt)).toBe(`${WILT_MARK} 2/5 ${BAR_FULL.repeat(2)}${BAR_TRACK.repeat(3)} sunscorched`)
  expect(wilt.at(-1)?.[1]).toBe(EMBER)
  // From what the board says, a finished agent has reached them all, and one with no plan has none to count.
  expect(progressOf(card(0, { outcome: 'done' }), { names: ['A', 'B'], reached: [true, false] })).toEqual({ reached: 2, total: 2 })
  expect(progressOf(card(0), { names: ['A', 'B', 'C'], reached: [true, false, false] })).toEqual({ reached: 1, total: 3 })
  expect(progressOf(card(0), undefined)).toEqual({ reached: 0, total: 0 })
})

test('with no milestones the track claims no share: no count, only a shimmer drifting along its bar, full once done', () => {
  const at = (ms: number) => body(trackOf(mate(), 40, T0 + ms, false))
  const seen = new Set([0, 1, 2, 3, 4, 5].map(s => at(s * SECOND)))
  expect(seen.size).toBeGreaterThan(2)
  for (const one of seen) {
    expect(one).not.toMatch(/\d/)
    expect(one.endsWith(' Read the code')).toBe(true)
    expect(one.split(BAR_HALF).length - 1).toBe(1)
    expect(one).not.toContain(BAR_FULL)
  }
  // It drifts slowly: the same for a whole second.
  expect(at(SECOND)).toBe(at(SECOND + 900))
  expect(plain(trackOf(mate({ state: 'done', label: 'fluffed' }), 40, T0, false))).toBe(`${DONE_MARK} ${BAR_FULL.repeat(4)} fluffed`)
})

test('short of room the segments go first, then the name, then the mark, so the count stands alone in the smallest pane', () => {
  const one = mate({ reached: 3, total: 5, label: 'Write it up' })
  expect(plain(trackOf(one, 16, T0, true))).toBe(`${STILL_DOT} 3/5 Write it…`)
  expect(plain(trackOf(one, 9, T0, true))).toBe(`${STILL_DOT} 3/5`)
  expect(plain(trackOf(one, 5, T0, true))).toBe(`${STILL_DOT} 3/5`)
  expect(plain(trackOf(one, 4, T0, true))).toBe('3/5')
  expect(plain(trackOf(one, 3, T0, true))).toBe('3/5')
  expect(plain(trackOf(mate({ label: 'Read the code' }), 9, T0, true))).toBe(`${STILL_DOT} ${BAR_HALF}${BAR_TRACK.repeat(3)}`)
  expect(plain(trackOf(mate({ label: 'Read the code' }), 5, T0, true))).toBe(`${BAR_HALF}${BAR_TRACK.repeat(3)}`)
  // The narrowest pane a crew fits in still says where each friend is.
  for (const n of [1, 3]) {
    const board = crew(n)
    const plans = Object.fromEntries(board.map(one => [one.id, { names: ['A', 'B', 'C', 'D', 'E'], reached: [true, true, true, false, false] }]))
    const lines = text(paneLines(board, plans, WIDTHS[0]!, T0 + MINUTE, 30, GARDEN, true))
    show(`${n} in the narrowest pane`, paneLines(board, plans, WIDTHS[0]!, T0 + MINUTE, 30, GARDEN, true))
    const plan = crewFor(WIDTHS[0]!, 30, matesOf(board, plans, T0, WIDTHS[0]!))
    for (const line of lines.slice(2, 2 + plan.legend)) expect(line).toContain('3/5')
  }
})

test('a milestone reached is a beat: its segment sparkles a moment and its friend hops with a thumbs up, then it settles', () => {
  const grewAt = T0 + 5 * MINUTE
  const one = mate({ reached: 2, total: 4, grewAt })
  const sparkle = trackOf(one, 40, grewAt + CREW_MS, false)
  expect(sparkle.some(([text, color]) => (SPARKLE as readonly string[]).includes(text) && color === SPROUT)).toBe(true)
  expect(body(sparkle).startsWith('2/4 ⠶')).toBe(true)
  expect(body(trackOf(one, 40, grewAt + 10 * SECOND, false))).toBe(`2/4 ${BAR_FULL.repeat(2)}${BAR_TRACK.repeat(2)} Read the code`)
  const mates = [one]
  const plan = crewFor(44, 40, mates)
  const hops = Array.from({ length: 10 }, (_, k) => posesOf(plan, mates, grewAt + k * CREW_MS, false)[0]!)
  expect(hops.every(pose => pose.arms === 'up' && pose.face === 'happy')).toBe(true)
  expect(Math.max(...hops.map(pose => pose.hop ?? 0))).toBeGreaterThanOrEqual(2)
  expect(posesOf(plan, mates, grewAt + 10 * SECOND, false)[0]?.hop ?? 0).toBe(0)
})

test('a friend walks in whole from the nearer edge, then works at its station without idling, even while its agent waits', () => {
  const mates = matesOf(crew(3), {}, T0 + 2 * SECOND, 44)
  const plan = crewFor(44, 40, mates)
  const w = BUILDS[plan.build].w
  for (const [i, m] of mates.entries()) {
    const first = posesOf(plan, mates, m.startTime, false)[i]!
    expect(first.x === 0 || first.x === 88 - w ? 'at an edge' : `${first.x}`).toBe('at an edge')
    expect(first.legs).toBe('stride')
    const later = posesOf(plan, mates, m.startTime + MINUTE, false)[i]!
    expect(later.x).toBe(plan.slots[i]!.x)
  }
  const waiting = mates.map(one => ({ ...one, state: 'waiting' as const }))
  for (let t = MINUTE; t < 3 * MINUTE; t += 7 * SECOND) {
    for (const pose of posesOf(plan, mates, T0 + t, false)) expect(pose?.chore === undefined ? 'idle' : 'working').toBe('working')
    for (const pose of posesOf(plan, waiting, T0 + t, false)) {
      expect(pose?.chore === undefined ? 'idle' : 'working').toBe('working')
      expect(pose?.legs).not.toBe('sit')
    }
  }
})

test('their chores are growing work matched to the fern: tending it as it grows, watering and propping it as it wilts, sweeping clippings at a pruning, replanting after', () => {
  const mates = matesOf(crew(8), {}, T0, 44)
  const plan = crewFor(44, 40, mates)
  const chores = (need: Need) => new Set(Array.from({ length: 40 }, (_, k) => posesOf(plan, mates, T0 + MINUTE + k * 7 * SECOND, false, need)).flat().map(pose => pose?.chore))
  const growing = chores(needOf(grownTo(GARDEN, 55)))
  for (const chore of ['water', 'mist', 'unroll', 'soil', 'tie']) expect(growing.has(chore as Pose['chore'])).toBe(true)
  expect(growing.has('sweep')).toBe(false)
  const wilting = chores(needOf(grownTo(GARDEN, 90)))
  for (const chore of ['water', 'tie']) expect(wilting.has(chore as Pose['chore'])).toBe(true)
  expect(wilting.has('unroll')).toBe(false)
  expect([...chores(needOf(pruneTo(grownTo(GARDEN, 90), 10)))]).toEqual(['sweep'])
  const young = chores(needOf(grownTo(GARDEN, 10)))
  expect(young.has('soil')).toBe(true)
  expect(young.has('tie')).toBe(false)
})

test('the fern answers where they work: new growth greens the fronds nearest them, dew beads where they mist, and it perks up while they water', () => {
  const garden = grownTo(GARDEN, 55)
  const mates = matesOf(crew(3), {}, T0, 44)
  const plan = crewFor(44, 40, mates)
  const idle = plan.slots.map((slot): Pose => ({ x: slot.x, facing: slot.facing, legs: 'stand', face: 'open', gx: 0, gy: 0, arms: 'rest', lean: 0 }))
  const count = (art: ReturnType<typeof drawCrew>, tone: typeof SPROUT) => art.flat().filter(([, one]) => one === tone).reduce((sum, [run]) => sum + Array.from(run).length, 0)
  const resting = drawCrew(garden, { plan, mates, poses: idle })
  const watering = drawCrew(garden, { plan, mates, poses: idle.map(pose => ({ ...pose, arms: 'pour', tool: 'pour', chore: 'water', beat: 0 })) })
  expect(count(watering, SPROUT)).toBeGreaterThan(count(resting, SPROUT))
  const misting = drawCrew(garden, { plan, mates, poses: idle.map(pose => ({ ...pose, arms: 'mist', tool: 'mister', chore: 'mist', beat: 1 })) })
  expect(count(misting, SPROUT)).toBeGreaterThan(count(resting, SPROUT))
})

test('a finished friend stretches and waves, then after a beat walks off and is gone, and its track fills', () => {
  const start = T0
  const end = T0 + 2 * MINUTE
  const board = [card(0, { startTime: start, outcome: 'done', finishedAt: end, mood: 'fluffed' })]
  const mates = matesOf(board, { a0: { names: ['A', 'B'], reached: [true, false] } }, end, 44)
  expect(mates[0]).toMatchObject({ reached: 2, total: 2, label: 'fluffed' })
  const plan = crewFor(44, 40, mates)
  const at = (ms: number) => posesOf(plan, mates, end + ms, false)[0]
  expect(at(0)?.arms).toBe('up')
  expect(['wave', 'wag']).toContain(at(1500)?.arms)
  expect(at(3000)?.legs).toBe('stand')
  expect(at(5000)?.legs).toBe('stride')
  expect(at(leaveMs(44))).toBeUndefined()
  expect(matesOf(board, {}, end + leaveMs(44) + SECOND, 44)).toEqual([])
})

test('a wilted friend sits quietly, never waves or stretches, then walks off, its word in ember', () => {
  const end = T0 + MINUTE
  const board = [card(0, { outcome: 'failed', finishedAt: end, mood: 'sunscorched' })]
  const mates = matesOf(board, {}, end, 44)
  const plan = crewFor(44, 40, mates)
  const poses = Array.from({ length: 30 }, (_, k) => posesOf(plan, mates, end + k * CREW_MS, false)[0])
  expect(poses.slice(0, 8).every(pose => pose?.legs === 'sit')).toBe(true)
  expect(poses.some(pose => pose?.arms === 'wave' || pose?.arms === 'up' || pose?.face === 'happy')).toBe(false)
  expect(posesOf(plan, mates, end + 5 * SECOND, false)[0]?.legs).toBe('stride')
  const legend = legendOf(plan, mates, end, true)
  expect(legend[0]?.find(([text]) => text === 'sunscorched')?.[1]).toBe(EMBER)
})

test('under reduced motion every friend holds still at its station, and the frame holds from one moment to the next', () => {
  const board = crew(8)
  const plans = plansFor(8)
  const mates = matesOf(board, plans, T0, 44)
  const plan = crewFor(44, 40, mates)
  for (const t of [0, 3 * SECOND, MINUTE, 7 * MINUTE]) {
    for (const [i, pose] of posesOf(plan, mates, T0 + t, true).entries()) {
      expect(pose?.x).toBe(plan.slots[i]?.x)
      expect(pose?.hop ?? 0).toBe(0)
    }
  }
  const first = text(paneLines(board, plans, 44, T0, 40, GARDEN, true))
  expect(text(paneLines(board, plans, 44, T0 + 5 * MINUTE, 40, GARDEN, true))).toEqual(first)
  // In a small pane a still friend is the tip gardener's size, in its own color, beside the small gardener.
  const small = paneLines(crew(2), {}, 30, T0, 22, GARDEN, true)
  show('two friends in a small pane, still', small)
  expect(crewFor(30, 22, matesOf(crew(2), {}, T0, 30)).build).toBe('tiny')
  expect(friendsIn(small)).toBe(2)
})

test('a friend leads with its task title, says the milestone it is on, and once it ends its word for how it ended', () => {
  const plan: Plan = { names: ['Read the code', 'Make the change', 'Run the tests'], reached: [true, false, false] }
  expect(titleOf(card(0), plan)).toBe(TASKS[0])
  expect(titleOf(card(0), { ...plan, title: 'Refined task' })).toBe('Refined task')
  expect(labelOf(card(0), plan)).toBe('Make the change')
  expect(labelOf(card(0), undefined)).toBe('')
  expect(labelOf(card(0, { outcome: 'done', mood: 'fluffed' }), plan)).toBe('fluffed')
  expect(labelOf(card(0, { outcome: 'failed', mood: 'sunscorched' }), plan)).toBe('sunscorched')
  const titled = mate({ title: 'CLI picker and fern pref', reached: 2, total: 5, label: 'Write CLI tests', model: 'opus' })
  expect(plain(trackOf(titled, 65, T0, true))).toBe(`${STILL_DOT} CLI picker and fern pref · 2/5 ${BAR_FULL.repeat(2)}${BAR_TRACK.repeat(3)} Write CLI tests · opus`)
  expect(plain(trackOf(titled, 41, T0, true))).toBe(`${STILL_DOT} CLI picker and fern pref · 2/5 Write C…`)
  expect(plain(trackOf(titled, 34, T0, true))).toBe(`${STILL_DOT} CLI picker and fern pref · 2/5`)
  expect(plain(trackOf(titled, 24, T0, true))).toBe(`${STILL_DOT} CLI picker and… · 2/5`)
  expect(plain(trackOf(titled, 8, T0, true))).toBe(`${STILL_DOT} 2/5`)
})

test('a friend keeps its color for its whole run, and a new one takes the first color nobody holds', () => {
  const board = [card(0, { color: 3 }), card(1, { color: undefined }), card(2, { color: 3 })]
  const mates = matesOf(board, {}, T0, 44)
  expect(mates.map(one => one.color)).toEqual([3, 0, 1])
  const later = matesOf([card(0, { color: 3, outcome: 'done', finishedAt: T0 }), ...board.slice(1)], {}, T0 + SECOND, 44)
  expect(later[0]?.color).toBe(3)
})

test('friends\' frames: 1, 3 and 8 friends helping in a 44 column pane, and 3 at different stages', () => {
  for (const n of [1, 3, 8]) {
    const lines = paneLines(crew(n), plansFor(n), 44, T0 + MINUTE + 9 * SECOND, 30, grownTo(GARDEN, 55), false)
    show(`${n} friends helping, 44 by 30`, lines)
    expect(friendsIn(lines)).toBe(n)
  }
  const stages: Record<string, Plan> = { a0: { names: ['Read', 'Change', 'Test', 'Docs', 'Ship'], reached: [true, true, true, false, false] }, a2: { names: ['Search', 'Read'], reached: [false, false] } }
  const lines = paneLines([...crew(2), card(2, { outcome: 'done', finishedAt: T0 + MINUTE, mood: 'fluffed' })], stages, 44, T0 + MINUTE + SECOND, 30, grownTo(GARDEN, 40), false)
  show('3 friends at different stages', lines)
  const out = text(lines).join('\n')
  expect(out).toContain('3/5')
  expect(out).toContain('2/2')
  expect(out).toContain(BAR_HALF)
})

test('a working friend\'s track opens on the coil in its color, stepping with the crew\'s frames and no faster', () => {
  const tone = CREW[2]!
  const one = mate({ reached: 1, total: 4 })
  const glyphs = Array.from({ length: SPINNER.length }, (_, k) => trackOf(one, 40, T0 + k * CREW_MS, false)[0]!)
  expect(glyphs.every(([, color]) => color === tone)).toBe(true)
  // A full turn of the coil, one glyph a frame, in the coil's own order.
  const start = SPINNER.indexOf(glyphs[0]![0])
  expect(start).toBeGreaterThanOrEqual(0)
  expect(glyphs.map(([text]) => text)).toEqual(SPINNER.map((_, k) => SPINNER[(start + k) % SPINNER.length]))
  // Within a frame it holds, so nothing ticks between the crew timer's frames.
  expect(markOf(one, T0 + 10, false)).toEqual(markOf(one, T0 + CREW_MS - 10, false))
  expect(trackOf(one, 40, T0, false)[1]).toEqual([' ', undefined])
})

test('a waiting friend holds the coil still, a done one shows a check in its color and a wilted one a dim cross, none of them moving', () => {
  const tone = CREW[2]!
  const at = (over: Partial<Mate>, isStill = false) => new Set([0, 1, 2, 5, 9].map(k => JSON.stringify(markOf(mate(over), T0 + k * CREW_MS, isStill))))
  expect(at({ state: 'waiting' })).toEqual(new Set([JSON.stringify([STILL_COIL, tone])]))
  expect(at({ state: 'done' })).toEqual(new Set([JSON.stringify([DONE_MARK, tone])]))
  expect(at({ state: 'failed' })).toEqual(new Set([JSON.stringify([WILT_MARK, DIM])]))
  expect(plain(trackOf(mate({ state: 'failed', reached: 2, total: 5, label: 'sunscorched' }), 40, T0, false)).startsWith(`${WILT_MARK} 2/5`)).toBe(true)
})

test('under reduced motion a working or waiting friend\'s mark is a still dot in its color', () => {
  const tone = CREW[2]!
  for (const state of ['working', 'waiting'] as const) {
    const marks = new Set([0, 1, 2, 7].map(k => JSON.stringify(markOf(mate({ state }), T0 + k * CREW_MS, true))))
    expect(marks).toEqual(new Set([JSON.stringify([STILL_DOT, tone])]))
  }
  expect(markOf(mate({ state: 'done' }), T0, true)).toEqual([DONE_MARK, tone])
  expect(markOf(mate({ state: 'failed' }), T0, true)).toEqual([WILT_MARK, DIM])
})

test('every mark is one cell and a gap, so each track\'s count starts in the same column whatever its agent is doing', () => {
  for (const glyph of [...SPINNER, STILL_COIL, STILL_DOT, DONE_MARK, WILT_MARK]) expect(cellsOf(glyph)).toBe(1)
  const states = ['working', 'waiting', 'done', 'failed'] as const
  const mates = states.map((state, i) => mate({ id: `a${i}`, color: i, state, reached: state === 'done' ? 3 : 1, total: 3, label: 'Read the code' }))
  for (const isStill of [false, true]) {
    const plan = crewFor(44, 40, mates)
    const legend = legendOf(plan, mates, T0 + 3 * CREW_MS, isStill)
    const share = Math.floor((plan.cells - 2) / plan.perRow)
    const columns = legend.flatMap(row => {
      const line = row.map(([text]) => text).join('')
      return Array.from({ length: plan.perRow }, (_, k) => line.slice(1 + k * share, 1 + (k + 1) * share)).filter(one => one.trim() !== '').map(one => one.search(/\d/))
    })
    expect(columns.length).toBe(states.length)
    expect(new Set(columns)).toEqual(new Set([2]))
  }
})

test('the mark goes before the count is ever cut, and every track fits its share from the narrowest pane up', () => {
  const states = ['working', 'waiting', 'done', 'failed'] as const
  for (const state of states) {
    for (const total of [0, 3, 12]) {
      const one = mate({ state, reached: state === 'done' ? total : Math.min(1, total), total, label: 'Find the timer API' })
      const count = `${one.reached}/${one.total}`
      for (let cells = 1; cells <= 60; cells++) {
        for (const isStill of [false, true]) {
          const track = trackOf(one, cells, T0 + 3 * CREW_MS, isStill)
          const line = plain(track)
          expect(cellsOf(line) <= cells ? 'fits' : `${state} ${total} at ${cells}: ${line}`).toBe('fits')
          if (total === 0) continue
          // The count is whole wherever it fits, and the mark is there only beside the whole count.
          if (cellsOf(count) <= cells) expect(line.includes(count) ? 'whole' : `${cells}: ${line}`).toBe('whole')
          const mark = markOf(one, T0 + 3 * CREW_MS, isStill)
          if (cellsOf(count) + 2 > cells) expect(line.startsWith(`${mark[0]} `) ? `${cells}: ${line}` : 'no mark').toBe('no mark')
          else expect(track[0]).toEqual(mark)
        }
      }
    }
  }
  // In the narrowest pane each friend keeps its mark, truncated title and count side by side.
  for (const n of [1, 3]) {
    const board = crew(n)
    const plans = Object.fromEntries(board.map(one => [one.id, { names: ['A', 'B', 'C', 'D', 'E'], reached: [true, true, true, false, false] }]))
    const lines = text(paneLines(board, plans, WIDTHS[0]!, T0 + MINUTE, 30, GARDEN, true))
    const plan = crewFor(WIDTHS[0]!, 30, matesOf(board, plans, T0, WIDTHS[0]!))
    for (const line of lines.slice(2, 2 + plan.legend)) {
      expect(line).toContain(STILL_DOT)
      expect(line).toContain('3/5')
    }
  }
})
