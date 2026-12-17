import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { FRAME_MS, GARDEN, SCENE, act, drawGarden, plantOf, reachable, sceneSize, seeded } from '../hooks/garden'
import type { Art, Behavior, Garden, Shot, Size } from '../hooks/garden'
import { emptyRows, sceneFor } from '../hooks/register'
import { SPINNER, TIP, TOKENS, cellsOf, tipAt } from '../hooks/tokens'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

// Set to print a few frames of each behavior while reviewing the look.
const SHOW = false

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const PANE_ID = 'agents-pane'
const SIZES: Size[] = [
  { cells: 40, rows: 18 },
  { cells: 28, rows: 15 },
  { cells: 16, rows: 6 },
]
const BEHAVIORS: Behavior[] = ['stroll', 'look', 'sit', 'trim', 'water']

type $ = Engine

// An afternoon in the garden: `count` behaviors in a row, each frame in order.
function afternoon(size: Size, seed: number, count: number) {
  const random = seeded(seed)
  const shots: Shot[] = []
  let garden: Garden = GARDEN
  for (let i = 0; i < count; i++) {
    const next = act(garden, size, random)
    shots.push(...next)
    garden = next.at(-1)?.garden ?? garden
  }
  return shots
}

function text(art: Art) {
  return art.map(row => row.map(([run]) => run).join(''))
}

test('every behavior is picked, plays out and ends standing, never faster than four frames a second', () => {
  for (const size of SIZES) {
    const shots = afternoon(size, 7, 80)
    const seen = new Set(shots.map(one => one.garden.last))
    for (const name of BEHAVIORS) if (name !== 'trim' || reachable(size, GARDEN).length > 0) expect(seen.has(name)).toBe(true)
    for (const one of shots) expect(one.ms).toBeGreaterThanOrEqual(FRAME_MS)
    const random = seeded(3)
    let garden: Garden = GARDEN
    for (let i = 0; i < 40; i++) {
      const next = act(garden, size, random)
      expect(next.length).toBeGreaterThan(0)
      expect(next.length).toBeLessThan(400)
      garden = next.at(-1)?.garden ?? garden
      expect(garden.pose).toBe('stand')
      expect(garden.leaf).toBeUndefined()
    }
  }
})

test('mostly calm: the gardener stands still far longer than it moves, and never does the same thing twice in a row', () => {
  const shots = afternoon(SIZES[0]!, 11, 120)
  const still = shots.filter(one => one.ms > FRAME_MS * 4).reduce((sum, one) => sum + one.ms, 0)
  const total = shots.reduce((sum, one) => sum + one.ms, 0)
  expect(still / total).toBeGreaterThan(0.6)
  const acts = shots.map(one => one.garden.last).filter((one, i, all) => i === 0 || one !== all[i - 1])
  for (let i = 1; i < acts.length; i++) expect(acts[i]).not.toBe(acts[i - 1])
})

test('trimming cuts a low pinna and its leaf falls to the ground, and watering grows the fern back', () => {
  const size = SIZES[0]!
  const shots = afternoon(size, 5, 120)
  const cut = shots.findIndex(one => one.garden.trimmed.length > 0)
  expect(cut).toBeGreaterThan(0)
  expect(shots.slice(0, cut).some(one => one.garden.pose === 'snip')).toBe(true)
  const fall = shots.slice(cut)
  const landed = fall.findIndex((one, i) => i > 0 && one.garden.leaf === undefined)
  const falling = fall.slice(0, landed).filter(one => one.garden.leaf !== undefined).map(one => one.garden.leaf?.y ?? 0)
  expect(falling.length).toBeGreaterThan(1)
  for (let i = 1; i < falling.length; i++) expect(falling[i]).toBeGreaterThanOrEqual(falling[i - 1] ?? 0)
  expect(falling.at(-1)).toBe(size.rows * 4 - 2)
  // A trimmed pinna is shorter, so the fern draws fewer dots.
  const before = plantOf(size, GARDEN).dots.length
  expect(plantOf(size, { ...GARDEN, trimmed: [shots[cut]?.garden.trimmed[0] ?? 0] }).dots.length).toBeLessThan(before)
  // Watering pours drops, then regrows what was cut, opens the fiddlehead a stage, or perks the fern up.
  const pour = shots.findIndex(one => one.garden.pose === 'pour')
  expect(pour).toBeGreaterThan(0)
  const after = shots.slice(pour).find(one => one.garden.pose !== 'pour')?.garden
  const was = shots[pour]?.garden
  expect(after !== undefined && was !== undefined).toBe(true)
  if (after !== undefined && was !== undefined) {
    const isGrown = after.fresh.length > 0 || after.growth > was.growth || after.isPerky
    expect(isGrown).toBe(true)
  }
  if (SHOW) for (const i of [cut - 1, cut + 1, pour]) console.log(`\n${text(drawGarden(shots[i]?.garden ?? GARDEN, size)).join('\n')}`)
})

test('every frame fills its scene exactly, in token colors, with the fern reaching the top row and the ground along the bottom', () => {
  const tokens = new Set(Object.values(TOKENS))
  for (const size of SIZES) {
    for (const shot of [{ garden: GARDEN, ms: 0 }, ...afternoon(size, 2, 30)]) {
      const art = drawGarden(shot.garden, size)
      expect(art.length).toBe(size.rows)
      for (const row of art) {
        expect(cellsOf(row.map(([run]) => run).join(''))).toBe(size.cells)
        for (const [, tone] of row) if (tone !== undefined) expect(tokens.has(tone)).toBe(true)
      }
      const rows = text(art)
      expect(rows[0]?.trim()).not.toBe('')
      expect(rows.at(-1)?.startsWith(' ')).toBe(false)
      expect(rows.at(-1)?.endsWith(' ')).toBe(false)
    }
  }
})

