import { expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { EASE_MS, GARDEN, SCENE, SHRUB, WILT, act, drawGarden, easedTo, fernHeight, grownTo, heightOf, pruneTo, pruned, seeded, wiltOf, withPod } from '../hooks/garden'
import type { Art, Garden, Shot, Size } from '../hooks/garden'
import { paneLines, sceneFor } from '../hooks/register'
import { ASH, CROZIER, FROND, MOSS, SPROUT, STRAW, cellsOf } from '../hooks/tokens'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

// Set to print the fern at each stage while reviewing the look.
const SHOW = false

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const WINDOW = 200_000
const MODEL_LIMIT = 1_000_000
const PANE_ID = 'agents-pane'
const SIZES: Size[] = [
  { cells: 50, rows: 34 },
  { cells: 44, rows: 28 },
  { cells: 60, rows: 48 },
  { cells: 90, rows: 28 },
  { cells: 28, rows: 14 },
  { cells: SCENE.minCells, rows: SCENE.minRows },
]
const WIDTHS = [16, 20, 24, 28, 32, 40, 44, 50, 60, 72, 90, 120]
const HEIGHTS = [5, 7, 9, 12, 16, 20, 24, 30, 40, 50, 62]


function text(art: Art) {
  return art.map(row => row.map(([run]) => run).join(''))
}

// The cells drawn in each token, the gardener moved out of the way so only the fern and its world are counted.
function tones(garden: Garden, size: Size) {
  const art = drawGarden({ ...garden, me: { ...garden.me, x: 100_000 } }, size)
  const count = new Map<unknown, number>()
  for (const row of art) for (const [run, tone] of row) if (tone !== undefined) count.set(tone, (count.get(tone) ?? 0) + Array.from(run).filter(char => char !== '⠀').length)
  return count
}

function show(title: string, art: Art) {
  if (SHOW) console.log(`\n${title}\n${text(art).join('\n')}`)
}

test('the fern\'s height is the context window\'s fill: a shrub at the soil at 0%, the tallest fern the pane holds at 100%, in step at 25, 50 and 75%', () => {
  // Its stature, before any wilting bends it: wilting is tested on its own below.
  const upright = (percent: number) => { const g = grownTo(GARDEN, percent); return { ...g, fern: { ...g.fern, wilt: 0 } } }
  for (const size of SIZES) {
    const full = fernHeight(GARDEN, size)
    const heights = [0, 25, 50, 75, 100].map(percent => fernHeight(upright(percent), size))
    // In the smallest scenes the shrub's least height holds the first steps level.
    for (let i = 1; i < heights.length; i++) expect(heights[i]!).toBeGreaterThan(heights[i - 1]! - (size.rows >= 14 ? 0 : 0.01))
    expect(heights[4]).toBe(full)
    // Wilted at 100% its tallest frond still stands nearly full height, above the fern at 75%.
    if (size.rows >= 20) expect(fernHeight(grownTo(GARDEN, 100), size)).toBeGreaterThan(heights[3]!)
    expect(heights[0]!).toBeLessThanOrEqual(Math.max(8, full * (SHRUB + 0.06)))
    // Each height in proportion: the shrub's share plus the window's fill of the rest.
    if (size.rows >= 20) for (const [i, percent] of [0, 25, 50, 75, 100].entries()) expect(Math.abs(heights[i]! / full - heightOf(percent))).toBeLessThanOrEqual(0.08)
    for (const percent of [0, 25, 50, 75, 100]) show(`${percent}% at ${size.cells}x${size.rows}`, drawGarden(grownTo(GARDEN, percent), size, 'caption'))
  }
  expect(heightOf(0)).toBe(SHRUB)
  expect(heightOf(100)).toBe(1)
  expect(heightOf(-5)).toBe(heightOf(0))
  expect(heightOf(140)).toBe(1)
})

test('the fern eases to a new fill a step at a time, never jumping, and holds once there', () => {
  let garden = grownTo(GARDEN, 10)
  const steps: number[] = []
  for (let k = 0; k < 200; k++) {
    const next = easedTo(garden, 60)
    if (next === garden) break
    expect(Math.abs(next.fern.tall - garden.fern.tall)).toBeLessThanOrEqual(0.0100001)
    steps.push(next.fern.tall)
    garden = next
  }
  expect(garden.fern.tall).toBe(heightOf(60))
  expect(steps.length).toBeGreaterThan(40)
  // A whole regrowth takes a while: tens of seconds at EASE_MS a step.
  expect(steps.length * EASE_MS).toBeGreaterThanOrEqual(20 * SECOND)
  expect(easedTo(garden, 60)).toBe(garden)
  // It dries and greens the same way.
  let dry = grownTo(GARDEN, 70)
  for (let k = 0; k < 40; k++) dry = easedTo(dry, 99)
  expect(dry.fern.wilt).toBe(1)
})

test('wilting: none up to WILT.from, then the fronds droop, crisp to straw and drop leaflets, and by WILT.full the fern is all ash', () => {
  expect(WILT).toEqual({ from: 75, full: 95 })
  expect([0, 50, 74, 75, 80, 85, 90, 95, 98, 100].map(wiltOf)).toEqual([0, 0, 0, 0, 0.25, 0.5, 0.75, 1, 1, 1])
  for (const size of SIZES.slice(0, 4)) {
    const fresh = tones(grownTo(GARDEN, 70), size)
    expect(fresh.get(STRAW) ?? 0).toBe(0)
    expect(fresh.get(ASH) ?? 0).toBe(0)
    expect(fresh.get(FROND) ?? 0).toBeGreaterThan(20)
    const green = (count: Map<unknown, number>) => (count.get(FROND) ?? 0) + (count.get(SPROUT) ?? 0)
    const turning = tones(grownTo(GARDEN, 80), size)
    expect(turning.get(STRAW) ?? 0).toBeGreaterThan(0)
    expect(turning.get(ASH) ?? 0).toBe(0)
    expect(green(turning)).toBeGreaterThan((turning.get(STRAW) ?? 0) / 2)
    const half = tones(grownTo(GARDEN, 85), size)
    expect(half.get(STRAW) ?? 0).toBeGreaterThan(green(half))
    expect(half.get(ASH) ?? 0).toBeGreaterThan(0)
    for (const percent of [95, 98]) {
      const gray = tones(grownTo(GARDEN, percent), size)
      expect(gray.get(ASH) ?? 0).toBeGreaterThan(20)
      for (const tone of [FROND, SPROUT, CROZIER, STRAW]) expect(gray.get(tone) ?? 0).toBe(0)
    }
    // Shrivelled: the same fern wilted droops lower and keeps fewer leaflets than at ease.
    const ease = { ...grownTo(GARDEN, 98), fern: { ...grownTo(GARDEN, 98).fern, wilt: 0 } }
    expect(fernHeight(grownTo(GARDEN, 98), size)).toBeLessThan(fernHeight(ease, size))
    const dots = (garden: Garden) => {
      let n = 0
      for (const char of text(drawGarden({ ...garden, me: { ...garden.me, x: 100_000 } }, size)).join('')) {
        const code = (char.codePointAt(0) ?? 0) - 0x2800
        if (code > 0 && code <= 0xff) for (let bits = code; bits > 0; bits >>= 1) n += bits & 1
      }
      return n
    }
    expect(dots(grownTo(GARDEN, 98))).toBeLessThan(dots(ease))
    show(`85% at ${size.cells}x${size.rows}`, drawGarden(grownTo(GARDEN, 85), size, 'caption'))
    show(`98% at ${size.cells}x${size.rows}`, drawGarden(grownTo(GARDEN, 98), size, 'caption'))
  }
})

test('the gardener worries as it wilts: glances up and shakes his head in his rests, and no pod sets on a wilting or a small fern', () => {
  const size = SIZES[0]!
  const faces = (percent: number) => {
    const random = seeded(5)
    let garden = grownTo(GARDEN, percent)
    const shots: Shot[] = []
    for (let i = 0; i < 12; i++) {
      const next = act(garden, size, random)
      shots.push(...next)
      garden = next.at(-1)!.garden
    }
    return shots
  }
  const dry = faces(92)
  expect(dry.filter(shot => shot.garden.me.face === 'worried').length).toBeGreaterThan(10)
  // The shake: eyes and head sprout turning one way and the other while worried.
  expect(new Set(dry.filter(shot => shot.garden.me.face === 'worried').map(shot => shot.garden.me.gx))).toEqual(new Set([-1, 0, 1]))
  expect(faces(50).some(shot => shot.garden.me.face === 'worried')).toBe(false)
  expect(withPod(grownTo(GARDEN, 60), size).pod).not.toBeUndefined()
  expect(withPod(grownTo(GARDEN, 85), size).pod).toBeUndefined()
  expect(withPod(grownTo(GARDEN, 20), size).pod).toBeUndefined()
})

// A pruning played out in full, from a fern at `from` percent with a pod on it, down to `to`.
function pruning(size: Size, from: number, to: number) {
  const pod = withPod(grownTo(GARDEN, 60), size, 3).pod
  return act(pruneTo({ ...grownTo(GARDEN, from), pod }, to), size, seeded(9))
}

test('a compaction is a pruning: hedge shears, a few cuts with clippings falling, a tidy, and a fresh green shrub as tall as the new fill', () => {
  for (const size of SIZES) {
    const shots = pruning(size, 92, 20)
    const gardens = shots.map(shot => shot.garden)
    expect(gardens.every(one => one.last === 'prune')).toBe(true)
    // He carries the hedge shears over and snips them open and shut.
    expect(gardens.some(one => one.me.tool === 'hedge')).toBe(true)
    expect(gardens.some(one => one.me.tool === 'shut')).toBe(true)
    // The fern only ever gets shorter while he cuts, in two to four cuts, and the pod goes with the old fronds.
    const talls = gardens.map(one => one.fern.tall).filter((one, i, all) => i === 0 || one !== all[i - 1])
    for (let i = 1; i < talls.length; i++) expect(talls[i]!).toBeLessThan(talls[i - 1]!)
    expect(talls.length - 1).toBeGreaterThanOrEqual(2)
    expect(talls.length - 1).toBeLessThanOrEqual(5)
    expect(gardens.at(-1)?.pod).toBeUndefined()
    // Clippings fall in ash and land, and are cleared by the end.
    expect(gardens.some(one => one.clips.length > 0 && one.clips.every(clip => clip.tone === 'ash'))).toBe(true)
    expect(gardens.some(one => one.litter.some(leaf => leaf.tone === 'ash'))).toBe(true)
    const last = gardens.at(-1)!
    expect(last.litter.some(leaf => leaf.tone === 'ash')).toBe(false)
    expect(last.prune).toBeUndefined()
    // The shrub: as tall as the new fill, green, new growth at its tips, young again.
    expect(last.fern.tall).toBe(heightOf(20))
    expect(last.fern.wilt).toBe(0)
    expect(last.fern.fresh.length).toBeGreaterThan(0)
    expect(last.fern.grown).toBe(0)
    const look = tones(last, size)
    expect(look.get(ASH) ?? 0).toBe(0)
    if (size.rows >= 14) expect((look.get(FROND) ?? 0) + (look.get(SPROUT) ?? 0)).toBeGreaterThan(0)
    const mid = gardens.find(one => one.me.tool === 'hedge' && one.fern.tall < talls[0]!)
    if (mid !== undefined) show(`mid-cut at ${size.cells}x${size.rows}`, drawGarden(mid, size, ''))
    show(`fresh shrub at 15% at ${size.cells}x${size.rows}`, drawGarden(pruned(grownTo(GARDEN, 92), 15), size, 'caption'))
    // Then it grows on with the conversation, a step at a time.
    let garden = last
    for (let k = 0; k < 15; k++) garden = easedTo(garden, 45)
    expect(garden.fern.tall).toBeGreaterThan(last.fern.tall)
    expect(garden.fern.tall).toBeLessThan(heightOf(45))
  }
})

test('every frame of the fern at any fill, wilting or mid-pruning, fills its scene exactly at every pane size', () => {
  for (const cells of WIDTHS) {
    for (const rows of HEIGHTS) {
      const size = sceneFor(cells, rows)
      for (const percent of [0, 30, 70, 85, 98]) {
        const lines = paneLines([], {}, cells, T0, rows, grownTo(GARDEN, percent), true)
        expect(lines.length).toBeLessThanOrEqual(rows)
        for (const line of lines.slice(2)) expect(line.reduce((sum, one) => sum + cellsOf(one.text), 0)).toBeLessThanOrEqual(cells)
      }
      if (size === undefined) continue
      for (const shot of pruning(size, 92, 15).filter((_, i) => i % 7 === 0)) {
        const art = text(drawGarden(shot.garden, size))
        expect(art.length).toBe(size.rows)
        for (const line of art) expect(Array.from(line).length).toBe(size.cells)
      }
    }
  }
})

function setup(on: On, world: { percent: number }, isStill = false) {
  const clock = mock.clock(on, { now: T0 })
  const frames: number[] = []
  on('state.set', (_, e, next) => {
    if (e.key === 'gardenFrame') frames.push(clock.now())
    return next(e)
  })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : e.name === 'FERN_REDUCED_MOTION' && isStill ? '1' : undefined }))
  on('agent.list', () => ({ value: [] as AgentInfo[] }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [{ id: PANE_ID, title: 'Agents', isShown: true, isFocused: false, isPlaced: true }] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The model's limit is five times the window the session compacts at, which is what the fern is measured against.
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: (WINDOW * world.percent) / 100, window: MODEL_LIMIT, percent: (world.percent * WINDOW) / MODEL_LIMIT, breakdown: { rawMaxTokens: WINDOW } as never }, rateLimits: [] } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.compact', () => ({ messages: SUMMARY, tokensAfter: (WINDOW * world.percent) / 100 }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: {} }))
  return { clock, frames }
}

