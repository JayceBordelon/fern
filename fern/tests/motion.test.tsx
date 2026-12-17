import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { SPIN_MS } from '../hooks/register'
import { CREW_MS } from '../hooks/crew'
import { FRAME_MS } from '../hooks/garden'
import { CREW } from '../hooks/tokens'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

// Set to print the measured redraw rates.
const SHOW = false

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
// Long enough that every entrance, settle and fade is over before counting starts.
const SETTLE_MS = 5 * SECOND
const WINDOW_MS = 10 * SECOND
const MILESTONES = 'mcp__fern__milestones'
const READS = 'reads'

type $ = Engine

function agent(id: string, over: Partial<AgentInfo>): AgentInfo {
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
    ...over,
  }
}

// Every write of a drawn value, by key: each one redraws the sites that read it.
function setup(on: On, world: { list: AgentInfo[]; isShown?: boolean }, isStill = false) {
  const clock = mock.clock(on, { now: T0 })
  const writes = new Map<string, number>()
  const values = new Map<string, unknown[]>()
  on('state.set', (_, e, next) => {
    writes.set(e.key, (writes.get(e.key) ?? 0) + 1)
    values.set(e.key, [...(values.get(e.key) ?? []), e.value])
    return next(e)
  })
  // Every wake of the mod's timer reads the board, so reads in a quiet window mean a timer still running.
  on('state.get', (_, e, next) => {
    writes.set(READS, (writes.get(READS) ?? 0) + 1)
    return next(e)
  })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : e.name === 'FERN_REDUCED_MOTION' && isStill ? '1' : undefined }))
  on('agent.list', () => ({ value: world.list }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: world.isShown === true ? [{ id: 'agents-pane', title: 'Agents', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {} }))
  return { clock, writes, values }
}

// Redraws a second over the window: the crew's frames, the garden's, the prompt spinner's steps, the clocks, and
// the timers' wakes.
async function rates(clock: { advance: (ms: number) => Promise<void> }, writes: Map<string, number>) {
  writes.clear()
  await clock.advance(WINDOW_MS)
  const per = (key: string) => ((writes.get(key) ?? 0) * SECOND) / WINDOW_MS
  return { crew: per('crewFrame'), garden: per('gardenFrame'), prompt: per('spin'), clock: per('frame'), wakes: per(READS) }
}

function pane(bodyColumns: number) {
  return { plugin: 'fern', surface: 'terminal', component: 'Pane', requestId: 'agents-pane', viewport: { columns: 180, rows: 45, isFullscreen: true }, props: { title: 'Agents', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const
}

function text(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as { children?: unknown[] }).children ?? []).map(text).join('')
}

test('one running agent: the crew steps four times a second, each write a new frame, the garden plays on, and it all stops with the last friend', async ($, on) => {
  const world = { list: [agent('a1', { startTime: T0 - MINUTE })], isShown: true }
  const { clock, writes, values } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(pane(44))
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 's1', agentId: 'a1', action: 'set', milestones: ['A', 'B', 'C'] })
  await ui.drawn()
  await clock.advance(SETTLE_MS)
  const agentOnly = await rates(clock, writes)
  if (SHOW) console.log(`one running agent, no turn: crew ${agentOnly.crew}/s, garden ${agentOnly.garden}/s, prompt spinner ${agentOnly.prompt}/s, clocks ${agentOnly.clock}/s, timer wakes ${agentOnly.wakes} reads/s`)
  expect(agentOnly.crew).toBe(SECOND / CREW_MS)
  expect(agentOnly.garden).toBeLessThanOrEqual(SECOND / FRAME_MS)
  // The transcript's agent rows coil while an agent runs, so the shared step moves.
  expect(agentOnly.prompt).toBe(SECOND / SPIN_MS)
  expect(agentOnly.clock).toBe(0)
  // Each crew write is a different frame, so no write redraws an unchanged pane.
  const steps = values.get('crewFrame') ?? []
  for (let i = 1; i < steps.length; i++) expect(steps[i]).not.toEqual(steps[i - 1])

  await $.turn.start({ text: 'go', turnId: 'main' })
  await clock.advance(SECOND)
  const withTurn = await rates(clock, writes)
  expect(withTurn).toMatchObject({ crew: SECOND / CREW_MS, prompt: SECOND / SPIN_MS, clock: 1 })

  world.list = world.list.map(one => ({ ...one, status: 'completed' as const }))
  await $.turn.complete({ turnId: 'main', answer: '', durationMs: MINUTE, isAborted: false, reason: 'answer' })
  await clock.advance(MINUTE)
  const idle = await rates(clock, writes)
  if (SHOW) console.log(`idle: crew ${idle.crew}/s, garden ${idle.garden}/s, prompt spinner ${idle.prompt}/s, clocks ${idle.clock}/s`)
  // Once the finished friend has walked off, the crew's timer and the coil are gone, and only the garden plays.
  expect(idle).toMatchObject({ crew: 0, prompt: 0, clock: 0 })
  expect(idle.garden).toBeLessThanOrEqual(SECOND / FRAME_MS)
  // Hidden, nothing wakes and nothing is read until a turn or an agent starts again.
  world.isShown = false
  await clock.advance(MINUTE)
  expect(await rates(clock, writes)).toEqual({ crew: 0, garden: 0, prompt: 0, clock: 0, wakes: 0 })
  await ui.unmount()
})

test('an agent is drawn whole in the same frame it starts: no clock time passes between its start and its friend', async ($, on) => {
  const world = { list: [] as AgentInfo[] }
  const { clock } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount(pane(44))
  expect(text(await ui.drawn())).toContain('dormant')
  const startedAt = clock.now()
  world.list = [agent('a1', { description: 'Fresh work', startTime: startedAt })]
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.settle()
  const drawn = await ui.drawn()
  if (SHOW) console.log(`agent start to fully drawn: ${clock.now() - startedAt} ms`)
  expect(clock.now() - startedAt).toBe(0)
  expect(text(drawn)).toContain('Fresh work')
  expect(colorsOf(drawn)).toContain(CREW[0]?.hex)
  await ui.unmount()
})

function colorsOf(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as { props?: { color?: unknown }; children?: unknown[] }
  return [...(typeof el.props?.color === 'string' ? [el.props.color] : []), ...(el.children ?? []).flatMap(colorsOf)]
}

test('with reduced motion nothing moves: neither the crew nor the garden is redrawn while an agent runs', async ($, on) => {
  const world = { list: [agent('a1', { startTime: T0 - MINUTE })], isShown: true }
  const { clock, writes } = setup(on, world, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(pane(44))
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await ui.drawn()
  await clock.advance(SETTLE_MS)
  expect(await rates(clock, writes)).toMatchObject({ crew: 0, garden: 0 })
  await ui.unmount()
})
