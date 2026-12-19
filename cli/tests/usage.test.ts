import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QuotaWindow } from '../draw/types'
import { Daemon } from '../daemon'
import { GARDEN_URL } from '../paths'
import { Usage } from '../usage'

let dir: string
let usage: Usage
const mode = (name: string) => writeFileSync(join(dir, 'mode'), name)
const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fern-usage-'))
  usage = new Usage(name => [process.execPath, join(import.meta.dir, 'fixtures/usage.ts'), dir, name])
  mode('in')
})

afterEach(async () => {
  await usage.stop()
  rmSync(dir, { recursive: true, force: true })
})

async function until(ready: () => boolean) {
  const end = Date.now() + 2000
  while (!ready() && Date.now() < end) await Bun.sleep(5)
  expect(ready()).toBe(true)
}

const codex: QuotaWindow = { plan: 'ChatGPT Pro Lite', window: 'week', used: 13, resets_at: '2026-12-24T20:23:11.000Z' }
const gemini: QuotaWindow[] = [
  { plan: 'Antigravity Gemini', window: '5h', used: 3, resets_at: '2026-12-19T01:16:24Z' },
  { plan: 'Antigravity Gemini', window: 'week', used: 1, resets_at: '2026-12-25T20:16:24Z' },
]
const hosted: QuotaWindow[] = [
  { plan: 'Antigravity Claude/GPT', window: '5h', used: 0, resets_at: null },
  { plan: 'Antigravity Claude/GPT', window: 'week', used: 0, resets_at: null },
]
const snapshot = { version: 1, rows: [codex, ...gemini, ...hosted] }
const empty = { version: 1, rows: [] }
const hasCodex = () => usage.current.rows.some(row => row.plan.startsWith('ChatGPT'))

test('a read keeps both Codex windows even when only the per-limit snapshot reports 5h', async () => {
  mode('both')
  await usage.refresh()
  await until(hasCodex)
  expect(usage.current.rows).toEqual([
    { ...codex, window: '5h', used: 42, resets_at: new Date(1797643791000).toISOString() },
    ...snapshot.rows,
  ])
})

test('one server answers split lines, merges sparse updates and replaces them on the next full read', async () => {
  usage.start()
  await until(() => hasCodex() && usage.current.rows.length === 5)
  expect(usage.current).toEqual(snapshot)
  mode('update')
  await usage.refresh()
  await until(() => usage.current.rows.length === 6)
  expect(usage.current.rows).toEqual([
    { ...codex, window: '5h', used: 21, resets_at: null },
    codex, ...gemini, hosted[0]!, { ...hosted[1]!, used: 75 },
  ])
  mode('in')
  await usage.refresh()
  await until(() => usage.current.rows.length === 5)
  expect(usage.current).toEqual(snapshot)
  await usage.stop()
  expect(calls().filter(line => !line.includes('login') && !line.startsWith('agy') && !line.startsWith('claude'))).toEqual([
    'codex app-server', 'initialize', 'initialized', 'account/rateLimits/read', 'account/rateLimits/read', 'account/rateLimits/read', 'closed',
  ])
})

test('login starts the providers, logout clears both rows and closes stdin', async () => {
  mode('out')
  await usage.refresh()
  expect(calls().sort()).toEqual(['agy login --status', 'claude auth status --json', 'codex login status'])
  expect(usage.current).toEqual(empty)
  mode('in')
  await usage.refresh()
  await until(hasCodex)
  expect(usage.current).toEqual(snapshot)
  mode('out')
  await usage.refresh()
  expect(usage.current).toEqual(empty)
  expect(calls()).toContain('closed')
  expect(calls().filter(line => line === 'agy usage --json')).toHaveLength(1)
})

test('shutdown cancels an in-flight Antigravity command and waits for Codex to close', async () => {
  mode('busy')
  usage.start()
  await until(() => hasCodex() && calls().includes('agy usage --json'))
  await usage.stop()
  expect(usage.current).toEqual(empty)
  expect(calls()).toContain('closed')
})

