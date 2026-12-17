import { expect, test } from 'claude-code/testing'
import { BUILDS, CREW_MAX, CREW_MS, crewPlan, labelOf, leaveMs, matesOf, posesOf, progressOf } from '../hooks/crew'
import type { CrewPlan, Mate } from '../hooks/crew'
import { GARDEN, SPROUT_SIZE, sproutOf } from '../hooks/garden'
import type { Gardener } from '../hooks/garden'
import { crewFor, crewRows, paneLines } from '../hooks/register'
import type { Lines } from '../hooks/register'
import { BACKGROUND, BUDDY, CREW, CROZIER, DIM, EMBER, FROND, SPROUT, TIP, ansiHex, cellsOf, fit, hsv, paint } from '../hooks/tokens'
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

// The friends on screen, by their colors: each friend, its fern and its words are drawn in its own color.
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

test('1, 3 and 8 agents are a friend each, every one in its own color, under the big gardener, and 12 are eight friends and a +4', () => {
  for (const n of [1, 3, 8, 12]) {
    const lines = paneLines(crew(n), {}, 44, T0 + 30 * SECOND, 40, GARDEN, false)
    show(`${n} agents`, lines)
    expect(lines.length).toBe(40)
    expect(friendsIn(lines)).toBe(Math.min(n, 8))
    const out = text(lines)
    expect(out[0]).toContain(`${n} unfurling`)
    // The big gardener's garden is on top, the beds under it.
    const plan = crewFor(44, 40, matesOf(crew(n), {}, T0, 44))
    expect(plan.main?.rows).toBeGreaterThanOrEqual(20)
    expect(plan.build).toBe('mini')
    expect(plan.slots.length).toBe(Math.min(n, 8))
    expect(out.at(-1)?.trim()).toBe(n > 8 ? `+${n - 8}` : '')
    // Every friend says what it is on.
    for (const [i] of plan.slots.entries()) expect(out.join('\n')).toContain(fit(TASKS[i]!, plan.slots[i]!.label.cells).replace('…', ''))
  }
})

test('a friend says the milestone it is on, else its task, cut to its plot, and once it ends its word for how it ended', () => {
  const plan: Plan = { names: ['Read the code', 'Make the change', 'Run the tests'], reached: [true, false, false] }
  expect(labelOf(card(0), plan)).toBe('Make the change')
  expect(labelOf(card(0), { ...plan, reached: [true, true, true] })).toBe('Restyle the countdown')
  expect(labelOf(card(0), undefined)).toBe('Restyle the countdown')
  expect(labelOf(card(0, { description: '', type: 'reviewer' }), undefined)).toBe('reviewer')
  expect(labelOf(card(0, { outcome: 'done', mood: 'frond and proud' }), plan)).toBe('frond and proud')
  expect(labelOf(card(0, { outcome: 'failed', mood: 'slug-nibbled' }), plan)).toBe('slug-nibbled')
  // A long line is cut with an ellipsis to its plot, and every line is drawn whole: nothing past it is clipped.
  const long = [card(0, { description: 'Deep dive into the Washington appellate record and its every footnote' }), card(1), card(2)]
  for (const cells of [24, 32, 44, 60]) {
    const lines = paneLines(long, {}, cells, T0, 40, GARDEN, true)
    const mates = matesOf(long, {}, T0, cells)
    const plan = crewFor(cells, 40, mates)
    for (const [i, slot] of plan.slots.entries()) {
      const shown = fit(mates[i]!.label, slot.label.cells)
      expect(cellsOf(shown)).toBeLessThanOrEqual(slot.label.cells)
      expect(text(lines)[slot.label.row + 2]).toContain(shown)
      if (i === 0) expect(shown.endsWith('…')).toBe(true)
    }
  }
})

