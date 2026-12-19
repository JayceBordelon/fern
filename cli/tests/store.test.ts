import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskUuid } from '../outbox'
import type { Evaluation } from '../outbox'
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
    legacy.exec("CREATE TABLE outbox (id INTEGER PRIMARY KEY, kind TEXT, payload TEXT, batch_id TEXT, created_ms INTEGER)")
    legacy.exec("INSERT INTO outbox VALUES (1, 'trace', 'obsolete', NULL, 1)")
    legacy.exec('PRAGMA user_version = 3')
    legacy.close()
    const store = new Store(path)
    try {
      expect(await store.agents()).toEqual([expect.objectContaining({ agent_id: 'w1', role: 'reviewer', title: null })])
      await store.write([{ agent: agent({ title: 'Refined review' }) }])
      expect((await store.agents())[0]?.title).toBe('Refined review')
      expect(await store.outboxCount('u1')).toBe(0)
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

test('the outbox keeps one verdict per account and task, even when a correction races an acknowledgement', async () => {
  const store = new Store(':memory:')
  const row: Evaluation = {
    id: taskUuid('r', 'w1'), occurred_at: new Date().toISOString(), category: 'review', harness: 'codex',
    model: 'gpt-6.3-astra', effort: 'high', cost_usd: null, verdict: 'fail', failure: 'incomplete',
  }
  try {
    expect(row.id).toMatch(/^[a-f0-9-]{14}5[a-f0-9-]{21}$/)
    expect(row.id).not.toBe(taskUuid('r'))
    expect(row.id).not.toBe(taskUuid('another', 'w1'))
    await store.enqueueOutbox('u1', row)
    await store.enqueueOutbox('u2', row)
    const first = await store.outboxBatch('u1', 100)
    expect(first).toHaveLength(1)
    expect(await store.outboxBatch('u1', 100)).toEqual(first)
    const corrected: Evaluation = { ...row, verdict: 'pass', failure: null }
    expect(await store.enqueueOutbox('u1', corrected)).toBe(1)
    expect(await store.clearOutbox('u1', first[0]!.id)).toBe(0)
    const pending = await store.outboxBatch('u1', 100)
    expect(pending.map(r => JSON.parse(r.payload))).toEqual([corrected])
    expect(await store.clearOutbox('u1', pending[0]!.id)).toBe(1)
    expect(await store.outboxCount('u1')).toBe(0)
    expect(await store.outboxCount('u2')).toBe(1)
    await store.prune(Date.now() + 31 * 86_400_000)
    expect(await store.outboxCount('u2')).toBe(0)
  } finally {
    await store.close()
  }
})

test('a request made at startup reports the database open error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fern-open-'))
  const store = new Store(dir)
  try {
    await expect(store.runs()).rejects.toThrow(/open database|directory/i)
  } finally {
    await store.close().catch(() => {})
    rmSync(dir, { recursive: true })
  }
})

test('a paged replay has a fixed boundary and can select a single run', async () => {
  const store = new Store(':memory:')
  try {
    await store.write([run(), run('other'), { agent: agent() }, ...Array.from({ length: 520 }, (_, i) => event(String(i))), event('other', 1, 'other')])
    const start = await store.replayStart('r')
    expect(start.runs.map(r => r.run_id)).toEqual(['r'])
    await store.write([event('live')])
    const page = await store.replayPage(0, start.last, 'r')
    expect(page).toHaveLength(512)
    const rest = await store.replayPage(page.at(-1)!.seq!, start.last, 'r')
    expect(rest).toHaveLength(8)
    expect(rest.at(-1)?.dkey).toBe('519')
  } finally {
    await store.close()
  }
})
