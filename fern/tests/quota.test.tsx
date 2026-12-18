import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On, SessionRateLimit } from 'claude-code'
import { POLL_MS, USAGE_URL, claudeReport, claudeWindows } from '../hooks/quota'
import { QUOTA_BAR_CELLS, contextBar, quotaRows } from '../hooks/surfaces'
import { CROZIER, DIM, FROND, MOSS, SECONDARY, cellsOf } from '../hooks/tokens'

const T0 = 1_800_000_000_000
const ROOT = '/work/countdown'
const COLUMNS = 120

const PLANS = {
  codex: [{ label: 'wk', percent: 13 }],
  antigravity: [{ label: '5h', percent: 1 }, { label: 'wk', percent: 1 }],
}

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

async function corner($: $) {
  const ui = await $.ui.mount({ plugin: 'fern', surface: 'terminal', component: 'SessionMode', requestId: 'r1', viewport: { columns: COLUMNS, rows: 45, isFullscreen: true }, props: { modes: ['focus'] } } as unknown as Parameters<$['ui']['mount']>[0])
  const drawn = await ui.drawn()
  // Plan usage stands in the engine's mode labels, so hiding them is meant.
  expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return drawn
}

const bar = (percent: number) => Object.values(contextBar(percent, QUOTA_BAR_CELLS)).join('')

test('claude reads its five hour and weekly windows from the session, in that order, and leaves a spend limit out', () => {
  expect(claudeWindows(CLAUDE_LIMITS)).toEqual([
    { label: '5h', percent: 23 },
    { label: 'wk', percent: 41 },
  ])
  expect(claudeWindows([])).toEqual([])
})

test('a row per plan in a fixed order, its windows in columns that line up, a blank where a plan reports none', () => {
  const drawn = quotaRows({ antigravity: [{ label: '5h', percent: 1 }, { label: 'wk', percent: 1 }], codex: [{ label: 'wk', percent: 13 }], claude: [{ label: '5h', percent: 23 }, { label: 'wk', percent: 77 }] })
  const text = drawn.map(runs => runs.map(run => run.text).join(''))
  expect(text).toEqual([
    `claude       5h ${bar(23)}  23%  wk ${bar(77)}  77%`,
    `codex                      wk ${bar(13)}  13%`,
    `antigravity  5h ${bar(1)}   1%  wk ${bar(1)}   1%`,
  ])
  for (const row of text) expect(cellsOf(row)).toBe(cellsOf(text[0] ?? ''))
  const claude = drawn[0] ?? []
  expect(claude[0]?.tone).toBe(SECONDARY)
  expect(claude.find(run => run.text === contextBar(23, QUOTA_BAR_CELLS).fill)?.tone).toBe(FROND)
  expect(claude.find(run => run.text === contextBar(77, QUOTA_BAR_CELLS).fill)?.tone).toBe(CROZIER)
  expect(claude.find(run => run.text === contextBar(23, QUOTA_BAR_CELLS).track)?.tone).toBe(MOSS)
  expect(claude.find(run => run.text === '  23%')?.tone).toBe(DIM)
  expect(quotaRows({})).toEqual([])
  expect(quotaRows({ codex: [] })).toEqual([])
})

test('the footer reads the garden once a minute and Claude from the session', async ($, on) => {
  const { clock, requests } = setup(on, CLAUDE_LIMITS, PLANS, { ...PLANS, claude: [], codex: [{ label: 'wk', percent: 21 }] })
  await start($, clock)
  expect(rows(await corner($))).toEqual([
    `claude       5h ${bar(23)}  23%  wk ${bar(41)}  41%`,
    `codex                      wk ${bar(13)}  13%`,
    `antigravity  5h ${bar(1)}   1%  wk ${bar(1)}   1%`,
  ])
  expect(requests).toEqual(['http://127.0.0.1:4319/usage'])
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 95 }], changed: ['rateLimits'] })
  await clock.advance(POLL_MS)
  await clock.settle()
  expect(requests).toEqual([USAGE_URL, USAGE_URL])
  expect(rows(await corner($)).map(row => row.trimEnd())).toEqual([
    `claude       5h ${bar(95)}  95%`,
    `codex                      wk ${bar(21)}  21%`,
    `antigravity  5h ${bar(1)}   1%  wk ${bar(1)}   1%`,
  ])
})

test('when the garden goes away only Claude stays, and the next read can bring a row back', async ($, on) => {
  const { clock } = setup(on, CLAUDE_LIMITS, PLANS, undefined, { codex: PLANS.codex, antigravity: [null] })
  await start($, clock)
  expect(rows(await corner($)).length).toBe(3)
  await clock.advance(POLL_MS)
  await clock.settle()
  expect(rows(await corner($))).toEqual([`claude  5h ${bar(23)}  23%  wk ${bar(41)}  41%`])
  await clock.advance(POLL_MS)
  await clock.settle()
  expect(rows(await corner($)).length).toBe(2)
})

test('no subscriptions means no rows', async ($, on) => {
  const { clock } = setup(on, [], {})
  await start($, clock)
  expect(rows(await corner($))).toEqual([])
})

test('a headless session never asks the garden', async ($, on) => {
  const { clock, requests } = setup(on, [], PLANS)
  await start($, clock, false)
  expect(requests).toEqual([])
})

test('a default Claude worker shares only its plan windows and their resets with the garden', async ($, on) => {
  const { clock, requests, env, reports } = setup(on, CLAUDE_LIMITS, {}, {})
  env.FERN_SHARE_USAGE = '1'
  await start($, clock, false)
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 100 }], changed: ['rateLimits'] })
  await clock.settle()
  expect(requests).toEqual([USAGE_URL, USAGE_URL])
  expect(claudeReport(CLAUDE_LIMITS)).toEqual([
    { label: '5h', percent: 23, resetsAt: null },
    { label: 'wk', percent: 41, resetsAt: '2026-12-21T20:00:00Z' },
  ])
  expect(reports).toEqual([claudeReport(CLAUDE_LIMITS), [{ label: '5h', percent: 100, resetsAt: null }]])
})