// Every friend's plot and line: inside the pane, apart from each other, fern and friend inside the plot.
function checkPlan(plan: CrewPlan) {
  const size = BUILDS[plan.build]
  const fern = SPROUT_SIZE[plan.build]
  expect(fern.tall).toBe(size.fern)
  expect(fern.reach).toBe(size.reach)
  for (const [i, slot] of plan.slots.entries()) {
    const bed = plan.beds[slot.bed]!
    expect(slot.x).toBeGreaterThanOrEqual(0)
    expect(slot.x + slot.w).toBeLessThanOrEqual(plan.cells * 2)
    expect(slot.fern - size.reach).toBeGreaterThanOrEqual(slot.x)
    expect(slot.home).toBeGreaterThan(slot.fern + size.reach)
    expect(slot.home + size.w).toBeLessThanOrEqual(slot.x + slot.w)
    expect(slot.home % 2).toBe(0)
    // The line sits over the bed, clear of the friend's head and the fern's tips, inside the pane's gutters.
    expect(slot.label.row).toBe(bed.row)
    expect(bed.ground - size.tall).toBeGreaterThanOrEqual((bed.row + 1) * 4)
    expect(bed.ground - size.fern).toBeGreaterThanOrEqual((bed.row + 1) * 4)
    expect(slot.label.from).toBeGreaterThanOrEqual(1)
    expect(slot.label.from + slot.label.cells).toBeLessThanOrEqual(plan.cells - 1)
    for (const other of plan.slots.slice(i + 1)) {
      if (other.bed !== slot.bed) continue
      expect(other.x).toBeGreaterThanOrEqual(slot.x + slot.w)
      expect(other.label.from).toBeGreaterThanOrEqual(slot.label.from + slot.label.cells)
    }
  }
  for (const [b, bed] of plan.beds.entries()) {
    expect(bed.row).toBeGreaterThanOrEqual(plan.main?.rows ?? 0)
    if (b > 0) expect(bed.row).toBeGreaterThan(Math.floor(plan.beds[b - 1]!.ground / 4))
  }
  expect(Math.floor((plan.beds.at(-1)?.ground ?? 0) / 4)).toBeLessThan(plan.rows - 1)
}

test('the scene fits every pane size: every row and cell inside the pane, each plot and its line apart, and +n for friends that do not fit', () => {
  for (const cells of WIDTHS) {
    for (const height of HEIGHTS) {
      for (const n of [1, 2, 3, 5, 8, 12]) {
        const board = crew(n)
        const mates = matesOf(board, {}, T0, cells)
        const plan = crewFor(cells, height, mates)
        checkPlan(plan)
        expect(plan.slots.length + plan.more).toBe(n)
        expect(plan.slots.length).toBeLessThanOrEqual(8)
        if (plan.main !== undefined) {
          expect(plan.main.rows).toBeGreaterThanOrEqual(7)
          expect(plan.main.cells).toBe(cells)
          const isBig = plan.main.cells >= 30 && plan.main.rows >= 20
          if (plan.slots.length > 0) expect(plan.build).toBe(isBig ? 'mini' : 'tiny')
        }
        for (const at of [0, 7 * SECOND, 31 * SECOND]) {
          const lines = paneLines(board, {}, cells, T0 + at, height, GARDEN, false)
          expect(lines.length).toBeLessThanOrEqual(height)
          for (const row of text(lines)) expect(cellsOf(row)).toBeLessThanOrEqual(cells)
          expect(friendsIn(lines)).toBe(plan.slots.length)
          if (plan.more > 0) expect(text(lines).join('\n')).toContain(`+${plan.more}`)
          if (plan.main !== undefined) expect(lines.length).toBe(height)
        }
      }
    }
  }
  // A typical docked pane holds all eight at once, a short one fewer, the rest counted.
  expect(crewPlan(44, 38, 8).slots.length).toBe(8)
  expect(crewPlan(44, 38, 8).build).toBe('mini')
  expect(crewPlan(24, 14, 8).build).toBe('tiny')
  expect(crewPlan(24, 14, 8).more).toBeGreaterThan(0)
})

function overlap(a: Gardener, b: Gardener, w: number) {
  return Math.max(0, Math.min(a.x + w, b.x + w) - Math.max(a.x, b.x))
}