test('the scene grows with the pane up to its largest, keeps to the pane, and gives way to the caption when there is no room', () => {
  expect(sceneSize(80, 60)).toEqual({ cells: SCENE.maxCells, rows: SCENE.maxRows })
  expect(sceneSize(SCENE.minCells - 1, 40)).toBeUndefined()
  expect(sceneSize(40, SCENE.minRows - 1)).toBeUndefined()
  for (const cells of [20, 24, 30, 44, 60, 90]) {
    for (const height of [8, 14, 24, 45]) {
      const rows = emptyRows(cells, height, afternoon(sceneFor(cells, height) ?? SIZES[2]!, cells + height, 4).at(-1)?.garden)
      expect(rows.length).toBeLessThanOrEqual(Math.max(1, height - 2))
      for (const row of rows) expect(cellsOf(row.map(one => one.text).join(''))).toBeLessThanOrEqual(cells)
    }
  }
})

// Braille is one cell in every terminal and font Fern targets, and has no emoji or ambiguous width form.
const isBraille = (char: string) => (char.codePointAt(0) ?? 0) >= 0x2800 && (char.codePointAt(0) ?? 0) <= 0x28ff

test('the small gardener is two braille cells, leans and waters the rachis ahead once a coil turn, and holds still without a step', () => {
  expect(cellsOf(TIP)).toBe(2)
  const frames = SPINNER.map((_, step) => tipAt(step))
  for (const frame of frames) {
    for (const char of Array.from(frame.tip + frame.drop.trim() + frame.ahead)) expect(isBraille(char)).toBe(true)
    expect(cellsOf(frame.tip)).toBe(2)
    expect(cellsOf(frame.drop)).toBe(1)
    expect(cellsOf(frame.ahead)).toBe(1)
  }
  // A drop falls one dot a step through the cell above, then lands on the rachis, and most of the turn is still.
  const falling = frames.map(frame => frame.drop).filter(drop => drop.trim() !== '')
  expect(falling.length).toBe(4)
  expect(frames.filter(frame => frame.ahead !== '⠒').length).toBe(1)
  expect(frames.filter(frame => frame.tip === TIP && frame.drop === ' ' && frame.ahead === '⠒').length).toBeGreaterThan(SPINNER.length / 2)
  expect(tipAt(undefined)).toEqual({ tip: TIP, drop: ' ', ahead: '⠒' })
})

function agent(id: string): AgentInfo {
  return {
    id,
    description: id,
    label: id,
    type: 'implementer',
    status: 'running',
    kind: 'local_agent',
    taskStatus: 'running',
    startTime: T0,
    cwd: '/',
    model: 'claude-opus-5-5',
    tokenCount: 0,
    tokenSamples: [],
    hasRow: true,
  }
}

function setup(on: On, world: { list: AgentInfo[]; isShown: boolean }, isStill = false) {
  const clock = mock.clock(on, { now: T0 })
  const frames: number[] = []
  on('state.set', (_, e, next) => {
    if (e.key === 'gardenFrame') frames.push(clock.now())
    return next(e)
  })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : e.name === 'FERN_REDUCED_MOTION' && isStill ? '1' : undefined }))
  on('agent.list', () => ({ value: world.list }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [{ id: PANE_ID, title: 'Agents', isShown: world.isShown, isFocused: false, isPlaced: true }] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: {} }))
  return { clock, frames }
}

const PANE = { plugin: 'fern', surface: 'terminal', component: 'Pane', requestId: PANE_ID, viewport: { columns: 180, rows: 45, isFullscreen: true }, props: { title: 'Agents', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as { children?: unknown[] }).children ?? []).map(flat).join('')
}

test('the gardener plays while the empty pane is shown, at four frames a second at most, and stops the moment an agent starts', async ($, on) => {
  const world = { list: [] as AgentInfo[], isShown: true }
  const { clock, frames } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  const first = flat(await ui.drawn())
  await clock.advance(MINUTE)
  expect(frames.length).toBeGreaterThan(3)
  for (let i = 1; i < frames.length; i++) expect((frames[i] ?? 0) - (frames[i - 1] ?? 0)).toBeGreaterThanOrEqual(FRAME_MS)
  expect(flat(await ui.drawn())).not.toBe(first)

  world.list = [agent('a1')]
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.settle()
  const count = frames.length
  await clock.advance(MINUTE)
  expect(frames.length).toBe(count)
  expect(flat(await ui.drawn())).toContain('implementer')
  await ui.unmount()
})

test('a hidden pane puts the gardener to rest: no frames while nobody can see it', async ($, on) => {
  const world = { list: [] as AgentInfo[], isShown: false }
  const { clock, frames } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.advance(MINUTE)
  expect(frames.length).toBe(0)
  await ui.unmount()
})

test('under reduced motion the gardener holds one still frame beside its fern', async ($, on) => {
  const world = { list: [] as AgentInfo[], isShown: true }
  const { clock, frames } = setup(on, world, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  const first = flat(await ui.drawn())
  await clock.advance(MINUTE)
  expect(frames.length).toBe(0)
  expect(flat(await ui.drawn())).toBe(first)
  const size = sceneFor(PANE.props.bodyColumns, PANE.props.scroll.bodyRows)
  expect(size).toBeDefined()
  if (size !== undefined) for (const row of text(drawGarden(GARDEN, size))) expect(first).toContain(row.trim())
  await ui.unmount()
})
