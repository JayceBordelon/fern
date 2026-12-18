import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On, SessionRateLimit } from 'claude-code'
import { CODEX_READ_ID, CODEX_REQUESTS, CODEX_SERVER, POLL_MS, antigravityWindows, claudeWindows, codexWindows } from '../hooks/quota'
import { QUOTA_BAR_CELLS, contextBar, quotaRows } from '../hooks/surfaces'
import { CROZIER, DIM, FROND, MOSS, SECONDARY, cellsOf } from '../hooks/tokens'

const T0 = 1_800_000_000_000
const ROOT = '/work/countdown'
const COLUMNS = 120

// What `codex app-server` wrote for the read on codex 0.178.0, its account id and machine names blanked.
const CODEX_LINES = [
  '{"id":1,"result":{"userAgent":"fern/0.178.0 (Mac OS 26.5.2; arm64) ghostty/1.4.0 (fern; 1)","codexHome":"/home/.codex","platformFamily":"unix","platformOs":"macos"}}',
  '{"method":"remoteControl/status/changed","params":{"status":"disabled","serverName":"host.local","installationId":"00000000-0000-0000-0000-000000000000","environmentId":null},"emittedAtMs":1797625004054}',
  '{"id":2,"result":{"ordinaryUsageAllowed":true,"rateLimits":{"limitId":"codex","limitName":null,"normalModelSlug":null,"primary":{"usedPercent":13,"windowDurationMins":10080,"resetsAt":1798143791},"secondary":null,"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"prolite","rateLimitReachedType":null},"rateLimitsByLimitId":{"codex":{"limitId":"codex","limitName":null,"normalModelSlug":null,"primary":{"usedPercent":13,"windowDurationMins":10080,"resetsAt":1798143791},"secondary":null,"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"prolite","rateLimitReachedType":null}},"rateLimitResetCredits":{"availableCount":0,"credits":null},"accountId":"account","rateLimitUpsell":null}}',
]
const CODEX_OUT = CODEX_LINES.map(line => line + '\n').join('')

// What `agy usage --json` wrote on agy 1.6.0. Its fractions are what is left, not what is used.
const AGY_USAGE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-25T20:16:24Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.989983320236206, reset_time: '2026-12-25T20:16:24Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9899333119392395, reset_time: '2026-12-19T01:16:24Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
})

const CLAUDE_LIMITS: SessionRateLimit[] = [
  { kind: 'seven_day', percentUsed: 41.4, resetsAt: '2026-12-21T20:00:00Z' },
  { kind: 'five_hour', percentUsed: 23 },
  { kind: 'spend_limit', percentUsed: 104 },
]

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }
type Login = { codex: boolean; agy: boolean }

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

function setup(on: On, login: Login, limits: SessionRateLimit[]) {
  const clock = mock.clock(on, { now: T0 })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : undefined }))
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
  const ran: string[] = []
  const exit = (isIn: boolean) => ({ exitCode: isIn ? 0 : 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    ran.push(line)
    if (line === 'codex login status') return { value: exit(login.codex) }
    if (line === 'agy login --status') return { value: exit(login.agy) }
    if (line === 'agy usage --json') return { value: { ...exit(true), stdout: AGY_USAGE } }
    throw new Error(`not here: ${line}`)
  })
  const spawned: { argv: readonly string[]; input?: string }[] = []
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, input: e.input })
    // The read's answer comes split across two pieces, as a pipe may hand it over.
    const cut = CODEX_OUT.length - 40
    yield { stream: 'stdout' as const, text: CODEX_OUT.slice(0, cut) }
    yield { stream: 'stdout' as const, text: CODEX_OUT.slice(cut) }
    return { value: { code: 0, signal: null } }
  })
  return { clock, ran, spawned }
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

test('codex reads the app server answer once its line is whole, naming each window by its length', () => {
  expect(codexWindows(CODEX_OUT)).toEqual([{ label: 'wk', percent: 13 }])
  expect(codexWindows(CODEX_OUT.slice(0, -5))).toBe(undefined)
  expect(codexWindows(CODEX_LINES.slice(0, 2).join('\n') + '\n')).toBe(undefined)
  const both = JSON.stringify({ id: CODEX_READ_ID, result: { rateLimits: { primary: { usedPercent: 2.4, windowDurationMins: 300, resetsAt: null }, secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: null } } } })
  expect(codexWindows(both + '\n')).toEqual([
    { label: '5h', percent: 2 },
    { label: 'wk', percent: 60 },
  ])
  // The requests are the three lines the server is sent: initialize, initialized, then the read.
  expect(CODEX_REQUESTS.trimEnd().split('\n').map(line => (JSON.parse(line) as { method: string }).method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])
})

test('antigravity turns what is left into what is used, each window its most used group', () => {
  expect(antigravityWindows(AGY_USAGE)).toEqual([
    { label: '5h', percent: 1 },
    { label: 'wk', percent: 1 },
  ])
  const heavier = AGY_USAGE.replace('"remaining_fraction":1}', '"remaining_fraction":0.25}')
  expect(antigravityWindows(heavier)).toEqual([
    { label: '5h', percent: 1 },
    { label: 'wk', percent: 75 },
  ])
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

test('every plan signed in shows at the right of the footer, and each poll asks again after a while', async ($, on) => {
  const { clock, ran, spawned } = setup(on, { codex: true, agy: true }, CLAUDE_LIMITS)
  await start($, clock)
  expect(rows(await corner($))).toEqual([
    `claude       5h ${bar(23)}  23%  wk ${bar(41)}  41%`,
    `codex                      wk ${bar(13)}  13%`,
    `antigravity  5h ${bar(1)}   1%  wk ${bar(1)}   1%`,
  ])
  expect(spawned).toEqual([{ argv: CODEX_SERVER, input: CODEX_REQUESTS }])
  expect(ran.sort()).toEqual(['agy login --status', 'agy usage --json', 'codex login status'])
  await clock.advance(POLL_MS)
  await clock.settle()
  expect(spawned.length).toBe(2)
  // Claude's row follows the session's own measurements.
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 95 }], changed: ['rateLimits'] })
  await clock.settle()
  expect(rows(await corner($))[0]?.trimEnd()).toBe(`claude       5h ${bar(95)}  95%`)
})

test('a plan whose CLI is signed out has no row, and Claude off a subscription has none either', async ($, on) => {
  const { clock, ran, spawned } = setup(on, { codex: false, agy: false }, [])
  await start($, clock)
  expect(rows(await corner($))).toEqual([])
  expect(spawned).toEqual([])
  expect(ran.sort()).toEqual(['agy login --status', 'codex login status'])
})

test('a headless session asks no CLI', async ($, on) => {
  const { clock, ran } = setup(on, { codex: true, agy: true }, [])
  await start($, clock, false)
  expect(ran).toEqual([])
})