test('friends walk calmly between their ferns, never stand on each other, and stay in the scene', () => {
  for (const [cells, height] of [[44, 40], [60, 40], [30, 22]] as const) {
    const board = crew(8)
    const mates = matesOf(board, {}, T0, cells)
    const plan = crewFor(cells, height, mates)
    const w = BUILDS[plan.build].w
    const trips = new Set<string>()
    let last: Array<Gardener | undefined> = []
    for (let t = 0; t < 4 * MINUTE; t += CREW_MS) {
      const poses = posesOf(plan, mates, T0 + t, false)
      for (const [i, pose] of poses.entries()) {
        expect(pose).toBeDefined()
        if (pose === undefined) continue
        expect(pose.x).toBeGreaterThanOrEqual(0)
        expect(pose.x + w).toBeLessThanOrEqual(cells * 2)
        const slot = plan.slots[i]!
        if (pose.x !== slot.home) trips.add(`${i}:${pose.x < slot.home ? 'round' : 'visit'}`)
        // One dot a frame at most.
        const before = last[i]
        if (before !== undefined) expect(Math.abs(pose.x - before.x)).toBeLessThanOrEqual(1)
        for (const other of poses.slice(i + 1)) {
          if (other === undefined || plan.slots[poses.indexOf(other)]?.bed !== slot.bed) continue
          expect(overlap(pose, other, w)).toBeLessThanOrEqual(2)
        }
      }
      last = poses
    }
    // Nothing but the friends' words is ever drawn on a line's row, whatever the friends are doing.
    for (let t = 0; t < MINUTE; t += 4 * CREW_MS) {
      const lines = crewRows(plan, mates, T0 + t, GARDEN, false)
      for (const [i, slot] of plan.slots.entries()) {
        const row = lines[slot.label.row] ?? []
        expect(row.filter(one => one.text.trim() !== '').every(one => /^[^⠀-⣿]+$/u.test(one.text))).toBe(true)
        expect(text(lines)[slot.label.row]).toContain(fit(mates[i]!.label, slot.label.cells))
      }
    }
    // Over a few minutes they go visiting and walk round their own ferns.
    expect([...trips].some(one => one.endsWith('visit'))).toBe(true)
    expect([...trips].some(one => one.endsWith('round'))).toBe(true)
  }
})

test('a friend under the big gardener looks up and waves as it passes over', () => {
  const board = crew(3)
  const mates = matesOf(board, {}, T0, 44)
  const plan = crewFor(44, 40, mates)
  const slot = plan.slots[0]!
  const w = BUILDS[plan.build].w
  let waved = 0
  for (let t = 0; t < MINUTE; t += CREW_MS) {
    const pose = posesOf(plan, mates, T0 + t, false, slot.home + w / 2)[0]!
    if (pose.x === slot.home && pose.gy === -1 && (pose.arms === 'wave' || pose.arms === 'wag')) waved += 1
  }
  expect(waved).toBeGreaterThan(0)
  for (let t = 0; t < MINUTE; t += CREW_MS) expect(posesOf(plan, mates, T0 + t, false, 2 * 44 - 1)[0]?.gy).not.toBe(-1)
})

