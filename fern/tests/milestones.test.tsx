import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { PROGRESS_CHECK_AFTER_CALLS } from '../hooks/register'
import { CREW_MS } from '../hooks/crew'

const T0 = 1_800_000_000_000
const SECOND = 1000
const WIDTH = 44
const PANE_ID = 'agents-pane'
const TOOL = 'mcp__fern__milestones'
const MINUTE = 60 * SECOND

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }

function agent(id: string, over: Partial<AgentInfo>): AgentInfo {
  return {
    id,
    description: id,
    label: over.description ?? id,
    type: 'general-purpose',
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

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Node).children ?? []).map(flat).join('')
}

function lines(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const gap = Array.from({ length: Number(el.props?.marginTop ?? 0) }, () => '')
  if (el.type === 'Text') return [...gap, flat(el)]
  const kids = el.children ?? []
  if (el.props?.flexDirection === 'column') return [...gap, ...kids.flatMap(lines)]
  return [...gap, kids.map(kid => lines(kid).join('')).join('')]
}

function setup(on: On, openPanes: string[] = []) {
  const clock = mock.clock(on, { now: T0 })
  const world = { list: [] as AgentInfo[], panes: [...openPanes], closedIds: [] as string[], spawned: '' }
  on('agent.list', () => ({ value: world.list }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', (_, e) => {
    if (!world.panes.includes(e.id)) world.panes.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    world.closedIds.push(e.id)
    world.panes = world.panes.filter(id => id !== e.id)
    return { value: undefined }
  })
  on('ui.panes', () => ({
    value: world.panes.map(id => ({ id, title: 'Agents', isShown: true, isFocused: false, isPlaced: true })),
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', (_, e, next) => (e.tool === TOOL ? next(e) : { result: {} }))
  on('agent.spawn', (_, e) => {
    world.spawned = e.prompt
    return { deny: 'not spawned in a test' }
  })
  return { clock, world }
}

async function start($: $, clock: MockClock) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
}

async function poke($: $, clock: MockClock) {
  await $.turn.start({ text: '', turnId: 't', agentId: 'poke' })
  await clock.settle()
}

async function draw($: $) {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component: 'Pane',
    requestId: PANE_ID,
    viewport: { columns: 180, rows: 45, isFullscreen: true },
    props: { title: 'Agents', isFocused: false, bodyColumns: WIDTH, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  } as const)
  const out = lines(await ui.drawn())
  await ui.unmount()
  for (const line of out) expect(Array.from(line).length <= WIDTH).toBe(true)
  return out
}

type SpawnInput = Parameters<$['agent']['spawn']>[0]

function spawn($: $, prompt: string) {
  return $.agent.spawn({ prompt, description: 'Fix', subagentType: 'general-purpose' } as unknown as SpawnInput).catch(() => undefined)
}

async function milestones($: $, input: Record<string, unknown>) {
  const out = await $.tool.call({ tool: TOOL, tool_use_id: `u${Math.random()}`, ...input })
  return { result: out.result, refusal: out.isError === true ? String(out.text) : (out.deny ?? '') }
}

// The braille dots drawn in rows from `from` on, a measure of how grown the ferns there are.
function dots(out: string[], from: number) {
  let n = 0
  for (const line of out.slice(from)) for (const char of line) {
    const code = (char.codePointAt(0) ?? 0) - 0x2800
    if (code > 0 && code <= 0xff) for (let bits = code; bits > 0; bits >>= 1) n += bits & 1
  }
  return n
}

test('a subagent sets milestones: its friend\'s sprig grows a leaf for each one reached, its bubble names the one it is on, and the big fern grows with each', async ($, on) => {
  // Held still, so the friend holds its pose and only its sprig, its bubble and the fern change between drawings.
  on('env.get', (_, e) => ({ value: e.name === 'FERN_REDUCED_MOTION' ? '1' : undefined }))
  // The context window half full, so the big fern stands tall enough to show its new growth.
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: 100_000, window: 200_000, percent: 50 }, rateLimits: [] } }))
  const { clock, world } = setup(on)
  await start($, clock)
  world.list = [agent('a1', { description: 'Draft the issues memo' })]
  await poke($, clock)
  // Before a plan, the friend thinks, with no count anywhere and no rows of words over the scene.
  const bare = await draw($)
  expect(bare.join('\n')).toContain('thinking…')
  expect(bare.join('\n')).not.toMatch(/\d\/\d/)
  expect(bare.join('\n')).not.toContain('Draft the issues memo')

  const set = await milestones($, { agentId: 'a1', action: 'set', milestones: ['Read record', 'List issues', 'Draft memo', 'Check cites'] })
  expect(String(set.result)).toContain('M1 Read record')
  await poke($, clock)
  const out = await draw($)
  expect(out[0]).toMatch(/^ ⢞⡳ fern +1 unfurling$/u)
  expect(out.join('\n')).toContain('Read record')
  expect(out.join('\n')).not.toMatch(/\d\/\d/)

  await milestones($, { agentId: 'a1', action: 'done', milestone: 1 })
  await milestones($, { agentId: 'a1', action: 'done', milestone: 'List issues' })
  await clock.advance(10 * CREW_MS)
  const grown = await draw($)
  expect(grown.join('\n')).toContain('Draft memo')
  expect(grown.join('\n')).not.toContain('Read record')
  // Two leaves on the sprig: more dots under the bubble than before.
  const top = grown.findIndex(row => row.includes('Draft memo'))
  expect(dots(grown, top + 2)).toBeGreaterThan(dots(out, top + 2))
  for (const n of [3, 4]) await milestones($, { agentId: 'a1', action: 'done', milestone: n })
  await clock.advance(10 * CREW_MS)
  const full = await draw($)
  // All reached, it thinks calmly again, and the big fern has grown with each.
  expect(full.join('\n')).toContain('thinking…')
  expect(dots(full, top + 2)).toBeGreaterThan(dots(grown, top + 2))
})

