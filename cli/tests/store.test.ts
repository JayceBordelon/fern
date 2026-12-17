import { expect, test } from 'bun:test'
import { Store } from '../store'
import type { Msg } from '../types'

const run: Msg = { run: { run_id: 'r', harness: 'codex', profile: null, label: null, started_ms: 1 } }
const event = (dkey: string, ts = Date.now()): Msg => ({ event: { run_id: 'r', agent_id: 'main', session_id: 's', harness: 'codex', kind: 'usage', ts_ms: ts, recv_ms: ts, dkey, tool: null, ok: null, dur_ms: null, tok_in: 10, tok_out: 5, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: 100, native_ref: 's' } })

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
