import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import type { Agent, Msg } from '../types'

const run: Msg = { run: { run_id: 'r', harness: 'codex', label: null, started_ms: 1 } }
const event = (dkey: string, ts = Date.now()): Msg => ({ event: { run_id: 'r', agent_id: 'main', session_id: 's', harness: 'codex', kind: 'usage', ts_ms: ts, recv_ms: ts, dkey, tool: null, ok: null, dur_ms: null, tok_in: 10, tok_out: 5, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: 100, native_ref: 's' } })
const agent = (over: Partial<Agent> = {}): Agent => ({ run_id: 'r', agent_id: 'w1', parent_id: 'main', role: 'implementer', title: 'CLI picker and fern pref', family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh', access: null, first_ms: 1, ...over })

test('a retried request is stored once, numbered by the log\'s own sequence', () => {
  const store = new Store(':memory:')
  const first = store.write([run, event('a'), event('b')])
  expect(first.flatMap(m => ('event' in m ? [m.event.seq] : []))).toEqual([1, 2])
  expect(store.write([event('a')])).toEqual([])
  expect(store.eventsAfter(1).map(e => e.dkey)).toEqual(['b'])
  expect(store.export('r').length).toBe(3)
  expect(() => store.export('nope')).toThrow('no run nope')
})

test('agent titles are stored, updated on retitle, and kept across null upserts', () => {
  const store = new Store(':memory:')
  store.write([run, { agent: agent() }])
  expect(store.agents()[0]?.title).toBe('CLI picker and fern pref')
  store.write([{ agent: agent({ title: null, model: 'gpt-6.3-astra' }) }])
  expect(store.agents()[0]?.title).toBe('CLI picker and fern pref')
  store.write([{ agent: agent({ title: 'CLI picker defaults' }) }])
  expect(store.agents()[0]?.title).toBe('CLI picker defaults')
  store.close()
})

test('opening an older database adds the title column without losing existing agents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fern-store-'))
  const path = join(dir, 'fern.db')
  try {
    const legacy = new Database(path, { create: true })
    legacy.exec('CREATE TABLE agents (run_id TEXT, agent_id TEXT, parent_id TEXT, role TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id))')
    legacy.exec("INSERT INTO agents VALUES ('r', 'w1', 'main', 'reviewer', 'openai', 'gpt-6.3-astra', 'high', NULL, 1)")
    legacy.close()
    const store = new Store(path)
    expect(store.agents()).toEqual([expect.objectContaining({ agent_id: 'w1', role: 'reviewer', title: null })])
    store.write([{ agent: agent({ title: 'Refined review' }) }])
    expect(store.agents()[0]?.title).toBe('Refined review')
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('events past thirty days are dropped, the run stays', () => {
  const store = new Store(':memory:')
  const now = Date.now()
  store.write([run, event('old', now - 31 * 24 * 3600_000), event('new', now)])
  store.prune(now)
  expect(store.eventsAfter(0).map(e => e.dkey)).toEqual(['new'])
  expect(store.runs().length).toBe(1)
})
