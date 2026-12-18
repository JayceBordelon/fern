import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { CHECKED_KEY, CHECK_EVERY_MS, LATEST_URL, TIMEOUT_MS, UPDATE_COMMAND, compareVersions, isDue, isNewer, noticeText, parseVersion, readChecked, versionOf } from '../hooks/update'
import { USAGE_URL } from '../hooks/quota'
import { idleRight } from '../hooks/surfaces'
import { DIM, cellsOf } from '../hooks/tokens'
import { CAPS, IDLE_PHRASES } from '../hooks/words'

const T0 = 1_800_000_000_000
const HOUR = 60 * 60_000
const ROOT = '/work/countdown'
const RUNNING = '1.0.0'
const HINT = { isDraft: false, isWorking: false, hint: '⏵⏵ bypass permissions on (shift+tab to cycle) · ? for shortcuts' }
const COLUMNS = 120

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }
type Fetched = { url: string; init?: unknown }
// What the published manifest answers: a version, a failure, or a request that never comes back.
type Remote = { version: string } | { status: number } | 'throws' | 'hangs'

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Node).children ?? []).map(flat).join('')
}

function marks(node: unknown, text: string): Array<Record<string, unknown>> {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = el.type === 'Text' && flat(el) === text ? [el.props ?? {}] : []
  return [...own, ...(el.children ?? []).flatMap(kid => marks(kid, text))]
}

function manifest(version: string) {
  return JSON.stringify({ name: 'fern', version })
}

function setup(on: On, remote: Remote, options: { env?: Record<string, string>; store?: Record<string, unknown> } = {}) {
  const clock = mock.clock(on, { now: T0 })
  const store = new Map<string, unknown>(Object.entries(options.store ?? {}))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => (store.set(e.key, e.value), { value: undefined }))
  const env: Record<string, string> = { COLORTERM: 'truecolor', ...options.env }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  const fetched: Fetched[] = []
  let release: (() => void) | undefined
  on('http.fetch', async (_, e) => {
    if (e.url === USAGE_URL) return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
    fetched.push({ url: e.url, init: e.init })
    if (remote === 'throws') throw new Error('offline')
    if (remote === 'hangs') await new Promise<void>(resolve => (release = resolve))
    if (remote === 'hangs' || 'version' in remote) {
      const version = remote === 'hangs' ? '9.9.9' : remote.version
      return { value: { status: 200, ok: true, headers: {}, text: manifest(version) } }
    }
    return { value: { status: remote.status, ok: false, headers: {}, text: '' } }
  })
  on('fs.read', (_, e) => (e.path.endsWith('.claude-plugin/plugin.json') ? { value: manifest(RUNNING) } : { deny: 'not here' }))
  const shown: string[] = []
  on('agent.list', () => ({ value: [] }) as never)
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => (shown.push(e.text), { value: undefined }))
  on('ui.log', (_, e) => (shown.push(e.text), { value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5[1m]' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  return { clock, fetched, shown, store, release: () => release?.() }
}

async function start($: $, clock: MockClock, isInteractive = true) {
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive })
  await clock.settle()
}

async function band($: $) {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component: 'PromptHint',
    requestId: 'r1',
    viewport: { columns: COLUMNS, rows: 45, isFullscreen: true },
    props: HINT,
  } as unknown as Parameters<$['ui']['mount']>[0])
  const drawn = await ui.drawn()
  // The band stands in the engine's hint line, so hiding it is meant.
  expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return drawn
}

const NOTICE = noticeText('1.1.0')

