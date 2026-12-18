import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { HttpError, isUuid, parseAfter, parseBatch, parseMemory } from '../../server/supabase/functions/api/validate'
import { NOTICE_VERSION, loadSession, pullAccountMemories, saveSession } from '../account'
import type { AuthSession, Supabase } from '../account'
import { Daemon } from '../daemon'
import { memoryUuid } from '../outbox'
import { HOST } from '../paths'
import { Store } from '../store'
import { Syncer, memoryDirFromHook, projectMemoryDir } from '../sync'
import type { Msg } from '../types'
import { Usage } from '../usage'

let home: string
let claudeDir: string
let memDir: string
const wasHome = process.env.FERN_HOME
const wasClaude = process.env.CLAUDE_CONFIG_DIR
const quietErr = spyOn(console, 'error').mockImplementation(() => {})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-sync-'))
  claudeDir = join(home, 'claude')
  memDir = join(home, 'memory')
  mkdirSync(memDir, { recursive: true })
  process.env.FERN_HOME = home
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  quietErr.mockClear()
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (wasHome === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = wasHome
  if (wasClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = wasClaude
})

function setSession(over: Partial<AuthSession> = {}, consent: { memory: boolean; traces: boolean; notice_version?: number } = { memory: true, traces: true }) {
  const s: AuthSession = {
    access_token: 'at1',
    refresh_token: 'rt1',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user_id: 'u1',
    email: 'gardener@example.com',
    consent: { notice_version: consent.notice_version ?? NOTICE_VERSION, memory: consent.memory, traces: consent.traces },
    ...over,
  }
  saveSession(s)
  return s
}

type StoredMemory = {
  id: string
  kind: string
  scope: string
  trigger: string
  instruction: string
  support_count: number
  source_session_id: string | null
  revision: number
  updated_at: string
  deleted_at: string | null
}

type RequestLog = { method: string; path: string; auth: string | null; apikey: string | null; encoding: string | null; body: unknown }

