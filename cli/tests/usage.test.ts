import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

const codex = [{ label: 'wk', percent: 13 }]
const antigravity = [{ label: '5h', percent: 1 }, { label: 'wk', percent: 1 }]

test('one server answers split lines, merges sparse updates and replaces them on the next full read', async () => {
  usage.start()
  await until(() => !!usage.current.codex && !!usage.current.antigravity)
  expect(usage.current).toEqual({ codex, antigravity })
  mode('update')
  await usage.refresh()
  await until(() => usage.current.codex?.length === 2)
  expect(usage.current).toEqual({
    codex: [{ label: '5h', percent: 21 }, ...codex],
    antigravity: [{ label: '5h', percent: 1 }, { label: 'wk', percent: 75 }],
  })
  mode('in')
  await usage.refresh()
  await until(() => usage.current.codex?.length === 1)
  expect(usage.current).toEqual({ codex, antigravity })
  await usage.stop()
  expect(calls().filter(line => !line.includes('login') && !line.startsWith('agy'))).toEqual([
    'codex app-server', 'initialize', 'initialized', 'account/rateLimits/read', 'account/rateLimits/read', 'account/rateLimits/read', 'closed',
  ])
})

test('login starts the providers, logout clears both rows and closes stdin', async () => {
  mode('out')
  await usage.refresh()
  expect(calls().sort()).toEqual(['agy login --status', 'codex login status'])
  expect(usage.current).toEqual({})
  mode('in')
  await usage.refresh()
  await until(() => !!usage.current.codex)
  expect(usage.current).toEqual({ codex, antigravity })
  mode('out')
  await usage.refresh()
  expect(usage.current).toEqual({})
  expect(calls()).toContain('closed')
  expect(calls().filter(line => line === 'agy usage --json')).toHaveLength(1)
})

test('shutdown cancels an in-flight Antigravity command and waits for Codex to close', async () => {
  mode('busy')
  usage.start()
  await until(() => !!usage.current.codex && calls().includes('agy usage --json'))
  await usage.stop()
  expect(usage.current).toEqual({})
  expect(calls()).toContain('closed')
})

test('a failed read drops stale figures and an unexpected server exit leaves Antigravity alone', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await usage.refresh()
    await until(() => !!usage.current.codex)
    mode('error')
    await usage.refresh()
    await until(() => !usage.current.codex)
    expect(usage.current).toEqual({})
    expect(log).toHaveBeenCalledTimes(2)
    mode('in')
    await usage.refresh()
    await until(() => !!usage.current.codex)
    mode('exit')
    await usage.refresh()
    await until(() => !usage.current.codex)
    expect(usage.current).toEqual({ antigravity })
    expect(log).toHaveBeenCalledWith('fern: codex app-server exited (7)')
  } finally {
    log.mockRestore()
  }
})

test('GET /usage reads only the current percentages and never starts a provider', async () => {
  const daemon = new Daemon({}, ':memory:', usage)
  const url = GARDEN_URL + '/usage'
  try {
    expect(await (await daemon.http(new Request(url))).json()).toEqual({})
    await usage.refresh()
    await until(() => !!usage.current.codex)
    const before = calls()
    const response = await daemon.http(new Request(url))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ codex, antigravity })
    expect((await daemon.http(new Request(url, { method: 'POST' }))).ok).toBe(false)
    expect(calls()).toEqual(before)
  } finally {
    await daemon.stop()
  }
  expect(calls()).toContain('closed')
})

test('routing checks logins, waits for limits and keeps the two Antigravity pools separate', async () => {
  usage.start()
  expect(await usage.available(null)).toEqual({
    claude: [], codex, gemini: antigravity, '3p': [{ label: '5h', percent: 0 }, { label: 'wk', percent: 0 }],
  })
  expect(calls()).toContain('claude auth status --json')
  mode('update')
  await usage.refresh()
  const available = await usage.available(null)
  expect(available.gemini).toEqual(antigravity)
  expect(available['3p']?.[1]?.percent).toBe(75)
  expect(await usage.available({ name: 'side', harness: 'codex', config_dir: dir, label: 'side', permissions: 'default' })).toEqual({ codex: [] })
  mode('out')
  expect(await usage.available(null)).toEqual({})
})

test('Claude reports only plan windows and a report cannot establish login', async () => {
  const daemon = new Daemon({}, ':memory:', usage)
  const post = (body: unknown) => daemon.http(new Request(GARDEN_URL + '/usage', {
    method: 'POST', headers: { 'X-Fern-Claude': '1' }, body: JSON.stringify(body),
  }))
  try {
    expect((await post([{ label: 'other', percent: 40 }])).status).toBe(400)
    expect((await post([{ label: '5h', percent: 100, email: 'unused@example.com' }])).status).toBe(204)
    expect(usage.current).toEqual({ claude: [{ label: '5h', percent: 100 }] })
    expect((await usage.available(null)).claude).toEqual([{ label: '5h', percent: 100 }])
    mode('out')
    expect((await usage.available(null)).claude).toBeUndefined()
  } finally {
    await daemon.stop()
  }
})

test('each harness logs its readings with their resets, and an unchanged check adds no row', async () => {
  const daemon = new Daemon({}, ':memory:', usage)
  const quotas = () => daemon.store.eventsAfter(0).filter(e => e.kind === 'measurement').map(e => [e.harness, e.quota_pool, e.quota_window, e.quota_pct, e.quota_reset_ms])
  try {
    await usage.refresh()
    await until(() => quotas().length === 5)
    expect(quotas().sort()).toEqual([
      ['agy', '3p', '5h', 0, null],
      ['agy', '3p', 'wk', 0, null],
      ['agy', 'gemini', '5h', 1, Date.parse('2026-12-19T01:16:24Z')],
      ['agy', 'gemini', 'wk', 1, Date.parse('2026-12-25T20:16:24Z')],
      ['codex', 'codex', 'wk', 13, 1_798_143_791_000],
    ])
    await usage.refresh()
    await usage.available(null)
    expect(calls().filter(line => line === 'account/rateLimits/read')).toHaveLength(2)
    expect(quotas()).toHaveLength(5)
    const post = (body: unknown) => daemon.http(new Request(GARDEN_URL + '/usage', { method: 'POST', headers: { 'X-Fern-Claude': '1' }, body: JSON.stringify(body) }))
    expect((await post([{ label: 'wk', percent: 41, resetsAt: 'soon' }])).status).toBe(400)
    expect((await post([{ label: '5h', percent: 23, resetsAt: null }, { label: 'wk', percent: 41, resetsAt: '2026-12-21T20:00:00Z' }])).status).toBe(204)
    expect((await post([{ label: '5h', percent: 23, resetsAt: null }, { label: 'wk', percent: 41, resetsAt: '2026-12-21T20:00:00Z' }])).status).toBe(204)
    expect(quotas().filter(row => row[0] === 'claude-code')).toEqual([
      ['claude-code', 'claude', '5h', 23, null],
      ['claude-code', 'claude', 'wk', 41, Date.parse('2026-12-21T20:00:00Z')],
    ])
    expect(usage.current.claude).toEqual([{ label: '5h', percent: 23 }, { label: 'wk', percent: 41 }])
  } finally {
    await daemon.stop()
  }
})
