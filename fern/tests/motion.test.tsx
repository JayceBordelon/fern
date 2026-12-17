import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { FERN, SPIN_MS } from '../hooks/register'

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
function setup(on: On, world: { list: AgentInfo[] }, isStill = false) {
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
  on('ui.panes', () => ({ value: [] }))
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

// Redraws a second over the window: the pane's spinner steps, the prompt spinner's, the clocks, and the timer's wakes.
async function rates(clock: { advance: (ms: number) => Promise<void> }, writes: Map<string, number>) {
  writes.clear()
  await clock.advance(WINDOW_MS)
  const per = (key: string) => ((writes.get(key) ?? 0) * SECOND) / WINDOW_MS
  return { pane: per('paneFrame'), prompt: per('spin'), clock: per('frame'), wakes: per(READS) }
}

function pane(bodyColumns: number) {
  return { plugin: 'fern', surface: 'terminal', component: 'Pane', requestId: 'agents-pane', viewport: { columns: 180, rows: 45, isFullscreen: true }, props: { title: 'Agents', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const
}

function text(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as { children?: unknown[] }).children ?? []).map(text).join('')
}

test('one running agent: the pane redraws once per coil step, each write a new glyph, and the shared coil step stops with the last agent and turn', async ($, on) => {
  const world = { list: [agent('a1', { startTime: T0 - MINUTE })] }
  const { clock, writes, values } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 's1', agentId: 'a1', action: 'set', milestones: ['A', 'B', 'C'] })
  await clock.advance(SETTLE_MS)
  const agentOnly = await rates(clock, writes)
  if (SHOW) console.log(`one running agent, no turn: pane ${agentOnly.pane}/s, prompt spinner ${agentOnly.prompt}/s, clocks ${agentOnly.clock}/s, timer wakes ${agentOnly.wakes} reads/s`)
  expect(agentOnly.pane).toBe(SECOND / SPIN_MS)
  // The transcript's agent rows coil while an agent runs, so the shared step moves with the pane's.
  expect(agentOnly.prompt).toBe(SECOND / SPIN_MS)
  expect(agentOnly.clock).toBe(0)
  // Each pane write is a different spinner step, so no write redraws an unchanged pane.
  const steps = values.get('paneFrame') ?? []
  for (let i = 1; i < steps.length; i++) expect(steps[i]).not.toEqual(steps[i - 1])

  await $.turn.start({ text: 'go', turnId: 'main' })
  await clock.advance(SECOND)
  const withTurn = await rates(clock, writes)
  if (SHOW) console.log(`one running agent and a turn: pane ${withTurn.pane}/s, prompt spinner ${withTurn.prompt}/s, clocks ${withTurn.clock}/s`)
  expect(withTurn).toMatchObject({ pane: SECOND / SPIN_MS, prompt: SECOND / SPIN_MS, clock: 1 })

  world.list = world.list.map(one => ({ ...one, status: 'completed' as const }))
  await $.turn.complete({ turnId: 'main', answer: '', durationMs: MINUTE, isAborted: false, reason: 'answer' })
  await clock.advance(SETTLE_MS)
  const idle = await rates(clock, writes)
  if (SHOW) console.log(`idle: pane ${idle.pane}/s, prompt spinner ${idle.prompt}/s, clocks ${idle.clock}/s, timer wakes ${idle.wakes} reads/s`)
  // The timer is gone, not idling: nothing wakes, nothing is read, until a turn or an agent starts again.
  expect(idle).toEqual({ pane: 0, prompt: 0, clock: 0, wakes: 0 })
})

test('an agent is drawn whole in the same frame it starts: no clock time passes between its start and its full rows', async ($, on) => {
  const world = { list: [] as AgentInfo[] }
  const { clock } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount(pane(44))
  expect(text(await ui.drawn())).toContain(FERN[1]?.map(([run]) => run).join('').trim() ?? '')
  const startedAt = clock.now()
  world.list = [agent('a1', { description: 'Fresh work', startTime: startedAt })]
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.settle()
  const drawn = text(await ui.drawn())
  if (SHOW) console.log(`agent start to fully drawn: ${clock.now() - startedAt} ms`)
  expect(clock.now() - startedAt).toBe(0)
  expect(drawn).toContain('implementer')
  expect(drawn).toContain('Fresh work')
  await ui.unmount()
})

test('with reduced motion nothing spins: the pane is never redrawn while an agent runs', async ($, on) => {
  const world = { list: [agent('a1', { startTime: T0 - MINUTE })] }
  const { clock, writes } = setup(on, world, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.advance(SETTLE_MS)
  expect((await rates(clock, writes)).pane).toBe(0)
})
