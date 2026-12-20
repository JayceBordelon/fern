import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QuotaWindow } from '../draw/types'
import { Daemon } from '../daemon'
import { GARDEN_URL } from '../paths'
import { Usage } from '../usage'

let dir: string
let usage: Usage
const mode = (name: string) => writeFileSync(join(dir, 'mode'), name)
const calls = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []
const count = (line: string) => calls().filter(call => call === line).length
// Timing is injected so idle and periodic behavior runs in milliseconds. The default matches production.
const fixture = (timing = { check: 5 * 60_000, idle: 60_000 }) => new Usage(name => [process.execPath, join(import.meta.dir, 'fixtures/usage.ts'), dir, name], timing)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fern-usage-'))
  usage = fixture()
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
  await usage.refresh()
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
  const pass = usage.refresh()
  await until(() => hasCodex() && calls().includes('agy usage --json'))
  await usage.stop()
  await pass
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
    expect(calls()).toEqual([])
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

test('routing checks logins, reads limits and keeps the two Antigravity pools separate', async () => {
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
    expect(usage.current.rows.filter(one => one.plan.startsWith('Claude'))).toEqual([named])
    mode('out')
    expect((await usage.available()).claude).toBeUndefined()
  } finally {
    await daemon.stop()
  }
})

test('live viewers asking for plans get the current usage first and each change once', async () => {
  const quiet = new Usage(() => null)
  const daemon = new Daemon({}, ':memory:', quiet)
  const stream = (query: string) => daemon.http(new Request(GARDEN_URL + '/stream' + query))
  const viewer = (await stream('?usage=1')).text()
  const legacy = (await stream('')).text()
  const report = { version: 1, rows: [{ plan: 'Claude', window: 'week', used: 35, resets_at: null }] }
  try {
    quiet.noteClaude(report)
    quiet.noteClaude(report)
    expect(await daemon.store.eventsAfter(0)).toEqual([])
  } finally {
    await daemon.stop()
  }
  const lines = (await viewer).trim().split('\n').map(line => JSON.parse(line))
  expect(lines).toEqual([{ usage: empty }, { usage: report }])
  expect((await legacy).trim()).toBe('')
})

test('concurrent routing reads share one login check per provider, one server and one read', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => usage.available()))
  for (const cmd of ['claude auth status --json', 'codex login status', 'agy login --status']) expect(count(cmd)).toBe(1)
  expect(count('codex app-server')).toBe(1)
  expect(count('account/rateLimits/read')).toBe(1)
  expect(count('agy usage --json')).toBe(1)
  for (const result of results) expect(result).toEqual(results[0]!)
  expect(results[0]).toEqual({ claude: [], codex: [codex], gemini, '3p': hosted })
})

test('the Codex server closes after the idle window and no timer reopens it', async () => {
  usage = fixture({ check: 20, idle: 30 })
  expect(await usage.available()).toMatchObject({ codex: [codex] })
  await until(() => calls().includes('closed'))
  expect(usage.current).toEqual(empty)
  await Bun.sleep(120)
  expect(count('codex app-server')).toBe(1)
  expect(count('agy usage --json')).toBe(1)
  expect(count('codex login status')).toBe(1)
})

test('a viewer asking for plan usage holds the helper until it disconnects', async () => {
  usage = fixture({ check: 60_000, idle: 30 })
  const daemon = new Daemon({}, ':memory:', usage)
  try {
    const viewer = await daemon.http(new Request(GARDEN_URL + '/stream?usage=1'))
    await until(hasCodex)
    await Bun.sleep(120)
    expect(calls()).not.toContain('closed')
    expect(hasCodex()).toBe(true)
    await viewer.body!.cancel()
    await until(() => calls().includes('closed'))
    expect(usage.current).toEqual(empty)
  } finally {
    await daemon.stop()
  }
})

test('a compact viewer without usage=1 starts no quota helper', async () => {
  usage = fixture({ check: 20, idle: 30 })
  const daemon = new Daemon({}, ':memory:', usage)
  try {
    const viewer = await daemon.http(new Request(GARDEN_URL + '/stream'))
    await Bun.sleep(60)
    expect(calls()).toEqual([])
    await viewer.body!.cancel()
  } finally {
    await daemon.stop()
  }
})

test('an explicit refresh answers with fresh quotas and then lets the helper idle out', async () => {
  usage = fixture({ check: 60_000, idle: 30 })
  const daemon = new Daemon({}, ':memory:', usage)
  try {
    const refresh = GARDEN_URL + '/usage/refresh'
    expect((await daemon.http(new Request(refresh, { method: 'POST' }))).ok).toBe(false)
    expect(calls()).toEqual([])
    const response = await daemon.http(new Request(refresh, { method: 'POST', headers: { 'x-fern-refresh': '1' } }))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(snapshot)
    await until(() => calls().includes('closed'))
  } finally {
    await daemon.stop()
  }
})

test('the periodic refresh runs only while a viewer holds demand', async () => {
  usage = fixture({ check: 20, idle: 30 })
  const daemon = new Daemon({}, ':memory:', usage)
  try {
    const viewer = await daemon.http(new Request(GARDEN_URL + '/stream?usage=1'))
    await until(() => count('agy usage --json') >= 3)
    await viewer.body!.cancel()
    await until(() => calls().includes('closed'))
    const after = count('agy usage --json')
    await Bun.sleep(120)
    expect(count('agy usage --json')).toBe(after)
  } finally {
    await daemon.stop()
  }
})

test('the idle timer never closes the helper while a read is pending', async () => {
  usage = fixture({ check: 60_000, idle: 10 })
  mode('busy')
  const release = usage.hold()
  await until(() => hasCodex() && calls().includes('agy usage --json'))
  release()
  await Bun.sleep(100)
  expect(calls()).not.toContain('closed')
  expect(hasCodex()).toBe(true)
  await usage.stop()
  expect(calls()).toContain('closed')
})

test('routing leaves out a provider whose read failed instead of counting it as spare', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    mode('error')
    expect(await usage.available()).toEqual({ claude: [] })
  } finally {
    log.mockRestore()
  }
})
