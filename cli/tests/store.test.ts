import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import type { Event, Msg } from '../types'

const run: Msg = { run: { run_id: 'r', harness: 'codex', profile: null, label: null, started_ms: 1 } }
const event = (dkey: string, ts = Date.now()): Msg => ({ event: { run_id: 'r', agent_id: 'main', session_id: 's', harness: 'codex', kind: 'usage', ts_ms: ts, recv_ms: ts, dkey, tool: null, ok: null, dur_ms: null, tok_in: 10, tok_out: 5, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: 100, native_ref: 's', quota_pool: null, quota_window: null, quota_pct: null, quota_reset_ms: null } })

test('a retried request is stored once, numbered by the log\'s own sequence', () => {
  const store = new Store(':memory:')
  const first = store.write([run, event('a'), event('b')])
  expect(first.flatMap(m => ('event' in m ? [m.event.seq] : []))).toEqual([1, 2])
  expect(store.write([event('a')])).toEqual([])
  expect(store.eventsAfter(1).map(e => e.dkey)).toEqual(['b'])
  expect(store.export('r').length).toBe(3)
  expect(() => store.export('nope')).toThrow('no run nope')
})

test('events past thirty days are dropped, the run stays', () => {
  const store = new Store(':memory:')
  const now = Date.now()
  store.write([run, event('old', now - 31 * 24 * 3600_000), event('new', now)])
  store.prune(now)
  expect(store.eventsAfter(0).map(e => e.dkey)).toEqual(['new'])
  expect(store.runs().length).toBe(1)
})

test('a version 1 log gains the plan usage columns in place and keeps every row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fern-store-'))
  const path = join(dir, 'fern.db')
  try {
    const old = new Database(path, { create: true })
    old.exec(`CREATE TABLE runs (run_id TEXT PRIMARY KEY, harness TEXT, profile TEXT, label TEXT, started_ms INTEGER, ended_ms INTEGER, tok_in INTEGER DEFAULT 0, tok_out INTEGER DEFAULT 0, n_events INTEGER DEFAULT 0);
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, dur_ms INTEGER, tok_in INTEGER, tok_out INTEGER, tok_cache_r INTEGER, tok_cache_w INTEGER, tok_reason INTEGER, fill_pm INTEGER, native_ref TEXT, weekly_pct REAL);
      INSERT INTO runs (run_id, harness, started_ms) VALUES ('r', 'codex', 1);
      INSERT INTO events (run_id, agent_id, session_id, harness, kind, ts_ms, recv_ms, dkey, tok_in, weekly_pct) VALUES ('r', 'main', 's', 'codex', 'usage', ${Date.now()}, 1, 'kept', 7, 78);
      PRAGMA user_version = 1;`)
    old.close()
    const store = new Store(path)
    expect(store.eventsAfter(0)).toMatchObject([{ dkey: 'kept', tok_in: 7, weekly_pct: 78, quota_pool: null, quota_window: null, quota_pct: null, quota_reset_ms: null }])
    store.write([{ event: { ...(event('quota') as { event: Event }).event, kind: 'measurement', quota_pool: 'codex', quota_window: 'wk', quota_pct: 13, quota_reset_ms: 5 } }])
    store.close()
    const again = new Store(path)
    expect(again.eventsAfter(0).map(e => [e.dkey, e.quota_pct])).toEqual([['kept', null], ['quota', 13]])
    again.close()
    const check = new Database(path)
    expect(check.query('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    check.exec('PRAGMA user_version = 3')
    check.close()
    expect(() => new Store(path)).toThrow('newer than this Fern')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