// Local Supabase API stub validated by the real server parser in server/supabase/functions/api/validate.ts.
function stubApi(override?: (req: Request, path: string, parsed: unknown) => Response | undefined) {
  const requests: RequestLog[] = []
  const batches = new Map<string, { sessions: unknown[]; events: unknown[] }>()
  const memories = new Map<string, StoredMemory>()
  let revision = 0

  const server = Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: async req => {
      const url = new URL(req.url)
      const path = url.pathname.replace(/^\/functions\/v1\/api/, '')
      if (url.pathname === '/auth/v1/token') {
        const body = await req.json() as { refresh_token?: string }
        requests.push({ method: req.method, path: url.pathname, auth: req.headers.get('authorization'), apikey: req.headers.get('apikey'), encoding: null, body })
        if (override) {
          const custom = override(req, url.pathname, body)
          if (custom) return custom
        }
        return Response.json({ access_token: 'at2', refresh_token: 'rt2', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', email: 'gardener@example.com' } })
      }

      const raw = new Uint8Array(await req.arrayBuffer())
      let parsed: unknown = null
      if (raw.byteLength > 0) {
        const bytes = req.headers.get('content-encoding') === 'gzip' ? gunzipSync(raw) : raw
        parsed = JSON.parse(new TextDecoder().decode(bytes))
      }
      requests.push({
        method: req.method,
        path,
        auth: req.headers.get('authorization'),
        apikey: req.headers.get('apikey'),
        encoding: req.headers.get('content-encoding'),
        body: parsed,
      })

      if (override) {
        const custom = override(req, path, parsed)
        if (custom) return custom
      }

      // Data routes must send only the user bearer token, never the project key.
      if (!req.headers.get('authorization')?.startsWith('Bearer ')) return Response.json({ error: 'unauthorized' }, { status: 401 })

      try {
        if (req.method === 'POST' && path === '/v1/events') {
          if (req.headers.get('content-encoding') !== 'gzip') return Response.json({ error: 'gzip_required' }, { status: 415 })
          const batch = parseBatch(parsed, Date.now())
          if (batches.has(batch.batch_id)) return Response.json({ inserted: { sessions: 0, events: 0 } })
          batches.set(batch.batch_id, { sessions: batch.sessions, events: batch.events })
          return Response.json({ inserted: { sessions: batch.sessions.length, events: batch.events.length } })
        }
        if (req.method === 'GET' && path === '/v1/memories') {
          const after = parseAfter(url.searchParams)
          const list = [...memories.values()].filter(m => m.revision > after).sort((a, b) => a.revision - b.revision).slice(0, 500)
          return Response.json({ memories: list })
        }
        const mem = path.match(/^\/v1\/memories\/([^/]+)$/)
        if (mem !== null && req.method === 'PUT') {
          const id = mem[1]!
          if (!isUuid(id)) throw new HttpError(400, 'invalid', 'expected lowercase uuid')
          const m = parseMemory(parsed)
          const existing = memories.get(id)
          if (m.base_revision === null) {
            if (existing !== undefined) return Response.json({ error: 'conflict', memory: existing }, { status: 409 })
            const saved: StoredMemory = {
              id,
              kind: m.kind as string,
              scope: m.scope as string,
              trigger: m.trigger as string,
              instruction: m.instruction as string,
              support_count: m.support_count as number,
              source_session_id: (m.source_session_id as string | null) ?? null,
              revision: ++revision,
              updated_at: new Date().toISOString(),
              deleted_at: null,
            }
            memories.set(id, saved)
            return Response.json({ memory: saved })
          }
          if (existing === undefined) return Response.json({ error: 'not_found' }, { status: 404 })
          if (existing.revision !== m.base_revision) return Response.json({ error: 'conflict', memory: existing }, { status: 409 })
          const updated: StoredMemory = {
            ...existing,
            kind: m.kind as string,
            scope: m.scope as string,
            trigger: m.trigger as string,
            instruction: m.instruction as string,
            support_count: m.support_count as number,
            source_session_id: (m.source_session_id as string | null) ?? null,
            revision: ++revision,
            updated_at: new Date().toISOString(),
            deleted_at: m.deleted ? (existing.deleted_at ?? new Date().toISOString()) : null,
          }
          memories.set(id, updated)
          return Response.json({ memory: updated })
        }
        return Response.json({ error: 'not_found' }, { status: 404 })
      } catch (error) {
        if (error instanceof HttpError) return Response.json({ error: error.error, detail: error.message }, { status: error.status })
        throw error
      }
    },
  })

  const sb: Supabase = { url: server.url.origin, key: 'sb_publishable_test' }
  return { server, sb, requests, batches, memories, bumpRevision: () => ++revision }
}

const nowRun = (run_id = 'r1', ts = Date.now()): Msg[] => [
  { run: { run_id, harness: 'claude-code', label: null, started_ms: ts } },
  { agent: { run_id, agent_id: 'main', parent_id: null, role: null, title: 'Secret task title', family: 'anthropic', model: 'claude-opus-5-5', effort: 'high', access: null, first_ms: ts } },
]

const traceEvent = (dkey: string, ts = Date.now(), over: Partial<Extract<Msg, { event: unknown }>['event']> = {}): Msg => ({
  event: {
    run_id: 'r1',
    agent_id: 'main',
    session_id: 's1',
    harness: 'claude-code',
    kind: 'usage',
    ts_ms: ts,
    recv_ms: ts,
    dkey,
    tool: null,
    ok: 1,
    dur_ms: 420,
    tok_in: 120,
    tok_out: 45,
    tok_cache_r: 500,
    tok_cache_w: null,
    tok_reason: null,
    fill_pm: 100,
    native_ref: 's1',
    ...over,
  },
})

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await check()) return
    await Bun.sleep(15)
  }
  throw new Error('timed out waiting for condition')
}