const SUMMARY = [{ role: 'user' as const, text: 'The conversation so far, summed up.', toolUses: [] }]
const PANE = { plugin: 'fern', surface: 'terminal', component: 'Pane', requestId: PANE_ID, viewport: { columns: 180, rows: 45, isFullscreen: true }, props: { title: 'Agents', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } } as const
const SIZE = sceneFor(44, 30)!

function colorsOf(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as { props?: { color?: unknown }; children?: unknown[] }
  return [...(typeof el.props?.color === 'string' ? [el.props.color] : []), ...(el.children ?? []).flatMap(colorsOf)]
}

function rowsOf(node: unknown): string[] {
  const flat = (one: unknown): string => (typeof one === 'string' ? one : one === null || typeof one !== 'object' ? '' : ((one as { children?: unknown[] }).children ?? []).map(flat).join(''))
  return ((node as { children?: unknown[] }).children ?? []).map(flat)
}

// Under reduced motion the pane is the still garden itself: every scene row but the caption's.
function expectStill(drawn: unknown, garden: Garden) {
  const rows = rowsOf(drawn).slice(2, -1)
  expect(rows).toEqual(text(drawGarden(garden, SIZE)).slice(0, -1))
}

test('the live fern follows each measurement of the context window, easing to it, and starts from the last reading', async ($, on) => {
  const world = { percent: 30 }
  const { clock } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.settle()
  const low = colorsOf(await ui.drawn())
  expect(low).not.toContain(ASH.hex)
  await $.session.measure({ context: { tokens: 190_000, window: WINDOW, percent: 97 }, rateLimits: [], changed: ['context'] })
  // Easing up and drying takes a while: half a minute on, the fern is all ash.
  await clock.advance(MINUTE)
  expect(colorsOf(await ui.drawn())).toContain(ASH.hex)
  await ui.unmount()
})