test('each fern grows with its agent: the share of milestones reached, else time easing toward full but never there, full once done', () => {
  const plan: Plan = { names: ['A', 'B', 'C', 'D'], reached: [true, true, false, false] }
  expect(progressOf(card(0), plan, T0)).toBe(0.5)
  expect(progressOf(card(0), { ...plan, reached: [true, true, true, true] }, T0)).toBe(1)
  let before = -1
  for (const minutes of [0, 1, 3, 10, 60, 600]) {
    const share = progressOf(card(0, { startTime: T0 }), undefined, T0 + minutes * MINUTE)
    expect(share).toBeGreaterThanOrEqual(before)
    expect(share).toBeLessThan(0.9)
    before = share
  }
  expect(before).toBeGreaterThan(0.8)
  expect(progressOf(card(0, { outcome: 'done', finishedAt: T0 }), undefined, T0)).toBe(1)
  // A fern of more dots, standing taller, as it grows, with croziers still curled until it is full.
  for (const build of ['mini', 'tiny'] as const) {
    const heights = [0, 0.25, 0.5, 0.75, 1].map(share => Math.min(...sproutOf(build, share).map(p => p.y)))
    for (let i = 1; i < heights.length; i++) expect(heights[i]!).toBeLessThanOrEqual(heights[i - 1]!)
    expect(sproutOf(build, 1).length).toBeGreaterThan(sproutOf(build, 0).length)
    for (const share of [0, 0.5, 1]) {
      for (const p of sproutOf(build, share)) {
        expect(p.y).toBeLessThan(0)
        expect(p.y).toBeGreaterThanOrEqual(-SPROUT_SIZE[build].tall)
        expect(Math.abs(p.x)).toBeLessThanOrEqual(SPROUT_SIZE[build].reach)
      }
    }
  }
})

// A board with one friend still at work and one that has just ended, `ended` ms ago.
function ending(outcome: 'done' | 'failed', ended: number) {
  const board = [card(0, { outcome, mood: outcome === 'done' ? 'frond and proud' : 'slug-nibbled', finishedAt: T0 }), card(1)]
  return { board, now: T0 + ended }
}

test('a finished friend\'s fern shows complete, it stretches and waves, then after a beat walks off and is gone', () => {
  const seen = new Set<string>()
  let left = -1
  let x: number | undefined
  for (let t = 0; t < leaveMs(44) + 2 * SECOND; t += CREW_MS) {
    const { board, now } = ending('done', t)
    const mates = matesOf(board, {}, now, 44)
    if (mates.length < 2) {
      left = t
      break
    }
    expect(mates[0]?.progress).toBe(1)
    expect(mates[0]?.label).toBe('frond and proud')
    const pose = posesOf(crewFor(44, 40, mates), mates, now, false)[0]
    if (pose === undefined) {
      seen.add('gone')
      continue
    }
    if (pose.arms === 'up') seen.add('stretch')
    if (pose.arms === 'wave' || pose.arms === 'wag') seen.add('wave')
    if (pose.legs === 'stride') seen.add('walk')
    // It walks off two dots a frame, at the big gardener's own pace.
    if (x !== undefined) expect(Math.abs(pose.x - x)).toBeLessThanOrEqual(2)
    x = pose.x
    expect(pose.legs).not.toBe('sit')
  }
  expect([...seen].sort()).toEqual(['gone', 'stretch', 'walk', 'wave'])
  // Its plot goes once it has walked off, and the friend still at work stays.
  expect(left).toBeGreaterThan(5 * SECOND)
  expect(matesOf(ending('done', left).board, {}, ending('done', left).now, 44).map(one => one.id)).toEqual(['a1'])
  // Drawn, the complete fern and the word are in the friend's own color.
  const { board, now } = ending('done', SECOND)
  const lines = paneLines(board, {}, 44, now, 40, GARDEN, false)
  expect(text(lines).join('\n')).toContain('frond and proud')
  expect(colors(lines).has(paint(CREW[0]!))).toBe(true)
})

test('a wilted friend sits quietly by its drooping fern, never waves or stretches, then walks off', () => {
  const seen = new Set<string>()
  for (let t = 0; t < leaveMs(44); t += CREW_MS) {
    const { board, now } = ending('failed', t)
    const mates = matesOf(board, {}, now, 44)
    const pose = posesOf(crewFor(44, 40, mates), mates, now, false)[0]
    if (pose === undefined) {
      seen.add('gone')
      continue
    }
    expect(pose.arms).not.toBe('up')
    expect(pose.arms).not.toBe('wave')
    expect(pose.face).not.toBe('happy')
    if (pose.legs === 'sit') seen.add('sit')
    if (pose.legs === 'stride') seen.add('walk')
  }
  expect([...seen].sort()).toEqual(['gone', 'sit', 'walk'])
  // The fern droops in dim and the word is in ember, and the friend's own color is gone from its fern and its word.
  const { board, now } = ending('failed', 4 * SECOND)
  const mates = matesOf(board, {}, now, 44)
  const plan = crewFor(44, 40, mates)
  const lines = crewRows(plan, mates, now, GARDEN, false)
  const row = lines[plan.slots[0]!.label.row]!
  expect(row.find(one => one.text.includes('slug-nibbled'))?.color).toBe(paint(EMBER))
  const fernRows = lines.slice(plan.beds[0]!.row + 1, Math.floor(plan.beds[0]!.ground / 4))
  const left = fernRows.flatMap(cells => cells.filter(one => one.text.trim() !== ''))
  expect(left.some(one => one.color === paint(DIM))).toBe(true)
})

