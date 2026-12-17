import { expect, test } from 'claude-code/testing'
import { BUILDS, CHEER_MS, CREW_MAX, CREW_MS, labelOf, leaveMs, matesOf, posesOf, progressOf } from '../hooks/crew'
import type { CrewPlan, Mate, Need, Pose } from '../hooks/crew'
import { GARDEN, SWAY_MS, TINY_NODES, bubblesOf, drawCrew, grownTo, needOf, pruneTo, sprigOf } from '../hooks/garden'
import { crewFor, paneLines } from '../hooks/register'
import type { Lines } from '../hooks/register'
import { THINKING, boxOf } from '../hooks/thoughts'
import type { Box, Call } from '../hooks/thoughts'
import { BACKGROUND, BUDDY, CREW, CROZIER, DIM, EMBER, FROND, SPROUT, ansiHex, cellsOf, hsv, paint } from '../hooks/tokens'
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

test('0, 1, 3, 8 and 12 agents share the big gardener\'s scene: a friend each in its own color on his ground, as many as fit, the rest a +n, and no rows of words over it', () => {
  for (const n of [0, 1, 3, 8, 12]) {
    const board = crew(n)
    const lines = paneLines(board, plansFor(n), 44, T0 + MINUTE, 40, GARDEN, false)
    show(`${n} agents`, lines)
    expect(lines.length).toBe(40)
    const mates = matesOf(board, plansFor(n), T0, 44)
    const plan = crewFor(44, 40, mates)
    expect(friendsIn(lines)).toBe(plan.slots.length)
    if (n === 0) continue
    const out = text(lines)
    expect(out[0]).toContain(`${n} unfurling`)
    // No track rows: the scene fills every row under the header, and there is one ground, the big gardener's.
    expect(plan.main?.rows).toBe(38)
    expect(plan.slots.length).toBe(Math.min(n, n <= 3 ? n : plan.slots.length))
    expect(plan.slots.length).toBeGreaterThanOrEqual(Math.min(n, 3))
    expect(out.join('\n')).not.toMatch(/\d\/\d/)
    expect(out[2]?.trim() === '' || /^[\s⠀-⣿]*$/u.test(out[2] ?? '') ? 'no words' : out[2]).toBe('no words')
    if (n > plan.slots.length) expect(out.at(-1)).toContain(` +${n - plan.slots.length} `)
    else expect(out.at(-1)).not.toContain('+')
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

// Each friend thinking of a call, a milestone or nothing, the newest calls last.
function mindsFor(n: number, now: number): Record<string, readonly Call[]> {
  const words = ['Read garden.ts', 'grep milestones', 'Edit crew.ts', 'Run tests', 'Fetch schwab docs', 'Search the web', 'git status', 'Write DESIGN.md']
  return Object.fromEntries(crew(n).flatMap((one, i) => (i % 3 === 2 ? [] : [[one.id, [{ text: words[i % words.length]!, at: now - 200 * (n - i) }]]])))
}

function meets(a: Box, b: Box, gap = 0) {
  return a.left <= b.right + gap && b.left <= a.right + gap && a.top <= b.bottom && b.top <= a.bottom
}

test('the scene fits every pane size: every row whole and inside the pane, every bubble inside the scene, apart from every other and clear of everyone, and +n for friends that do not fit', () => {
  let bubbled = 0
  for (const cells of WIDTHS) {
    for (const rows of HEIGHTS) {
      for (const n of [1, 3, 8, 12]) {
        const board = crew(n)
        const now = T0 + MINUTE
        const minds = mindsFor(n, now)
        const lines = paneLines(board, plansFor(n), cells, now, rows, GARDEN, false, minds)
        expect(lines.length).toBeLessThanOrEqual(rows)
        for (const line of lines.slice(2)) expect(line.reduce((sum, one) => sum + cellsOf(one.text), 0) <= cells ? 'fits' : `${cells}x${rows}: ${line.map(one => one.text).join('')}`).toBe('fits')
        const mates = matesOf(board, plansFor(n), now, cells, minds, false)
        const plan = crewFor(cells, rows, mates)
        const shown = plan.slots.length
        if (n > shown) expect(text(lines).join('\n')).toContain(`+${n - shown}`)
        if (plan.main === undefined || shown === 0) continue
        expect(lines.length).toBe(rows)
        const { bubbles, blocked } = bubblesOf(GARDEN, { plan, mates, poses: posesOf(plan, mates, now, false), now, isStill: false })
        bubbled += bubbles.length
        const size = plan.main
        const all = bubbles.map(one => ({ one, parts: [boxOf(one), ...one.trail.map(p => ({ left: p.col, right: p.col, top: p.row, bottom: p.row }))] }))
        for (const [i, { one, parts }] of all.entries()) {
          const where = `${cells}x${rows} with ${n}: ${one.text}`
          for (const part of parts) {
            expect(part.left >= 0 && part.right < size.cells && part.top >= 0 && part.bottom < size.rows ? 'inside' : `${where} out of the scene`).toBe('inside')
            expect(blocked.some(box => meets(part, box)) ? `${where} covers someone` : 'clear').toBe('clear')
          }
          for (const other of all.slice(i + 1)) {
            const touch = parts.some(a => other.parts.some(b => meets(a, b, a === parts[0] && b === other.parts[0] ? 1 : 0)))
            expect(touch ? `${where} meets ${other.one.text}` : 'apart').toBe('apart')
          }
          // Its words are drawn whole, or a word at a time shorter, never cut through a word.
          expect(text(lines).join('\n')).toContain(one.text)
        }
        // The smallest scenes have no room for a bubble at all.
        if (size.rows < 9) expect(bubbles).toEqual([])
      }
    }
  }
  expect(bubbled).toBeGreaterThan(100)
})

test('at 1, 3, 8 and 12 agents the most recently busy friends get the bubbles, at least two once there are two', () => {
  for (const n of [1, 3, 8, 12]) {
    const now = T0 + 2 * MINUTE
    const minds = mindsFor(n, now)
    const mates = matesOf(crew(n), plansFor(n), now, 44, minds, false)
    const plan = crewFor(44, 40, mates)
    const { bubbles, blocked } = bubblesOf(GARDEN, { plan, mates, poses: posesOf(plan, mates, now, false), now, isStill: false })
    expect(bubbles.length).toBeGreaterThanOrEqual(Math.min(n, 2))
    // The newest call among the friends clear of the big gardener, who stands taller than any bubble, always has one.
    const [gardener, ...friends] = blocked
    const clear = mates.slice(0, plan.slots.length).filter((_, i) => friends[i]!.left > gardener!.right + 1)
    const newest = clear.reduce((best, one) => (one.activeAt > best.activeAt ? one : best))
    expect(bubbles.some(one => one.id === newest.id)).toBe(true)
  }
})

function mate(over: Partial<Mate> = {}): Mate {
  return { id: 'a1', color: 2, state: 'working', reached: 0, total: 0, label: 'Read the code', activeAt: T0, startTime: T0, ...over }
}

function plain(runs: ReadonlyArray<readonly [string, unknown]>) {
  return runs.map(([text]) => text).join('')
}

// A sprig's dots by part, counted.
function sprigCount(build: 'mini' | 'tiny', over: Partial<Mate>, now = T0, isStill = true) {
  const sprig = sprigOf(build, { reached: 0, total: 0, state: 'working', ...over }, now, isStill)
  return { leaves: sprig.leaves.length, buds: sprig.buds.length, stem: sprig.stem.length, sprig }
}

test('a friend\'s sprig has a node for each milestone, a leaf on each one reached and a bud on the rest, at none, some and all', () => {
  // Each leaf is two dots reaching out and up, each bud one dot by the stem.
  expect(sprigCount('mini', { total: 4 })).toMatchObject({ leaves: 0, buds: 4 })
  expect(sprigCount('mini', { reached: 2, total: 4 })).toMatchObject({ leaves: 4, buds: 2 })
  expect(sprigCount('mini', { reached: 4, total: 4 })).toMatchObject({ leaves: 8, buds: 0 })
  expect(sprigCount('mini', { reached: 12, total: 12 })).toMatchObject({ leaves: 24, buds: 0 })
  // The stem rises a node every other dot, so the count reads from its height.
  expect(sprigCount('mini', { total: 4 }).stem).toBe(9)
  expect(sprigCount('mini', { total: 7 }).stem).toBe(15)
  const leaf = sprigCount('mini', { reached: 1, total: 3 }).sprig.leaves
  expect(leaf[1]!.y).toBe(leaf[0]!.y - 1)
  expect(leaf[1]!.x).toBe(leaf[0]!.x - 1)
  // From what the board says, a finished agent has reached them all, and one with no plan has none to count.
  expect(progressOf(card(0, { outcome: 'done' }), { names: ['A', 'B'], reached: [true, false] })).toEqual({ reached: 2, total: 2 })
  expect(progressOf(card(0), { names: ['A', 'B', 'C'], reached: [true, false, false] })).toEqual({ reached: 1, total: 3 })
  expect(progressOf(card(0), undefined)).toEqual({ reached: 0, total: 0 })
})

test('with no milestones the sprig is a bud swaying gently on a short stem, no count, still under reduced motion', () => {
  const at = (ms: number, isStill = false) => JSON.stringify(sprigOf('mini', { reached: 0, total: 0, state: 'working' }, T0 + ms, isStill).buds)
  const seen = new Set(Array.from({ length: 8 }, (_, k) => at(k * SWAY_MS)))
  expect(seen.size).toBeGreaterThan(1)
  expect(sprigCount('mini', {}).leaves).toBe(0)
  expect(sprigCount('mini', {}).stem).toBe(3)
  // It sways slowly, the same for a whole step, and not at all held still.
  expect(at(SWAY_MS)).toBe(at(SWAY_MS + SWAY_MS - 1))
  expect(new Set(Array.from({ length: 8 }, (_, k) => at(k * SWAY_MS, true))).size).toBe(1)
})

test('a tiny friend\'s sprig is one cell: a node a dot, scaled to TINY_NODES, a leaf beside each reached, full only when all are', () => {
  expect(sprigCount('tiny', { total: 3 })).toMatchObject({ stem: 3, leaves: 0 })
  expect(sprigCount('tiny', { reached: 2, total: 3 })).toMatchObject({ stem: 3, leaves: 2 })
  expect(sprigCount('tiny', { reached: 12, total: 12 })).toMatchObject({ stem: TINY_NODES, leaves: TINY_NODES })
  expect(sprigCount('tiny', { reached: 11, total: 12 }).leaves).toBe(TINY_NODES - 1)
  expect(sprigCount('tiny', { reached: 1, total: 12 }).leaves).toBe(1)
  expect(sprigCount('tiny', {})).toMatchObject({ leaves: 0, buds: 1 })
  for (const one of [...sprigOf('tiny', { reached: 2, total: 9, state: 'working' }, T0, true).stem, ...sprigOf('tiny', { reached: 2, total: 9, state: 'working' }, T0, true).leaves]) {
    expect(one.x === -1 || one.x === -2 ? 'one cell' : `${one.x}`).toBe('one cell')
  }
})

test('a wilted friend\'s sprig droops gray: its leaves hang, its tip bends over, and it is drawn in dim', () => {
  const up = sprigOf('mini', { reached: 2, total: 4, state: 'working' }, T0, true)
  const down = sprigOf('mini', { reached: 2, total: 4, state: 'failed' }, T0, true)
  expect(down.leaves.length).toBe(up.leaves.length)
  expect(down.leaves[1]!.y).toBe(down.leaves[0]!.y + 1)
  expect(Math.min(...down.stem.map(p => p.x))).toBeLessThan(Math.min(...up.stem.map(p => p.x)))
  // Drawn: where the two differ, the wilted one is dim and the living one sprout green.
  const mates = matesOf([card(0)], {}, T0 + MINUTE, 60)
  const plan = crewFor(60, 30, mates)
  const pose: Pose = { x: plan.slots[0]!.x, facing: plan.slots[0]!.facing, legs: 'stand', face: 'open', gx: 0, gy: 0, arms: 'rest', lean: 0 }
  const living = drawCrew(GARDEN, { plan, mates: [{ ...mates[0]!, reached: 2, total: 4, state: 'working' }], poses: [pose], isStill: true })
  const wilted = drawCrew(GARDEN, { plan, mates: [{ ...mates[0]!, reached: 2, total: 4, state: 'failed', label: 'sunscorched' }], poses: [pose], isStill: true })
  const cellsOfArt = (art: ReturnType<typeof drawCrew>) => art.map(row => row.flatMap(([run, tone]) => Array.from(run).map(char => [char, tone] as const)))
  const [a, b] = [cellsOfArt(living), cellsOfArt(wilted)]
  let dim = 0
  a.forEach((row, y) => row.forEach(([char, tone], x) => {
    const other = b[y]?.[x]
    if (other === undefined || (other[0] === char && other[1] === tone) || /[a-z…]/.test(other[0]) || /[⠂⠆⠶]/.test(other[0])) return
    if (tone === SPROUT && other[1] === DIM) dim += 1
  }))
  expect(dim).toBeGreaterThan(0)
})

test('a milestone reached is a beat: a sparkle in its friend\'s color pops by the new leaf and its friend hops with a thumbs up, then it settles', () => {
  const grewAt = T0 + 5 * MINUTE
  const one = mate({ reached: 2, total: 4, grewAt })
  const mates = [one]
  const plan = crewFor(44, 40, mates)
  const pose: Pose = { x: plan.slots[0]!.x, facing: plan.slots[0]!.facing, legs: 'stand', face: 'open', gx: 0, gy: 0, arms: 'rest', lean: 0 }
  const tone = CREW[one.color]!
  const count = (art: ReturnType<typeof drawCrew>) => art.flat().filter(([, t]) => t === tone).reduce((sum, [run]) => sum + Array.from(run).filter(char => char !== ' ').length, 0)
  const sparkling = drawCrew(GARDEN, { plan, mates, poses: [pose], now: grewAt + CREW_MS, isStill: false })
  const settled = drawCrew(GARDEN, { plan, mates, poses: [pose], now: grewAt + 10 * SECOND, isStill: false })
  expect(count(sparkling)).toBeGreaterThan(count(settled))
  // Held still, there is no sparkle.
  expect(count(drawCrew(GARDEN, { plan, mates, poses: [pose], now: grewAt + CREW_MS, isStill: true }))).toBe(count(settled))
  expect(CHEER_MS).toBeLessThan(10 * SECOND)
  const hops = Array.from({ length: 10 }, (_, k) => posesOf(plan, mates, grewAt + k * CREW_MS, false)[0]!)
  expect(hops.every(p => p.arms === 'up' && p.face === 'happy')).toBe(true)
  expect(Math.max(...hops.map(p => p.hop ?? 0))).toBeGreaterThanOrEqual(2)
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

test('a finished friend stretches and waves with its sprig full, then after a beat walks off and is gone', () => {
  const start = T0
  const end = T0 + 2 * MINUTE
  const board = [card(0, { startTime: start, outcome: 'done', finishedAt: end, mood: 'fluffed' })]
  const mates = matesOf(board, { a0: { names: ['A', 'B'], reached: [true, false] } }, end, 44)
  expect(mates[0]).toMatchObject({ reached: 2, total: 2, label: 'fluffed' })
  expect(sprigOf('mini', mates[0]!, end, false).buds).toEqual([])
  const plan = crewFor(44, 40, mates)
  const at = (ms: number) => posesOf(plan, mates, end + ms, false)[0]
  expect(at(0)?.arms).toBe('up')
  expect(['wave', 'wag']).toContain(at(1500)?.arms)
  expect(at(3000)?.legs).toBe('stand')
  expect(at(5000)?.legs).toBe('stride')
  expect(at(leaveMs(44))).toBeUndefined()
  expect(matesOf(board, {}, end + leaveMs(44) + SECOND, 44)).toEqual([])
})

test('a wilted friend sits quietly, never waves or stretches, then walks off, its word in ember in a dim bubble', () => {
  const end = T0 + MINUTE
  const board = [card(0, { outcome: 'failed', finishedAt: end, mood: 'sunscorched' })]
  const mates = matesOf(board, {}, end, 44)
  const plan = crewFor(44, 40, mates)
  const poses = Array.from({ length: 30 }, (_, k) => posesOf(plan, mates, end + k * CREW_MS, false)[0])
  expect(poses.slice(0, 8).every(pose => pose?.legs === 'sit')).toBe(true)
  expect(poses.some(pose => pose?.arms === 'wave' || pose?.arms === 'up' || pose?.face === 'happy')).toBe(false)
  expect(posesOf(plan, mates, end + 5 * SECOND, false)[0]?.legs).toBe('stride')
  const art = drawCrew(GARDEN, { plan, mates, poses: posesOf(plan, mates, end, true), now: end, isStill: true })
  expect(art.flat().find(([run]) => run === 'sunscorched')?.[1]).toBe(EMBER)
  expect(art.flat().some(([run, tone]) => run.includes('⢎') && tone === DIM)).toBe(true)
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
  // Bubbles and sprigs are drawn still: a bubble names the milestone its friend is on, never a passing tool call.
  const minds = mindsFor(8, T0)
  const first = text(paneLines(board, plans, 44, T0, 40, GARDEN, true, minds))
  expect(text(paneLines(board, plans, 44, T0 + 5 * MINUTE, 40, GARDEN, true, mindsFor(8, T0 + 5 * MINUTE)))).toEqual(first)
  expect(first.join('\n')).toMatch(/Read the code|Make the change|Run the tests|Write it up/)
  expect(first.join('\n')).not.toContain('Read garden.ts')
  expect(matesOf(board, plans, T0, 44, minds, true).every(one => one.thought === undefined)).toBe(true)
  // In a small pane a still friend is the tip gardener's size, in its own color, beside the small gardener.
  const small = paneLines(crew(2), {}, 28, T0, 18, GARDEN, true)
  show('two friends in a small pane, still', small)
  expect(crewFor(28, 18, matesOf(crew(2), {}, T0, 28)).build).toBe('tiny')
  expect(friendsIn(small)).toBe(2)
})

test('while no tool runs a friend thinks of the milestone it is on, else just thinks, and once it ends its word for how it ended', () => {
  const plan: Plan = { names: ['Read the code', 'Make the change', 'Run the tests'], reached: [true, false, false] }
  expect(labelOf(card(0), plan)).toBe('Make the change')
  expect(labelOf(card(0), undefined)).toBe(THINKING)
  expect(labelOf(card(0), { ...plan, reached: [true, true, true] })).toBe(THINKING)
  expect(labelOf(card(0, { outcome: 'done', mood: 'fluffed' }), plan)).toBe('fluffed')
  expect(labelOf(card(0, { outcome: 'failed', mood: 'sunscorched' }), plan)).toBe('sunscorched')
})

test('a friend keeps its color for its whole run, and a new one takes the first color nobody holds', () => {
  const board = [card(0, { color: 3 }), card(1, { color: undefined }), card(2, { color: 3 })]
  const mates = matesOf(board, {}, T0, 44)
  expect(mates.map(one => one.color)).toEqual([3, 0, 1])
  const later = matesOf([card(0, { color: 3, outcome: 'done', finishedAt: T0 }), ...board.slice(1)], {}, T0 + SECOND, 44)
  expect(later[0]?.color).toBe(3)
})

test('friends\' frames: 1, 3 and 8 friends thinking in a 44 column pane and 8 in a 90 column one, and friends at different progress', () => {
  const now = T0 + MINUTE + 9 * SECOND
  for (const [n, cells, rows] of [[1, 44, 30], [3, 44, 30], [8, 44, 30], [8, 90, 36]] as const) {
    const minds = mindsFor(n, now)
    const lines = paneLines(crew(n), plansFor(n), cells, now, rows, grownTo(GARDEN, 55), false, minds)
    show(`${n} friends thinking, ${cells} by ${rows}`, lines)
    expect(friendsIn(lines)).toBe(crewFor(cells, rows, matesOf(crew(n), {}, now, cells)).slots.length)
    expect(text(lines).join('\n')).toMatch(/Read garden\.ts|grep milestones|Run tests|Fetch schwab docs|git status|Write DESIGN\.md/)
  }
  // Four milestones and none reached, two of four with a leaf just grown, no milestones, done and wilted.
  const stages: Record<string, Plan> = {
    a0: { names: ['Read', 'Change', 'Test', 'Docs'], reached: [false, false, false, false] },
    a1: { names: ['Read', 'Change', 'Test', 'Docs'], reached: [true, true, false, false], grewAt: now - SECOND },
    a3: { names: ['Search', 'Read', 'Write', 'Check', 'Ship'], reached: [true, true, true, true, true] },
    a4: { names: ['Map', 'Trim', 'Ship'], reached: [true, false, false] },
  }
  const board = [...crew(3), card(3, { outcome: 'done', finishedAt: now - SECOND, mood: 'fluffed' }), card(4, { outcome: 'failed', finishedAt: now - SECOND, mood: 'sunscorched' })]
  const lines = paneLines(board, stages, 90, now, 36, grownTo(GARDEN, 40), false, mindsFor(3, now))
  show('friends at different progress, 90 by 36', lines)
  expect(friendsIn(lines)).toBe(5)
  expect(text(lines).join('\n')).not.toMatch(/\d\/\d/)
})