test('a compaction prunes the live fern: the gardener cuts it down, and a green shrub is left as tall as the new fill', async ($, on) => {
  const world = { percent: 92 }
  const { clock, frames } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.advance(5 * SECOND)
  expect(colorsOf(await ui.drawn())).toContain(ASH.hex)
  world.percent = 18
  const count = frames.length
  await $.session.compact({ trigger: 'manual', messages: SUMMARY })
  await clock.advance(2 * MINUTE)
  expect(frames.length).toBeGreaterThan(count + 20)
  const after = colorsOf(await ui.drawn())
  expect(after).not.toContain(ASH.hex)
  expect(after).not.toContain(STRAW.hex)
  expect(after).toContain(MOSS.hex)
  await ui.unmount()
})

test('a compaction under reduced motion shows the fresh shrub at once, with no cutting, and a drop with no compaction event prunes the same', async ($, on) => {
  const world = { percent: 92 }
  const { clock, frames } = setup(on, world, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.settle()
  expectStill(await ui.drawn(), grownTo(GARDEN, 92))
  world.percent = 20
  await $.session.compact({ trigger: 'manual', messages: SUMMARY })
  await clock.settle()
  const shrub = pruned(grownTo(GARDEN, 92), 20)
  expectStill(await ui.drawn(), shrub)
  // One redraw for the pruning and nothing after it: no cutting plays.
  const count = frames.length
  await clock.advance(MINUTE)
  expect(frames.length).toBe(count)
  expectStill(await ui.drawn(), shrub)
  // The context grows again and the shrub with it, then a sharp drop the engine did not announce is a pruning too.
  await $.session.measure({ context: { tokens: 170_000, window: WINDOW, percent: 85 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  expectStill(await ui.drawn(), grownTo(shrub, 85))
  await clock.advance(MINUTE)
  await $.session.measure({ context: { tokens: 30_000, window: WINDOW, percent: 15 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  expectStill(await ui.drawn(), pruned(grownTo(shrub, 85), 15))
  await ui.unmount()
})

test('/clear prunes the fern down to a shrub, the same as a compaction, and a skipped or ahead of time compaction does not', async ($, on) => {
  const world = { percent: 80 }
  const { clock } = setup(on, world, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.settle()
  expectStill(await ui.drawn(), grownTo(GARDEN, 80))
  // A compaction computed ahead of time leaves the fern as it is.
  await $.session.compact({ trigger: 'precompute', messages: SUMMARY })
  await clock.settle()
  expectStill(await ui.drawn(), grownTo(GARDEN, 80))
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await clock.settle()
  expectStill(await ui.drawn(), pruned(grownTo(GARDEN, 80), 0))
  await ui.unmount()
})

test('/clear with motion plays the pruning: the hedge shears come out, the fern is cut down, and the shrub is left', async ($, on) => {
  const world = { percent: 70 }
  const { clock, frames } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.advance(5 * SECOND)
  const before = rowsOf(await ui.drawn()).join('\n')
  const count = frames.length
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await clock.advance(2 * MINUTE)
  expect(frames.length).toBeGreaterThan(count + 20)
  const after = rowsOf(await ui.drawn()).join('\n')
  // The shrub stands far lower than the fern did: fewer rows of the scene hold plant.
  const filled = (all: string) => all.split('\n').filter(row => /[⠁-⣿]/u.test(row)).length
  expect(filled(after)).toBeLessThan(filled(before))
  await ui.unmount()
})
