import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On, SessionRateLimit } from 'claude-code'
import { POLL_MS, quotaRows, report } from '../hooks/plans'
import { USAGE_URL, claudeWindows } from '../hooks/quota'

const T0 = 1_800_000_000_000
const ROOT = '/work/countdown'
const COLUMNS = 120

const PLANS = report([
  { plan: 'Claude Max 20x', window: '5h', used: 88, resets_at: null },
  { plan: 'ChatGPT', window: 'week', used: 13, resets_at: null },
  { plan: 'Antigravity', window: '5h', used: 1, resets_at: null },
])

const CLAUDE_LIMITS: SessionRateLimit[] = [
  { kind: 'seven_day', percentUsed: 41.4, resetsAt: '2026-12-21T20:00:00Z' },
  { kind: 'five_hour', percentUsed: 23 },
  { kind: 'spend_limit', percentUsed: 104 },
]

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Node).children ?? []).map(flat).join('')
}

function rows(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  return el.type === 'Text' ? [flat(el)] : (el.children ?? []).flatMap(rows)
}

function setup(on: On, limits: SessionRateLimit[], ...answers: unknown[]) {
  const clock = mock.clock(on, { now: T0 })
  const env: Record<string, string> = { COLORTERM: 'truecolor' }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('agent.list', () => ({ value: [] }) as never)
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5[1m]' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: T0, context: { window: 200_000 }, rateLimits: limits } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  const requests: string[] = []
  const reports: unknown[] = []
  on('http.fetch', (_, e) => {
    requests.push(e.url)
    if (e.init?.method === 'POST') reports.push(JSON.parse(String(e.init.body)))
    const answer = answers.shift()
    if (answer === undefined) throw new Error('garden offline')
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(answer) } }
  })
  return { clock, requests, env, reports }
}

async function start($: $, clock: MockClock, isInteractive = true) {
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive })
  await clock.settle()
}

async function corner($: $, columns = COLUMNS) {
  const ui = await $.ui.mount({ plugin: 'fern', surface: 'terminal', component: 'SessionMode', requestId: 'r1', viewport: { columns, rows: 45, isFullscreen: true }, props: { modes: ['focus'] } } as unknown as Parameters<$['ui']['mount']>[0])
  const drawn = await ui.drawn()
  // Plan usage stands in the engine's mode labels, so hiding them is meant.
  expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return drawn
}

test('Claude sends its windows and reset times in order, leaving a spend limit out', () => {
  expect(claudeWindows(CLAUDE_LIMITS)).toEqual([
    { plan: 'Claude', window: '5h', used: 23, resets_at: null },
    { plan: 'Claude', window: 'week', used: 41, resets_at: '2026-12-21T20:00:00Z' },
  ])
  expect(claudeWindows([])).toEqual([])
})

test('the footer takes Claude usage from the session and polls the garden each minute', async ($, on) => {
  const changed = report([{ plan: 'ChatGPT', window: 'week', used: 21, resets_at: null }])
  const { clock, requests } = setup(on, CLAUDE_LIMITS, PLANS, changed)
  await start($, clock)
  expect(rows(await corner($, 28))).toEqual([
    'Plan              5h  Week',
    'Claude Max 20x   23%   41%',
    'ChatGPT          n/a   13%',
    'Antigravity       1%   n/a',
  ])
  expect(requests).toEqual([USAGE_URL])
  const rateLimits = [{ kind: 'five_hour', percentUsed: 95 }]
  await $.session.measure({ context: { window: 200_000 }, rateLimits, changed: ['rateLimits'] })
  await clock.advance(POLL_MS)
  await clock.settle()
  expect(requests).toEqual([USAGE_URL, USAGE_URL])
  const expected = quotaRows({ rows: [...claudeWindows(rateLimits), ...changed.rows] }, COLUMNS - 2, T0 + POLL_MS)
  expect(rows(await corner($))).toEqual(expected.map(line => line.map(run => run.text).join('')))
})

test('incompatible garden data asks for an update, offline keeps Claude and polling recovers', async ($, on) => {
  const { clock } = setup(on, CLAUDE_LIMITS, { codex: [] }, undefined, PLANS)
  await start($, clock)
  expect(rows(await corner($))[0]).toBe('update Fern')
  await clock.advance(POLL_MS)
  await clock.settle()
  const local = rows(await corner($))
  expect(local.length).toBe(2)
  expect(local[1]?.startsWith('Claude ')).toBe(true)
  await clock.advance(POLL_MS)
  await clock.settle()
  expect(rows(await corner($)).length).toBe(4)
})

test('no subscriptions means no rows', async ($, on) => {
  const { clock } = setup(on, [], report([]))
  await start($, clock)
  expect(rows(await corner($))).toEqual([])
})

test('a headless session never asks the garden', async ($, on) => {
  const { clock, requests } = setup(on, [], PLANS)
  await start($, clock, false)
  expect(requests).toEqual([])
})

test('a default Claude worker shares only its plan windows with the router', async ($, on) => {
  const { clock, requests, env, reports } = setup(on, CLAUDE_LIMITS, {}, {})
  env.FERN_SHARE_USAGE = '1'
  await start($, clock, false)
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 100 }], changed: ['rateLimits'] })
  await clock.settle()
  expect(requests).toEqual([USAGE_URL, USAGE_URL])
  expect(reports).toEqual([report(claudeWindows(CLAUDE_LIMITS)), report([{ plan: 'Claude', window: '5h', used: 100, resets_at: null }])])
})