test('a bad call is refused with a reason the model can act on', async ($, on) => {
  const { clock, world } = setup(on)
  await start($, clock)
  world.list = [agent('a1', {})]
  const early = await milestones($, { agentId: 'a1', action: 'done', milestone: 1 })
  expect(early.refusal).toContain('Call with action "set" first')
  await milestones($, { agentId: 'a1', action: 'set', milestones: ['One', 'Two'] })
  const out = await milestones($, { agentId: 'a1', action: 'done', milestone: 9 })
  expect(out.refusal).toContain('a number from 1 to 2')
  const main = await milestones($, { action: 'set', milestones: ['One'] })
  expect(main.refusal).toContain('Name the subagent')
})

test('the main conversation sets milestones for an agent named by its description', async ($, on) => {
  const { clock, world } = setup(on)
  await start($, clock)
  // Started a minute ago, so its friend is at its station with room for a bubble.
  world.list = [agent('a7', { description: 'Rename the mock', startTime: T0 - MINUTE })]
  await poke($, clock)
  const out = await milestones($, { agent: 'rename the mock', action: 'set', milestones: ['Cut code', 'Rename', 'Release'] })
  expect(String(out.result)).toContain('M3 Release')
  await poke($, clock)
  expect((await draw($)).join('\n')).toContain('Cut code')
})

test('every spawn is asked to declare milestones, once', async ($, on) => {
  const { clock, world } = setup(on)
  await start($, clock)
  await spawn($, 'Fix the bug.')
  expect(world.spawned.startsWith('Fix the bug.\n')).toBe(true)
  expect(world.spawned).toContain(`call ${TOOL} with action "set"`)
  expect(world.spawned).toContain('the moment you reach it')
  expect(world.spawned).toContain('Never save them for the end')
  await spawn($, `Use ${TOOL} as usual.`)
  expect(world.spawned).toBe(`Use ${TOOL} as usual.`)
})

test('a pane left open under an old id is closed at start, the current one stays', async ($, on) => {
  const { clock, world } = setup(on, ['agents', PANE_ID])
  await start($, clock)
  expect(world.closedIds).toEqual(['agents'])
  expect(world.panes).toEqual([PANE_ID])
})

test('the pane opened at start stays up long after its agents finish', async ($, on) => {
  const { clock, world } = setup(on)
  await start($, clock)
  // Draw the spinner once in fullscreen so the mod knows its pane docks.
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component: 'Spinner',
    viewport: { columns: 180, rows: 45, isFullscreen: true },
    props: { word: 'Working', message: null, suffix: '', mode: 'responding' },
  })
  await ui.drawn()
  await ui.unmount()
  expect(world.panes).toEqual([PANE_ID])
  world.list = [agent('a1', {})]
  await poke($, clock)
  world.list = [agent('a1', { status: 'completed' })]
  await poke($, clock)
  world.list = []
  await clock.advance(10 * MINUTE)
  expect(world.panes).toEqual([PANE_ID])
  expect(world.closedIds).toEqual([])
})

test('an agent with an open plan is reminded after enough calls without a report', async ($, on) => {
  const { clock, world } = setup(on)
  await start($, clock)
  world.list = [agent('a1', {})]
  await milestones($, { agentId: 'a1', action: 'set', milestones: ['One', 'Two'] })
  const read = (n: number) => $.tool.call({ tool: 'Read', tool_use_id: `r${n}`, agentId: 'a1', file_path: `/f${n}` })
  const reminded = async (n: number) => ((await read(n)).context ?? []).some(line => line.startsWith('Progress check:'))
  for (let n = 1; n < PROGRESS_CHECK_AFTER_CALLS; n++) expect(await reminded(n)).toBe(false)
  expect(await reminded(PROGRESS_CHECK_AFTER_CALLS)).toBe(true)
  // The count starts over after a reminder and after any milestones call.
  for (let n = 1; n < PROGRESS_CHECK_AFTER_CALLS - 1; n++) expect(await reminded(100 + n)).toBe(false)
  await milestones($, { agentId: 'a1', action: 'done', milestone: 1 })
  for (let n = 1; n < PROGRESS_CHECK_AFTER_CALLS; n++) expect(await reminded(200 + n)).toBe(false)
  expect(await reminded(300)).toBe(true)
  // Once every milestone is reached, and for an agent with no plan, nothing is added.
  await milestones($, { agentId: 'a1', action: 'done', milestone: 2 })
  for (let n = 1; n <= PROGRESS_CHECK_AFTER_CALLS * 2; n++) expect(await reminded(400 + n)).toBe(false)
  const other = async (n: number) => (await $.tool.call({ tool: 'Read', tool_use_id: `o${n}`, agentId: 'a2', file_path: '/x' })).context ?? []
  for (let n = 1; n <= PROGRESS_CHECK_AFTER_CALLS; n++) expect(await other(n)).toEqual([])
})
