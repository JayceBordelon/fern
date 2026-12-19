import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { failureUuid } from '../failures'
import { Store } from '../store'
import type { Agent, Msg } from '../types'

const run = (run_id = 'r', started_ms = 1): Msg => ({ run: { run_id, harness: 'codex', started_ms } })
const event = (dkey: string, ts = Date.now(), run_id = 'r', over: Partial<Extract<Msg, { event: unknown }>['event']> = {}): Msg => ({
  event: {
    run_id, agent_id: 'main', session_id: 's', harness: 'codex', kind: 'usage',
    ts_ms: ts, recv_ms: ts, dkey, tool: null, ok: null, tok_in: 10, tok_out: 5, fill_pm: 100, ...over,
  },
})
const agent = (over: Partial<Agent> = {}): Agent => ({
  run_id: 'r', agent_id: 'w1', role: 'implementer', title: 'CLI picker and fern pref',
  family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh', access: null, first_ms: 1, ...over,
})

test('a retried request is stored once through the store worker, numbered by the log\'s own sequence', async () => {
  const store = new Store(':memory:')
  try {
    const first = await store.write([run(), event('a'), event('b')])
    expect(first.flatMap(m => ('event' in m ? [m.event.seq] : []))).toEqual([1, 2])
    expect(await store.write([event('a')])).toEqual([])
    expect((await store.eventsAfter(1)).map(e => e.dkey)).toEqual(['b'])
    expect(await store.runs()).toEqual([{ run_id: 'r', harness: 'codex', started_ms: 1 }])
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

test('opening an older local database migrates to the trimmed v7 schema without losing runs, agents or events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fern-store-'))
  const path = join(dir, 'fern.db')
  try {
    const legacy = new Database(path, { create: true })
    legacy.exec('CREATE TABLE runs (run_id TEXT PRIMARY KEY, harness TEXT, label TEXT, started_ms INTEGER, ended_ms INTEGER, tok_in INTEGER DEFAULT 0, tok_out INTEGER DEFAULT 0, n_events INTEGER DEFAULT 0)')
    legacy.exec("INSERT INTO runs VALUES ('r', 'codex', 'old-label', 100, 200, 50, 25, 1)")
    legacy.exec('CREATE TABLE agents (run_id TEXT, agent_id TEXT, parent_id TEXT, role TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id))')
    legacy.exec("INSERT INTO agents VALUES ('r', 'w1', 'main', 'reviewer', 'openai', 'gpt-6.3-astra', 'high', NULL, 100)")
    legacy.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, dur_ms INTEGER, tok_in INTEGER, tok_out INTEGER, tok_cache_r INTEGER, tok_cache_w INTEGER, tok_reason INTEGER, fill_pm INTEGER, native_ref TEXT)')
    legacy.exec("INSERT INTO events (seq, run_id, agent_id, session_id, harness, kind, ts_ms, recv_ms, dkey, tool, ok, dur_ms, tok_in, tok_out, tok_cache_r, tok_cache_w, tok_reason, fill_pm, native_ref) VALUES (7, 'r', 'w1', 's1', 'codex', 'tool', 150, 150, 'dk1', 'Read', 1, 20, NULL, NULL, NULL, NULL, NULL, NULL, 's1')")
    legacy.exec('CREATE TABLE outbox (id INTEGER PRIMARY KEY, kind TEXT, payload TEXT, batch_id TEXT, created_ms INTEGER)')
    legacy.exec("INSERT INTO outbox VALUES (1, 'trace', 'obsolete', NULL, 1)")
    legacy.exec('CREATE TABLE memory_sync (id TEXT PRIMARY KEY, rel_path TEXT NOT NULL UNIQUE, content_hash TEXT NOT NULL, revision INTEGER NOT NULL, synced_ms INTEGER NOT NULL)')
    legacy.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    legacy.exec('PRAGMA user_version = 3')
    legacy.close()

    const store = new Store(path)
    try {
      expect(await store.runs()).toEqual([{ run_id: 'r', harness: 'codex', started_ms: 100 }])
      expect(await store.agents()).toEqual([expect.objectContaining({ agent_id: 'w1', role: 'reviewer', title: null })])
      expect((await store.eventsAfter(0)).map(e => ({ seq: e.seq, dkey: e.dkey, tool: e.tool }))).toEqual([{ seq: 7, dkey: 'dk1', tool: 'Read' }])
      const written = await store.write([event('dk2', 200)])
      expect(written[0] && 'event' in written[0] ? written[0].event.seq : 0).toBeGreaterThan(7)
      await store.write([{ agent: agent({ title: 'Refined review' }) }])
      expect((await store.agents())[0]?.title).toBe('Refined review')
      expect(await store.outboxCount('u1')).toBe(0)
      expect(await store.dbSize()).toBeGreaterThan(0)
    } finally {
      await store.close()
    }

    const migrated = new Database(path, { readonly: true })
    try {
      const tables = (migrated.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name)
      expect(tables).not.toContain('memory_sync')
      expect(tables).not.toContain('meta')
      const cols = (name: string) => (migrated.query(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map(c => c.name)
      expect(cols('runs')).toEqual(['run_id', 'harness', 'started_ms'])
      expect(cols('agents')).not.toContain('parent_id')
      for (const dropped of ['native_ref', 'dur_ms', 'tok_cache_r', 'tok_cache_w', 'tok_reason']) {
        expect(cols('events')).not.toContain(dropped)
      }
      expect((migrated.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(7)
    } finally {
      migrated.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('events and finished runs past twenty-four hours are pruned while current-day and kept runs stay', async () => {
  const store = new Store(':memory:')
  try {
    const now = Date.now()
    const old = now - 25 * 3600_000
    await store.write([
      run('r-live', old),
      { agent: agent({ run_id: 'r-live', agent_id: 'main', first_ms: old }) },
      event('old-live', old, 'r-live'),
      event('new-live', now, 'r-live'),
      run('r-kept', old),
      { agent: agent({ run_id: 'r-kept', agent_id: 'main', first_ms: old }) },
      event('old-kept', old, 'r-kept'),
      run('r-stale', old),
      { agent: agent({ run_id: 'r-stale', agent_id: 'main', first_ms: old }) },
      event('old-stale', old, 'r-stale'),
    ])
    await store.prune(now, ['r-kept'])
    expect((await store.eventsAfter(0)).map(e => e.dkey)).toEqual(['new-live'])
    expect((await store.runs()).map(r => r.run_id)).toEqual(['r-live', 'r-kept'])
    expect((await store.agents()).map(a => a.run_id)).toEqual(['r-live', 'r-kept'])
  } finally {
    await store.close()
  }
})

test('the outbox deduplicates per account and failure id and expires old rows', async () => {
  const store = new Store(':memory:')
  const id = failureUuid('r', 'w1', 1, 'follow_up')
  try {
    expect(id).toMatch(/^[a-f0-9-]{14}5[a-f0-9-]{21}$/)
    expect(id).not.toBe(failureUuid('r', 'w1', 2, 'follow_up'))
    expect(id).not.toBe(failureUuid('another', 'w1', 1, 'follow_up'))
    await store.enqueueOutbox('u1', id, JSON.stringify({ id, v: 1 }))
    await store.enqueueOutbox('u2', id, JSON.stringify({ id, v: 1 }))
    const first = await store.outboxBatch('u1', 100)
    expect(first).toHaveLength(1)
    expect(await store.enqueueOutbox('u1', id, JSON.stringify({ id, v: 2 }))).toBe(1)
    expect(await store.clearOutbox('u1', first[0]!.id)).toBe(0)
    const pending = await store.outboxBatch('u1', 100)
    expect(pending.map(r => JSON.parse(r.payload))).toEqual([{ id, v: 2 }])
    expect(await store.clearOutbox('u1', pending[0]!.id)).toBe(1)
    expect(await store.outboxCount('u1')).toBe(0)
    expect(await store.outboxCount('u2')).toBe(1)
    await store.prune(Date.now() + 31 * 86_400_000)
    expect(await store.outboxCount('u2')).toBe(0)
  } finally {
    await store.close()
  }
})

test('agentTrace builds recent doing steps and harness_version for an agent', async () => {
  const store = new Store(':memory:')
  try {
    await store.write([
      run('r', 1000),
      event('e1', 1100, 'r', { agent_id: 'w1', kind: 'tool', tool: 'Read', ok: 1, harness_version: '0.178.0' }),
      event('e2', 1250, 'r', { agent_id: 'w1', kind: 'tool', tool: 'Bash', ok: 0, error_code: 'timeout', harness_version: '0.178.0' }),
    ])
    const trace = await store.agentTrace('r', 'w1', 1000)
    expect(trace.harness_version).toBe('0.178.0')
    expect(trace.doing).toEqual([
      { kind: 'tool', ms: 100, tool: 'Read', outcome: 'ok' },
      { kind: 'tool', ms: 250, tool: 'Bash', outcome: 'failed', error_code: 'timeout' },
    ])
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

test('a paged replay has a fixed boundary, selects one run and returns only the 9 reducer fields', async () => {
  const store = new Store(':memory:')
  try {
    await store.write([run(), run('other'), { agent: agent() }, ...Array.from({ length: 520 }, (_, i) => event(String(i))), event('other', 1, 'other')])
    const start = await store.replayStart('r')
    expect(start.runs.map(r => r.run_id)).toEqual(['r'])
    await store.write([event('live')])
    const page = await store.replayPage(0, start.last, 'r')
    expect(page).toHaveLength(512)
    expect(Object.keys(page[0]!).sort()).toEqual(['agent_id', 'fill_pm', 'harness', 'kind', 'ok', 'recv_ms', 'run_id', 'seq', 'ts_ms'])
    const rest = await store.replayPage(page.at(-1)!.seq!, start.last, 'r')
    expect(rest).toHaveLength(8)
    expect(rest.at(-1)?.seq).toBe(520)
  } finally {
    await store.close()
  }
})