test('versions compare by semver precedence, and only a well-formed newer one counts', () => {
  expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
  expect(compareVersions('1.0.1', '1.0.0')).toBeGreaterThan(0)
  expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0)
  expect(compareVersions('2.0.0', '10.0.0')).toBeLessThan(0)
  expect(compareVersions('v1.2.3', '1.2.3')).toBe(0)
  expect(compareVersions('1.2.3+build.7', '1.2.3')).toBe(0)
  // A prerelease comes before its release, and its parts compare numerically where both are numbers.
  expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBeLessThan(0)
  expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0)
  expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBeLessThan(0)
  expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.11')).toBeLessThan(0)
  expect(compareVersions('1.0.0-rc.1', '1.0.0-beta.11')).toBeGreaterThan(0)
  expect(isNewer('1.1.0', '1.0.0')).toBe(true)
  expect(isNewer('1.0.0', '1.0.0')).toBe(false)
  expect(isNewer('0.9.0', '1.0.0')).toBe(false)
  expect(isNewer('1.1.0-rc.1', '1.0.0')).toBe(true)
  expect(isNewer('1.0.0-rc.1', '1.0.0')).toBe(false)
  for (const bad of ['', '1', '1.0', '1.0.0.0', '01.0.0', 'latest', '1.0.0-', 'one.two.three']) {
    expect(parseVersion(bad)).toBe(undefined)
    expect(isNewer(bad, '1.0.0')).toBe(false)
    expect(isNewer('9.0.0', bad)).toBe(false)
  }
  expect(versionOf(manifest('1.2.3'))).toBe('1.2.3')
  expect(versionOf('{"version": 3}')).toBe(undefined)
  expect(versionOf('<html>rate limited</html>')).toBe(undefined)
})

test('a check is due a day after the last one, at once when there was none, and a stored value of another shape is none', () => {
  expect(isDue(undefined, T0)).toBe(true)
  expect(isDue({ at: T0, latest: null }, T0 + CHECK_EVERY_MS - 1)).toBe(false)
  expect(isDue({ at: T0, latest: null }, T0 + CHECK_EVERY_MS)).toBe(true)
  // A clock set back does not hold the next check off for longer than a day.
  expect(isDue({ at: T0, latest: null }, T0 - HOUR)).toBe(true)
  expect(readChecked({ at: T0, latest: '1.1.0' })).toEqual({ at: T0, latest: '1.1.0' })
  expect(readChecked({ at: T0, latest: 'soon' })).toEqual({ at: T0, latest: null })
  for (const odd of [undefined, null, 'x', 5, { latest: '1.1.0' }, { at: 'yesterday' }]) expect(readChecked(odd)).toBe(undefined)
})

test('a newer release shows one dim line in the band, a plain GET of the published manifest being the only request', async ($, on) => {
  const { clock, fetched, shown, store } = setup(on, { version: '1.1.0' })
  await start($, clock)
  expect(fetched).toEqual([{ url: LATEST_URL, init: undefined }])
  expect(LATEST_URL.startsWith('https://')).toBe(true)
  const drawn = await band($)
  expect(flat(drawn).trimEnd().endsWith(NOTICE)).toBe(true)
  expect(NOTICE).toBe(`fern 1.1.0 available · ${UPDATE_COMMAND}`)
  expect(marks(drawn, NOTICE)[0]?.color).toBe(DIM.hex)
  // Nothing else is said: no toast and no log line.
  expect(shown.filter(text => text.includes('1.1.0'))).toEqual([])
  expect(store.get(CHECKED_KEY)).toEqual({ at: T0, latest: '1.1.0' })
})

test('the first prompt puts the notice away for the rest of the session, a reload included', async ($, on) => {
  const { clock, fetched } = setup(on, { version: '1.1.0' })
  await start($, clock)
  expect(flat(await band($))).toContain(NOTICE)
  await $.turn.start({ text: 'go', turnId: 'main' })
  await clock.settle()
  await $.turn.complete({ turnId: 'main' } as never).catch(() => undefined)
  await clock.settle()
  expect(flat(await band($))).not.toContain(NOTICE)
  await start($, clock)
  expect(flat(await band($))).not.toContain(NOTICE)
  expect(fetched.length).toBe(1)
})

for (const version of [RUNNING, '0.9.0', '1.0.0-rc.2', 'garbage']) {
  test(`no notice when the published version is ${version}, and the band keeps its idle phrase`, async ($, on) => {
    const { clock } = setup(on, { version })
    await start($, clock)
    const text = flat(await band($))
    expect(text).not.toContain('available')
    expect(IDLE_PHRASES.some(phrase => text.trimEnd().endsWith(phrase))).toBe(true)
  })
}

