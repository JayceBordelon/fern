import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import type { Agent, Msg } from '../types'

const run = (run_id = 'r', started_ms = 1): Msg => ({ run: { run_id, harness: 'codex', label: null, started_ms } })
const event = (dkey: string, ts = Date.now(), run_id = 'r'): Msg => ({ event: { run_id, agent_id: 'main', session_id: 's', harness: 'codex', kind: 'usage', ts_ms: ts, recv_ms: ts, dkey, tool: null, ok: null, dur_ms: null, tok_in: 10, tok_out: 5, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: 100, native_ref: 's' } })
const agent = (over: Partial<Agent> = {}): Agent => ({ run_id: 'r', agent_id: 'w1', parent_id: 'main', role: 'implementer', title: 'CLI picker and fern pref', family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh', access: null, first_ms: 1, ...over })

test('a retried request is stored once through the store worker, numbered by the log\'s own sequence', async () => {
  const store = new Store(':memory:')
  try {
    const first = await store.write([run(), event('a'), event('b')])
    expect(first.flatMap(m => ('event' in m ? [m.event.seq] : []))).toEqual([1, 2])
    expect(await store.write([event('a')])).toEqual([])
    expect((await store.eventsAfter(1)).map(e => e.dkey)).toEqual(['b'])
    expect((await store.runs()).length).toBe(1)
    const snap = await store.snapshot(0)
    expect(snap.runs.length).toBe(1)
    expect(snap.events.length).toBe(2)
  } finally {
    await store.close()
  }
})

test('agent titles are stored, updated on retitle, and kept across null upserts', async () => {
  const store = new Store(':memory:')
  try {
    await store.write([run(), { agent: agent() }])
    expect((await store.agents())[0]?.title).toBe('CLI picker and fern pref')
    await store.write([{ agent: agent({ title: null, model: 'gpt-6.3-astra' }) }])
    expect((await store.agents())[0]?.title).toBe('CLI picker and fern pref')
    await store.write([{ agent: agent({ title: 'CLI picker defaults' }) }])
    expect((await store.agents())[0]?.title).toBe('CLI picker defaults')
  } finally {
    await store.close()
  }
})

test('opening an older database adds the title column and sync tables without losing existing agents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fern-store-'))
  const path = join(dir, 'fern.db')
  try {
    const legacy = new Database(path, { create: true })
    legacy.exec('CREATE TABLE agents (run_id TEXT, agent_id TEXT, parent_id TEXT, role TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id))')
    legacy.exec("INSERT INTO agents VALUES ('r', 'w1', 'main', 'reviewer', 'openai', 'gpt-6.3-astra', 'high', NULL, 1)")
    legacy.close()
    const store = new Store(path)
    try {
      expect(await store.agents()).toEqual([expect.objectContaining({ agent_id: 'w1', role: 'reviewer', title: null })])
      await store.write([{ agent: agent({ title: 'Refined review' }) }])
      expect((await store.agents())[0]?.title).toBe('Refined review')
      expect(await store.outboxCount()).toBe(0)
      expect(await store.dbSize()).toBeGreaterThan(0)
    } finally {
      await store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('events and finished runs past twenty-four hours are pruned while current-day runs stay', async () => {
  const store = new Store(':memory:')
  try {
    const now = Date.now()
    const old = now - 25 * 3600_000
    await store.write([
      run('r-live', old),
      { agent: agent({ run_id: 'r-live', agent_id: 'main', parent_id: null, first_ms: old }) },
      event('old-live', old, 'r-live'),
      event('new-live', now, 'r-live'),
      run('r-stale', old),
      { agent: agent({ run_id: 'r-stale', agent_id: 'main', parent_id: null, first_ms: old }) },
      event('old-stale', old, 'r-stale'),
    ])
    await store.prune(now)
    expect((await store.eventsAfter(0)).map(e => e.dkey)).toEqual(['new-live'])
    expect((await store.runs()).map(r => r.run_id)).toEqual(['r-live'])
    expect((await store.agents()).map(a => a.run_id)).toEqual(['r-live'])
  } finally {
    await store.close()
  }
})

test('outbox batches keep a stable batch id across retries and delete rows on ack', async () => {
  const store = new Store(':memory:')
  try {
    await store.write([run(), { agent: agent({ agent_id: 'main', parent_id: null, title: 'never uploaded' }) }, event('e1'), event('e2')], true)
    expect(await store.outboxCount('trace')).toBe(2)
    const first = await store.claimBatch('trace', 200)
    expect(first).not.toBeNull()
    expect(first!.payloads).toHaveLength(2)
    expect(first!.payloads.join('\n')).not.toContain('never uploaded')
    const retry = await store.claimBatch('trace', 200)
    expect(retry?.batchId).toBe(first!.batchId)
    expect(retry?.payloads).toEqual(first!.payloads)
    expect(await store.ackBatch(first!.batchId)).toBe(2)
    expect(await store.outboxCount('trace')).toBe(0)
    expect(await store.claimBatch('trace', 200)).toBeNull()
  } finally {
    await store.close()
  }
})