test('under reduced motion every friend stands still at home by its fern, and the frame holds from one moment to the next', () => {
  const plans: Record<string, Plan> = Object.fromEntries(crew(8).map((one, i) => [one.id, { names: ['A', 'B', 'C', 'D'], reached: [0, 1, 2, 3].map(k => k < i % 5) }]))
  const board = crew(8)
  const mates = matesOf(board, plans, T0, 44)
  const plan = crewFor(44, 40, mates)
  for (const t of [0, 3 * SECOND, MINUTE, 7 * MINUTE]) {
    const poses = posesOf(plan, mates, T0 + t, true)
    for (const [i, pose] of poses.entries()) {
      expect(pose?.x).toBe(plan.slots[i]?.home)
      expect(pose?.legs).toBe('stand')
      expect(pose?.arms).toBe('rest')
    }
  }
  const first = text(paneLines(board, plans, 44, T0, 40, GARDEN, true))
  expect(text(paneLines(board, plans, 44, T0 + 5 * MINUTE, 40, GARDEN, true))).toEqual(first)
  // Every friend's line reads in full in the still frame.
  for (const [i, slot] of plan.slots.entries()) expect(first[slot.label.row + 2]).toContain(fit(mates[i]!.label, slot.label.cells))
  // In a small pane a still friend is the tip gardener itself, in its own color.
  const small = paneLines(crew(2), {}, 30, T0, 22, GARDEN, true)
  show('two friends in a small pane, still', small)
  const smallPlan = crewFor(30, 22, matesOf(crew(2), {}, T0, 30))
  const body = small.slice(2 + (smallPlan.main?.rows ?? 0))
  const cells = body.flatMap(row => row.flatMap(one => Array.from(one.text).map(char => ({ char, color: one.color }))))
  expect(text(body).join('\n').split(TIP).length - 1).toBe(2)
  expect(cells.filter(one => one.char === '⢞').map(one => one.color).sort()).toEqual([paint(CREW[0]!), paint(CREW[1]!)].sort())
})

test('a friend keeps its color for its whole run, and a new one takes the first color nobody holds', () => {
  const board = [card(0, { color: 3 }), card(1, { color: undefined }), card(2, { color: 3 })]
  const mates = matesOf(board, {}, T0, 44)
  expect(mates.map(one => one.color)).toEqual([3, 0, 1])
  const later = matesOf([card(0, { color: 3, outcome: 'done', finishedAt: T0 }), ...board.slice(1)], {}, T0 + SECOND, 44)
  expect(later[0]?.color).toBe(3)
})

test('friends\' frames: 1, 3 and 8 agents in a 44 column pane', () => {
  const plans = (n: number): Record<string, Plan> => Object.fromEntries(crew(n).map((one, i) => [one.id, { names: ['Read the code', 'Make the change', 'Run the tests', 'Write it up'], reached: [0, 1, 2, 3].map(k => k < i % 4) }]))
  for (const n of [1, 3, 8]) {
    const lines = paneLines(crew(n), plans(n), 44, T0 + 20 * SECOND, 40, GARDEN, true)
    show(`${n} friends, 44 by 40`, lines)
    expect(friendsIn(lines)).toBe(n)
  }
})