test('the check runs at most once a day: a recent one answers from the store, an old one asks again', async ($, on) => {
  const recent = setup(on, { version: '1.2.0' }, { store: { [CHECKED_KEY]: { at: T0 - 23 * HOUR, latest: '1.1.0' } } })
  await start($, recent.clock)
  expect(recent.fetched).toEqual([])
  // The remembered release is still announced, without asking.
  expect(flat(await band($))).toContain(NOTICE)
  expect(recent.store.get(CHECKED_KEY)).toEqual({ at: T0 - 23 * HOUR, latest: '1.1.0' })
})

test('a day-old check asks again and keeps the answer', async ($, on) => {
  const old = setup(on, { version: '1.2.0' }, { store: { [CHECKED_KEY]: { at: T0 - 25 * HOUR, latest: '1.1.0' } } })
  await start($, old.clock)
  expect(old.fetched.length).toBe(1)
  expect(flat(await band($))).toContain(noticeText('1.2.0'))
  expect(old.store.get(CHECKED_KEY)).toEqual({ at: T0, latest: '1.2.0' })
})

test('a network error says nothing and counts as the day\'s check, keeping the last version heard of', async ($, on) => {
  const { clock, fetched, shown, store } = setup(on, 'throws', { store: { [CHECKED_KEY]: { at: T0 - 30 * HOUR, latest: RUNNING } } })
  await start($, clock)
  expect(fetched.length).toBe(1)
  expect(flat(await band($))).not.toContain('available')
  expect(shown.filter(text => /update|offline|fetch/i.test(text))).toEqual([])
  expect(store.get(CHECKED_KEY)).toEqual({ at: T0, latest: RUNNING })
})

test('an error status says nothing either', async ($, on) => {
  const { clock, store } = setup(on, { status: 503 })
  await start($, clock)
  expect(flat(await band($))).not.toContain('available')
  expect(store.get(CHECKED_KEY)).toEqual({ at: T0, latest: null })
})

test('a request that never answers gives up after the timeout, holds nothing up, and a late answer is ignored', async ($, on) => {
  const { clock, fetched, release, store } = setup(on, 'hangs')
  // The session starts without waiting on the request.
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(fetched.length).toBe(1)
  expect(store.get(CHECKED_KEY)).toBe(undefined)
  await clock.advance(TIMEOUT_MS)
  await clock.settle()
  expect(store.get(CHECKED_KEY)).toEqual({ at: T0, latest: null })
  release()
  await clock.settle()
  expect(flat(await band($))).not.toContain('available')
})

test('FERN_UPDATE_CHECK=0 turns the check off: no request, nothing stored, no notice', async ($, on) => {
  const { clock, fetched, store } = setup(on, { version: '1.1.0' }, { env: { FERN_UPDATE_CHECK: '0' } })
  await start($, clock)
  expect(fetched).toEqual([])
  expect(store.get(CHECKED_KEY)).toBe(undefined)
  expect(flat(await band($))).not.toContain('available')
})

test('the check stays off under CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC and in a session nobody sees', async ($, on) => {
  const quiet = setup(on, { version: '1.1.0' }, { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } })
  await start($, quiet.clock)
  expect(quiet.fetched).toEqual([])
})

test('a headless session asks nothing', async ($, on) => {
  const { clock, fetched } = setup(on, { version: '1.1.0' })
  await start($, clock, false)
  expect(fetched).toEqual([])
})

test('the notice takes the idle phrase\'s place only while it fits whole', () => {
  expect(idleRight(NOTICE, 80)).toBe(NOTICE)
  expect(idleRight(NOTICE, cellsOf(NOTICE) + 2)).toBe(NOTICE)
  const narrow = idleRight(NOTICE, cellsOf(NOTICE) + 1)
  expect(cellsOf(narrow)).toBe(CAPS.idle)
  expect(IDLE_PHRASES).toContain(narrow.trim())
  expect(cellsOf(idleRight(undefined, 80))).toBe(CAPS.idle)
})