test('batching, gzip encoding, 200-row threshold, timer flush, shutdown flush and outbox clear after ack', async () => {
  const { server, sb, requests, batches } = stubApi()
  setSession({}, { memory: false, traces: true })
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb, flushMs: 80, flushRows: 5 })
  daemon.listen(null, { otlp: 0, mcp: 0 })
  try {
    // Below threshold (3 < 5): waits until the periodic timer fires.
    await daemon.take([...nowRun(), traceEvent('e1'), traceEvent('e2'), traceEvent('e3')])
    expect(await daemon.store.outboxCount('trace')).toBe(3)
    await waitFor(async () => (await daemon.store.outboxCount('trace')) === 0)
    expect(batches.size).toBe(1)
    const firstReq = requests.find(r => r.path === '/v1/events')!
    expect(firstReq.encoding).toBe('gzip')
    expect(firstReq.apikey).toBeNull()
    expect(firstReq.auth).toBe('Bearer at1')
    expect(JSON.stringify(firstReq.body)).not.toContain('Secret task title')

    // At threshold (5 rows): flushes immediately even without waiting for a long timer.
    const fast = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb, flushMs: 60_000, flushRows: 5 })
    try {
      await fast.take([...nowRun('r2'), traceEvent('t1', Date.now(), { run_id: 'r2' }), traceEvent('t2', Date.now(), { run_id: 'r2' }), traceEvent('t3', Date.now(), { run_id: 'r2' }), traceEvent('t4', Date.now(), { run_id: 'r2' }), traceEvent('t5', Date.now(), { run_id: 'r2' })])
      await waitFor(async () => (await fast.store.outboxCount('trace')) === 0)
      expect(batches.size).toBe(2)

      // Shutdown flush: 2 rows under threshold still drain on daemon.stop().
      await fast.take([traceEvent('s1', Date.now(), { run_id: 'r2' }), traceEvent('s2', Date.now(), { run_id: 'r2' })])
      expect(await fast.store.outboxCount('trace')).toBe(2)
      await fast.stop()
      expect(batches.size).toBe(3)
    } finally {
      await fast.stop()
    }
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('idempotent retry reuses the same batch id across 5xx backoff and clears outbox only after ack', async () => {
  let fail = true
  const seenBatchIds: string[] = []
  const { server, sb } = stubApi((_req, path, parsed) => {
    if (path === '/v1/events') {
      seenBatchIds.push((parsed as { batch_id: string }).batch_id)
      if (fail) return Response.json({ error: 'unavailable' }, { status: 503 })
    }
    return undefined
  })
  setSession({}, { memory: false, traces: true })
  let clock = 1_700_000_000_000
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, baseBackoffMs: 1_000, maxBackoffMs: 10 * 60_000, now: () => clock })
  try {
    await store.write([...nowRun('r1', Date.now()), traceEvent('e1'), traceEvent('e2')], true)

    // First attempt fails with 503: outbox stays intact and backoff delays immediate retry.
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(1)
    expect(await store.outboxCount('trace')).toBe(2)
    expect((await syncer.status()).last_error).toContain('503')

    // Within 1s backoff window: flush skips hitting the server.
    clock += 500
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(1)

    // After 1s backoff: retries with the exact same batch_id and fails again -> backoff doubles to 2s.
    clock += 600
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(2)
    expect(seenBatchIds[1]).toBe(seenBatchIds[0]!)
    expect(await store.outboxCount('trace')).toBe(2)

    clock += 1_500
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(2)

    // After 2s backoff: succeeds with the exact same batch_id, outbox clears immediately.
    fail = false
    clock += 600
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(3)
    expect(seenBatchIds[2]).toBe(seenBatchIds[0]!)
    expect(await store.outboxCount('trace')).toBe(0)
    expect((await syncer.status()).last_error).toBeNull()
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('429 honors Retry-After header and retries with the same batch id once elapsed', async () => {
  let limited = true
  const seenBatchIds: string[] = []
  const { server, sb } = stubApi((_req, path, parsed) => {
    if (path === '/v1/events') {
      seenBatchIds.push((parsed as { batch_id: string }).batch_id)
      if (limited) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '12' } })
    }
    return undefined
  })
  setSession({}, { memory: false, traces: true })
  let clock = 1_700_000_000_000
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, now: () => clock })
  try {
    await store.write([...nowRun(), traceEvent('r429')], true)
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(1)
    expect(await store.outboxCount('trace')).toBe(1)
    expect((await syncer.status()).last_error).toContain('429')

    clock += 11_000
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(1)

    limited = false
    clock += 1_500
    await syncer.flush()
    expect(seenBatchIds).toHaveLength(2)
    expect(seenBatchIds[1]).toBe(seenBatchIds[0]!)
    expect(await store.outboxCount('trace')).toBe(0)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('401 refreshes the session via renewSession and retries once with the new token', async () => {
  const { server, sb, requests } = stubApi((req, path) => {
    if (path === '/v1/events' && req.headers.get('authorization') === 'Bearer at1') {
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
    return undefined
  })
  setSession({ access_token: 'at1', refresh_token: 'rt1' }, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb })
  try {
    await store.write([...nowRun(), traceEvent('e401')], true)
    await syncer.flush()
    expect(await store.outboxCount('trace')).toBe(0)
    expect(loadSession()?.access_token).toBe('at2')
    const eventReqs = requests.filter(r => r.path === '/v1/events')
    expect(eventReqs.map(r => r.auth)).toEqual(['Bearer at1', 'Bearer at2'])
    expect((eventReqs[0]!.body as { batch_id: string }).batch_id).toBe((eventReqs[1]!.body as { batch_id: string }).batch_id)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('403 consent_required stops queueing and uploading traces until consent changes, and consent off queues nothing', async () => {
  let refuse = true
  const { server, sb, requests } = stubApi((_req, path) => {
    if (path === '/v1/events' && refuse) return Response.json({ error: 'consent_required' }, { status: 403 })
    return undefined
  })
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb, flushMs: 60_000 })
  try {
    // Consent off: queues nothing.
    setSession({}, { memory: false, traces: false })
    await daemon.take([...nowRun(), traceEvent('off1')])
    expect(await daemon.store.outboxCount('trace')).toBe(0)

    // Turn traces on without restart: queues immediately.
    setSession({}, { memory: false, traces: true })
    await daemon.take([traceEvent('on1')])
    expect(await daemon.store.outboxCount('trace')).toBe(1)

    // Server answers 403 consent_required: clears waiting traces and stops queueing new ones.
    await daemon.syncer.flush()
    expect(await daemon.store.outboxCount('trace')).toBe(0)
    expect((await daemon.syncer.status()).blocked.traces).toBe(true)
    await daemon.take([traceEvent('blocked1')])
    expect(await daemon.store.outboxCount('trace')).toBe(0)
    await daemon.syncer.flush()
    expect(requests.filter(r => r.path === '/v1/events')).toHaveLength(1)

    // Consent toggles off then back on without restart: queueing and uploading resume.
    refuse = false
    setSession({}, { memory: false, traces: false })
    await daemon.syncer.flush()
    setSession({}, { memory: false, traces: true })
    await daemon.take([traceEvent('resumed1')])
    expect(await daemon.store.outboxCount('trace')).toBe(1)
    await daemon.syncer.flush()
    expect(await daemon.store.outboxCount('trace')).toBe(0)
    expect(requests.filter(r => r.path === '/v1/events')).toHaveLength(2)
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('invalid rows rejected with 400 are dropped and logged without blocking later batches', async () => {
  const { server, sb } = stubApi((_req, path) => (path === '/v1/events' ? Response.json({ error: 'invalid' }, { status: 400 }) : undefined))
  setSession({}, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb })
  try {
    await store.write([...nowRun(), traceEvent('bad1'), traceEvent('bad2')], true)
    await syncer.flush()
    expect(await store.outboxCount('trace')).toBe(0)
    expect(quietErr.mock.calls.flat().join(' ')).toContain('dropped 2 invalid trace rows')
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('routing_eval seam queues metadata when traces consent is on without sending to a missing route', async () => {
  const { server, sb, requests } = stubApi()
  setSession({}, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb })
  try {
    const queued = await syncer.queueRoutingEval({
      id: memoryUuid('eval-1'),
      run_id: memoryUuid('run-1'),
      task: 'review',
      size: 'medium',
      harness: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      outcome: 'ok',
      duration_ms: 1200,
      input_tokens: 500,
      output_tokens: 150,
      occurred_at: new Date().toISOString(),
    })
    expect(queued).toBe(true)
    expect(await store.outboxCount('routing_eval')).toBe(1)
    await syncer.flush()
    expect(requests).toHaveLength(0)
    expect(await store.outboxCount('routing_eval')).toBe(1)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('memory sync: stable uuid v5, edits update the same id, unchanged sends nothing, rename keeps one row', async () => {
  const { server, sb, requests, memories } = stubApi()
  setSession({}, { memory: true, traces: false })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, memoryDir: memDir, debounceMs: 50 })
  try {
    // UUID v5 is deterministic and lowercase.
    const idA = memoryUuid('feedback_style.md')
    expect(isUuid(idA)).toBe(true)
    expect(memoryUuid('feedback_style.md')).toBe(idA)
    expect(memoryUuid('MEMORY.md')).not.toBe(idA)

    writeFileSync(join(memDir, 'MEMORY.md'), '- [Style](feedback_style.md)\n')
    writeFileSync(join(memDir, 'feedback_style.md'), 'Keep diffs small and readable.\n')
    await syncer.syncMemories()
    expect(memories.size).toBe(2)
    const rev1 = memories.get(idA)!.revision
    expect(memories.get(idA)).toMatchObject({ trigger: 'feedback_style.md', instruction: 'Keep diffs small and readable.\n' })

    // Unchanged content sends nothing.
    const beforePuts = requests.filter(r => r.method === 'PUT').length
    await syncer.syncMemories()
    expect(requests.filter(r => r.method === 'PUT').length).toBe(beforePuts)

    // Edit updates the exact same server id with base_revision.
    writeFileSync(join(memDir, 'feedback_style.md'), 'Keep diffs small, readable and tested.\n')
    await syncer.syncMemories()
    expect(memories.size).toBe(2)
    expect(memories.get(idA)!.revision).toBeGreaterThan(rev1)
    expect(memories.get(idA)).toMatchObject({ trigger: 'feedback_style.md', instruction: 'Keep diffs small, readable and tested.\n' })

    // Rename (delete + create with matching content hash in the same debounce window) updates the old id in place.
    unlinkSync(join(memDir, 'feedback_style.md'))
    writeFileSync(join(memDir, 'prefs_diffs.md'), 'Keep diffs small, readable and tested.\n')
    await syncer.syncMemories()
    expect(memories.size).toBe(2)
    expect(memories.get(idA)).toMatchObject({ trigger: 'prefs_diffs.md', instruction: 'Keep diffs small, readable and tested.\n', deleted_at: null })

    // Editing the renamed file continues updating the same id.
    writeFileSync(join(memDir, 'prefs_diffs.md'), 'Keep diffs tiny.\n')
    await syncer.syncMemories()
    expect(memories.size).toBe(2)
    expect(memories.get(idA)?.instruction).toBe('Keep diffs tiny.\n')
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('memory watcher debounces write bursts and pairs delete plus create renames in one window', async () => {
  const { server, sb, requests, memories } = stubApi()
  setSession({}, { memory: true, traces: false })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, memoryDir: memDir, debounceMs: 80, flushMs: 60_000 })
  syncer.start()
  try {
    await waitFor(() => true)
    writeFileSync(join(memDir, 'note.md'), 'v1')
    writeFileSync(join(memDir, 'note.md'), 'v2')
    writeFileSync(join(memDir, 'note.md'), 'v3')
    await waitFor(() => memories.size === 1)
    expect(requests.filter(r => r.method === 'PUT')).toHaveLength(1)
    const id = memoryUuid('note.md')
    expect(memories.get(id)?.instruction).toBe('v3')

    // Delete + create within debounce window keeps one row under the original id.
    unlinkSync(join(memDir, 'note.md'))
    writeFileSync(join(memDir, 'renamed.md'), 'v3')
    await waitFor(() => memories.get(id)?.trigger === 'renamed.md')
    expect(memories.size).toBe(1)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('pull writes missing and older files, never overwrites newer local files, and regenerates nothing else', async () => {
  const { server, sb, memories, bumpRevision } = stubApi()
  setSession({}, { memory: true, traces: false })
  const now = Date.now()
  const olderIso = new Date(now - 60_000).toISOString()
  const newerIso = new Date(now + 60_000).toISOString()

  memories.set(memoryUuid('MEMORY.md'), {
    id: memoryUuid('MEMORY.md'), kind: 'lesson', scope: 'global', trigger: 'MEMORY.md',
    instruction: '- [Local](local.md)\n- [Remote](remote.md)\n', support_count: 1, source_session_id: null,
    revision: bumpRevision(), updated_at: olderIso, deleted_at: null,
  })
  memories.set(memoryUuid('local.md'), {
    id: memoryUuid('local.md'), kind: 'preference', scope: 'global', trigger: 'local.md',
    instruction: 'old server version', support_count: 1, source_session_id: null,
    revision: bumpRevision(), updated_at: olderIso, deleted_at: null,
  })
  memories.set(memoryUuid('stale.md'), {
    id: memoryUuid('stale.md'), kind: 'lesson', scope: 'global', trigger: 'stale.md',
    instruction: 'newer server version', support_count: 1, source_session_id: null,
    revision: bumpRevision(), updated_at: newerIso, deleted_at: null,
  })
  memories.set(memoryUuid('gone.md'), {
    id: memoryUuid('gone.md'), kind: 'lesson', scope: 'global', trigger: 'gone.md',
    instruction: 'deleted', support_count: 1, source_session_id: null,
    revision: bumpRevision(), updated_at: newerIso, deleted_at: newerIso,
  })

  // Write a newer local file and an older local file before pulling.
  const localPath = join(memDir, 'local.md')
  writeFileSync(localPath, 'newer local content')
  utimesSync(localPath, (now + 10_000) / 1000, (now + 10_000) / 1000)
  const stalePath = join(memDir, 'stale.md')
  writeFileSync(stalePath, 'older local content')
  utimesSync(stalePath, (now - 120_000) / 1000, (now - 120_000) / 1000)

  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, memoryDir: memDir })
  try {
    const res = await syncer.pullMemories()
    expect(res.pulled).toBe(2)
    // Missing file written verbatim.
    expect(readFileSync(join(memDir, 'MEMORY.md'), 'utf8')).toBe('- [Local](local.md)\n- [Remote](remote.md)\n')
    // Newer local file untouched.
    expect(readFileSync(localPath, 'utf8')).toBe('newer local content')
    // Older local file updated from server.
    expect(readFileSync(stalePath, 'utf8')).toBe('newer server version')
    // Deleted memory not created.
    expect(statSync(join(memDir, 'gone.md'), { throwIfNoEntry: false })).toBeUndefined()
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('daemon GET /sync, hook project dir discovery, and login pull through the daemon', async () => {
  const { server, sb, memories, bumpRevision } = stubApi()
  setSession({}, { memory: true, traces: true })
  memories.set(memoryUuid('MEMORY.md'), {
    id: memoryUuid('MEMORY.md'), kind: 'lesson', scope: 'global', trigger: 'MEMORY.md',
    instruction: '- [Synced](synced.md)\n', support_count: 1, source_session_id: null,
    revision: bumpRevision(), updated_at: new Date().toISOString(), deleted_at: null,
  })

  const projectCwd = join(home, 'repo')
  mkdirSync(projectCwd, { recursive: true })
  const expectedDir = projectMemoryDir(projectCwd)
  const hookTranscript = join(claudeDir, 'projects', 'custom-proj', 'sess-1.jsonl')
  expect(memoryDirFromHook({ transcript_path: hookTranscript, cwd: projectCwd })).toBe(join(claudeDir, 'projects', 'custom-proj', 'memory'))
  expect(memoryDirFromHook({ transcript_path: '/tmp/other.jsonl', cwd: projectCwd })).toBe(expectedDir)

  const daemon = new Daemon({}, join(home, 'fern.db'), new Usage(() => null), () => {}, { sb, flushMs: 60_000 })
  const [, mcp] = daemon.listen(null, { otlp: 0, mcp: 0 })
  try {
    // Login pulls memories via the daemon's single uploader, never directly from the CLI.
    await pullAccountMemories(mcp!.url.origin, projectCwd)
    expect(readFileSync(join(expectedDir, 'MEMORY.md'), 'utf8')).toBe('- [Synced](synced.md)\n')

    // Read-only GET /sync reports consent, waiting count, db size and last error.
    await daemon.take([...nowRun(), traceEvent('g1')])
    const syncRes = await fetch(`${mcp!.url.origin}/sync`)
    expect(syncRes.ok).toBe(true)
    expect(syncRes.headers.get('cache-control')).toBe('no-store')
    const status = await syncRes.json() as { consent: { memory: boolean; traces: boolean }; waiting: number; db_bytes: number; last_error: string | null }
    expect(status.consent).toEqual({ memory: true, traces: true })
    expect(status.waiting).toBe(1)
    expect(status.db_bytes).toBeGreaterThan(0)
    expect(status.last_error).toBeNull()
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('daemon start pulls remote memories automatically and resolves 409 conflicts in place', async () => {
  const { server, sb, memories, bumpRevision } = stubApi()
  setSession({}, { memory: true, traces: false })
  const sharedId = memoryUuid('shared.md')
  memories.set(sharedId, {
    id: sharedId, kind: 'lesson', scope: 'global', trigger: 'shared.md',
    instruction: 'from machine A', support_count: 1, source_session_id: null,
    revision: bumpRevision(), updated_at: new Date(Date.now() - 10_000).toISOString(), deleted_at: null,
  })

  // Daemon starts with memoryDir configured: pulls shared.md on startup.
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb, memoryDir: memDir, flushMs: 60_000 })
  daemon.listen(null, { otlp: 0, mcp: 0 })
  try {
    await waitFor(() => statSync(join(memDir, 'shared.md'), { throwIfNoEntry: false }) !== undefined)
    expect(readFileSync(join(memDir, 'shared.md'), 'utf8')).toBe('from machine A')

    // Simulate another machine advancing the server revision before this machine edits shared.md (409 recovery).
    memories.set(sharedId, { ...memories.get(sharedId)!, revision: bumpRevision(), instruction: 'from machine B' })
    writeFileSync(join(memDir, 'shared.md'), 'from machine C')
    await daemon.syncer.syncMemories()
    expect(memories.size).toBe(1)
    expect(memories.get(sharedId)?.instruction).toBe('from machine C')
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('network failure applies exponential backoff capped at 10 minutes and preserves the batch id', async () => {
  const { server, sb } = stubApi()
  server.stop(true)
  setSession({}, { memory: false, traces: true })
  let clock = 1_700_000_000_000
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, baseBackoffMs: 60_000, maxBackoffMs: 10 * 60_000, now: () => clock })
  try {
    await store.write([...nowRun(), traceEvent('offline1')], true)
    await syncer.flush()
    const firstClaim = await store.claimBatch('trace', 200)
    expect(firstClaim).not.toBeNull()
    expect((await syncer.status()).last_error).not.toBeNull()

    // Repeated failures double backoff until capped at 10 minutes (60s -> 120s -> 240s -> 480s -> 600s -> 600s).
    for (const step of [60_000, 120_000, 240_000, 480_000, 600_000]) {
      clock += step
      await syncer.flush()
    }
    const stillSame = await store.claimBatch('trace', 200)
    expect(stillSame?.batchId).toBe(firstClaim!.batchId)
    expect(await store.outboxCount('trace')).toBe(1)
  } finally {
    await syncer.stop()
    await store.close()
  }
})

test('worker events before driver telemetry include a valid parent session before the child session', async () => {
  const { server, sb, batches } = stubApi()
  setSession({}, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb })
  const ts = Date.now()
  try {
    await store.write([
      { run: { run_id: 'r-worker', harness: 'unknown', label: null, started_ms: ts } },
      { agent: { run_id: 'r-worker', agent_id: 'w1', parent_id: 'main', role: 'reviewer', title: 'Private title', family: 'openai', model: 'gpt-6.3-astra', effort: 'high', access: null, first_ms: ts } },
      traceEvent('w-start', ts, { run_id: 'r-worker', agent_id: 'w1', session_id: '', harness: 'codex', kind: 'agent_start', ok: null, tok_in: null, tok_out: null, dur_ms: null }),
    ], true)
    await syncer.flush()
    expect(await store.outboxCount('trace')).toBe(0)
    expect(batches.size).toBe(1)
    const [batch] = [...batches.values()]
    const sessions = batch!.sessions as Array<{ id: string; parent_id: string | null; role: string }>
    expect(sessions).toHaveLength(2)
    expect(sessions[0]!.parent_id).toBeNull()
    expect(sessions[0]!.role).toBe('driver')
    expect(sessions[1]!.parent_id).toBe(sessions[0]!.id)
    expect(sessions[1]!.role).toBe('reviewer')
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('realistic 30-day fixture shrinks dramatically after 24h prune, outbox ack and incremental vacuum', async () => {
  const dbPath = join(home, 'measure.db')
  const store = new Store(dbPath)
  const now = Date.now()
  try {
    // Simulate 30 days of realistic runs (2 runs/day, 3 agents/run, 60 events/run = 3600 events total).
    for (let day = 29; day >= 0; day--) {
      for (let r = 0; r < 2; r++) {
        const ts = now - day * 24 * 3600_000 - r * 3600_000
        const runId = `r-${day}-${r}`
        const msgs: Msg[] = [
          { run: { run_id: runId, harness: r === 0 ? 'claude-code' : 'codex', label: null, started_ms: ts } },
          { agent: { run_id: runId, agent_id: 'main', parent_id: null, role: null, title: null, family: r === 0 ? 'anthropic' : 'openai', model: r === 0 ? 'claude-opus-5-5' : 'gpt-6.3-astra', effort: 'high', access: null, first_ms: ts } },
          { agent: { run_id: runId, agent_id: 'w1', parent_id: 'main', role: 'implementer', title: 'Implement feature', family: 'openai', model: 'gpt-6.3-astra', effort: 'high', access: null, first_ms: ts + 1000 } },
        ]
        for (let i = 0; i < 60; i++) {
          msgs.push(traceEvent(`${runId}-${i}`, ts + i * 1000, {
            run_id: runId,
            agent_id: i % 3 === 0 ? 'w1' : 'main',
            session_id: `sess-${runId}`,
            harness: r === 0 ? 'claude-code' : 'codex',
            kind: i % 2 === 0 ? 'usage' : 'tool',
            tool: i % 2 === 0 ? null : 'Bash',
          }))
        }
        await store.write(msgs, true)
      }
    }

    const beforeBytes = await store.dbSize()
    // Drain outbox as acknowledged, then prune to current day (24 hours) with incremental vacuum.
    for (;;) {
      const batch = await store.claimBatch('trace', 200)
      if (batch === null) break
      await store.ackBatch(batch.batchId)
    }
    await store.prune(now)
    const afterBytes = await store.dbSize()
    expect(await store.outboxCount()).toBe(0)
    expect((await store.eventsAfter(0)).length).toBeLessThan(200)
    expect(afterBytes).toBeLessThan(beforeBytes / 4)
  } finally {
    await store.close()
  }
})