test('a failed read drops stale figures and an unexpected server exit leaves Antigravity alone', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await usage.refresh()
    await until(hasCodex)
    mode('error')
    await usage.refresh()
    await until(() => !hasCodex())
    expect(usage.current).toEqual(empty)
    expect(log).toHaveBeenCalledTimes(2)
    mode('in')
    await usage.refresh()
    await until(hasCodex)
    mode('exit')
    await usage.refresh()
    await until(() => !hasCodex())
    expect(usage.current).toEqual({ version: 1, rows: [...gemini, ...hosted] })
    expect(log).toHaveBeenCalledWith('fern: codex app-server exited (7)')
  } finally {
    log.mockRestore()
  }
})

test('GET /usage returns the versioned snapshot and never starts a provider', async () => {
  const daemon = new Daemon({}, ':memory:', usage)
  const url = GARDEN_URL + '/usage'
  try {
    expect(await (await daemon.http(new Request(url))).json()).toEqual(empty)
    await usage.refresh()
    await until(hasCodex)
    const before = calls()
    const response = await daemon.http(new Request(url))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(snapshot)
    expect((await daemon.http(new Request(url, { method: 'POST' }))).ok).toBe(false)
    expect(calls()).toEqual(before)
  } finally {
    await daemon.stop()
  }
  expect(calls()).toContain('closed')
})

test('routing checks logins, waits for limits and keeps the two Antigravity pools separate', async () => {
  usage.start()
  expect(await usage.available()).toEqual({
    claude: [], codex: [codex], gemini, '3p': hosted,
  })
  expect(calls()).toContain('claude auth status --json')
  mode('update')
  await usage.refresh()
  const available = await usage.available()
  expect(available.gemini).toEqual(gemini)
  expect(available['3p']?.[1]?.used).toBe(75)
  mode('out')
  expect(await usage.available()).toEqual({})
})

test('Claude reports only plan windows and a report cannot establish login', async () => {
  const daemon = new Daemon({}, ':memory:', usage)
  const post = (body: unknown) => daemon.http(new Request(GARDEN_URL + '/usage', {
    method: 'POST', headers: { 'X-Fern-Claude': '1' }, body: JSON.stringify(body),
  }))
  try {
    const row: QuotaWindow = { plan: 'Claude', window: '5h', used: 100, resets_at: '2026-12-19T02:00:00Z' }
    expect((await post([row])).status).toBe(400)
    expect((await post({ version: 1, rows: [{ ...row, used: 101 }] })).status).toBe(400)
    expect((await post({ version: 1, rows: [{ ...row, email: 'unused@example.com' }] })).status).toBe(204)
    expect(usage.current.rows).toEqual([row])
    const named = { ...row, plan: 'Claude Max 20x' }
    expect((await usage.available()).claude).toEqual([named])
    expect(usage.current.rows).toEqual([named])
    mode('out')
    expect((await usage.available()).claude).toBeUndefined()
  } finally {
    await daemon.stop()
  }
})

test('live viewers asking for plans get the current usage first and each change once', async () => {
  const daemon = new Daemon({}, ':memory:', usage)
  const stream = (query: string) => daemon.http(new Request(GARDEN_URL + '/stream' + query))
  const viewer = (await stream('?usage=1')).text()
  const legacy = (await stream('')).text()
  const report = { version: 1, rows: [{ plan: 'Claude', window: 'week', used: 35, resets_at: null }] }
  try {
    usage.noteClaude(report)
    usage.noteClaude(report)
    expect(await daemon.store.eventsAfter(0)).toEqual([])
  } finally {
    await daemon.stop()
  }
  const lines = (await viewer).trim().split('\n').map(line => JSON.parse(line))
  expect(lines).toEqual([{ usage: empty }, { usage: report }])
  expect((await legacy).trim()).toBe('')
})

test('concurrent worker starts share one login check per provider', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => usage.available()))
  expect(calls()).toHaveLength(3)
  for (const result of results) expect(result).toEqual(results[0]!)
})
