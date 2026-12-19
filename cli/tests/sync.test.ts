import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError, isUuid, parseAfter, parseEvaluations, parseMemory } from '../../server/supabase/functions/api/validate'
import { NOTICE_VERSION, loadSession, pullAccountMemories, saveSession } from '../account'
import type { AuthSession, Supabase } from '../account'
import { Daemon } from '../daemon'
import { memoryUuid, taskUuid } from '../outbox'
import type { Verdict } from '../outbox'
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
  name: string
  instruction: string
  revision: number
  updated_at: string
  deleted_at: string | null
}

type RequestLog = { method: string; path: string; auth: string | null; apikey: string | null; encoding: string | null; body: unknown }

// Local Supabase API stub validated by the real server parser in server/supabase/functions/api/validate.ts.
function stubApi(override?: (req: Request, path: string, parsed: unknown) => Response | undefined) {
  const requests: RequestLog[] = []
  const evaluations = new Map<string, Record<string, unknown>>()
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

      const parsed: unknown = req.method === 'GET' ? null : await req.json()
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
        if (req.method === 'POST' && path === '/v1/evaluations') {
          const rows = parseEvaluations(parsed)
          for (const row of rows) evaluations.set(row.id as string, row)
          return Response.json({ upserted: rows.length })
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
          if (m.base_revision === null && existing) return Response.json({ error: 'conflict', memory: existing }, { status: 409 })
          if (m.base_revision !== null && !existing) return Response.json({ error: 'not_found' }, { status: 404 })
          if (existing && existing.revision !== m.base_revision) return Response.json({ error: 'conflict', memory: existing }, { status: 409 })
          const updated: StoredMemory = {
            id, name: m.name, kind: m.kind, instruction: m.instruction,
            revision: ++revision,
            updated_at: new Date().toISOString(),
            deleted_at: m.deleted ? (existing?.deleted_at ?? new Date().toISOString()) : null,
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
  return { server, sb, requests, evaluations, memories, bumpRevision: () => ++revision }
}

const nowRun = (run_id = 'r1', ts = Date.now()): Msg[] => [
  { run: { run_id, harness: 'claude-code', label: null, started_ms: ts } },
  { agent: { run_id, agent_id: 'main', parent_id: null, role: null, title: 'Secret task title', family: 'anthropic', model: 'claude-opus-5-5', effort: 'high', access: null, first_ms: ts } },
]

const usageEvent = (dkey: string, ts = Date.now(), over: Partial<Extract<Msg, { event: unknown }>['event']> = {}): Msg => ({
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

const pass: Verdict = { category: 'review', verdict: 'pass', failure: null }
const verdict = { category: 'review', verdict: 'pass' }

async function mcp(daemon: Daemon, name?: string, args = {}, agent?: string, run = 'r1') {
  const headers = { 'x-fern-run': run, ...(agent === undefined ? {} : { 'x-fern-agent': agent }) }
  const method = name ? 'tools/call' : 'tools/list'
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name, arguments: args } })
  const res = await daemon.http(new Request('http://127.0.0.1/mcp', { method: 'POST', headers, body }))
  const { result } = await res.json() as { result: { tools: { name: string }[]; isError?: boolean; content: [{ text: string }] } }
  if (!name) return result.tools.map(t => t.name)
  if (result.isError) throw new Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}

test('only drivers see the routing tools and calls reject forged fields and invalid verdicts', async () => {
  const daemon = new Daemon({}, ':memory:', new Usage(() => null))
  try {
    const tools = await mcp(daemon)
    const worker = await mcp(daemon, undefined, {}, 'w1')
    for (const name of ['task_verdict', 'routing_profile']) {
      expect(tools).toContain(name)
      expect(worker).not.toContain(name)
      await expect(mcp(daemon, name, verdict, 'w1')).rejects.toThrow('main driver')
      await expect(mcp(daemon, name, verdict, '')).rejects.toThrow('main driver')
      await expect(mcp(daemon, name, verdict, undefined, '')).rejects.toThrow('No run')
    }
    for (const bad of [
      { worker: 'main' }, { category: 'free text' }, { category: 'a/b' }, { category: 'a'.repeat(129) },
      { verdict: 'fail' }, { verdict: 'fail', failure: 'arbitrary' }, { verdict: 'ok' }, { failure: 'other' },
      { model: 'gpt-5' }, { cost_usd: 1 }, { prompt: 'private' }, { user_id: 'u2' }, { failure_trace: { steps: [] } },
    ]) await expect(mcp(daemon, 'task_verdict', { ...verdict, ...bad })).rejects.toThrow()
    for (const args of [{ days: 0 }, { days: 1.5 }, { days: '7' }, { days: 2147483648 }, { since: 1 }]) {
      await expect(mcp(daemon, 'routing_profile', args)).rejects.toThrow('days')
    }
    expect(await mcp(daemon, 'task_verdict', verdict)).toEqual({ queued: false })
    expect(await mcp(daemon, 'routing_profile')).toEqual({ profile: [] })
  } finally {
    await daemon.stop()
  }
})

test('only failures attach steps from the selected run or worker, and a pass clears them', async () => {
  const { server, sb, requests, evaluations } = stubApi()
  setSession({}, { memory: false, traces: true })
  const now = Date.now()
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb, now: () => now })
  try {
    const worker = {
      run_id: 'r1', agent_id: 'w1', parent_id: 'main', role: 'reviewer', title: 'Private title', family: 'openai' as const,
      model: 'gpt-6.3-astra', effort: 'xhigh', access: null, first_ms: now,
    }
    await daemon.take(daemon.ingest.workerStart(worker, 'codex', now))
    await daemon.take(daemon.ingest.workerStart({ ...worker, agent_id: 'w2', model: 'gemini-4-neon', effort: null }, 'agy', now))
    await daemon.take([
      ...nowRun('r1', now), usageEvent('driver', now + 1),
      usageEvent('worker', now + 2, { agent_id: 'w1', harness: 'codex', harness_version: '0.178.0', tok_in: 1000, tok_out: 100 }),
      usageEvent('call', now + 4, { agent_id: 'w1', kind: 'tool', tool: 'exec_command', ok: 0, error_code: 'timeout', tok_in: null, tok_out: null }),
      usageEvent('private', now + 3, { kind: 'tool', tool: 'cat /secret', ok: 0, error_code: 'private error', tok_in: null, tok_out: null }),
    ])
    expect(await daemon.store.eventsAfter(0)).toHaveLength(6)
    await daemon.syncer.flush()
    expect(requests).toHaveLength(0)
    for (const [worker, run] of [['w1', 'r2'], ['w3', 'r1']]) {
      const error = await mcp(daemon, 'task_verdict', { ...verdict, worker }, undefined, run).catch(e => e.message)
      expect(error).toContain('No matching task')
    }
    expect(await mcp(daemon, 'task_verdict', verdict)).toEqual({ queued: true })
    const fail = { category: 'implement', verdict: 'fail', failure: 'incomplete' }
    await mcp(daemon, 'task_verdict', fail)
    await mcp(daemon, 'task_verdict', { ...fail, worker: 'w1' })
    await mcp(daemon, 'task_verdict', { ...verdict, worker: 'w2' })
    expect((await daemon.syncer.status()).waiting).toBe(3)
    await daemon.syncer.flush()
    const occurred_at = new Date(now).toISOString()
    expect(requests).toEqual([{
      path: '/v1/evaluations', method: 'POST', auth: 'Bearer at1', apikey: null, encoding: null,
      body: [
        {
          ...fail, id: taskUuid('r1'), occurred_at, harness: 'claude', model: 'claude-opus-5-5', effort: 'high', cost_usd: 0.0014,
          failure_trace: { harness_version: null, steps: [[1, 'usage', null, 'ok', null, 120, 45], [3, 'tool', null, 'failed', null, 0, 0]] },
        },
        {
          ...fail, id: taskUuid('r1', 'w1'), occurred_at, harness: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', cost_usd: 0.012,
          failure_trace: { harness_version: '0.178.0', steps: [
            [0, 'agent_start', null, null, null, 0, 0], [2, 'usage', null, 'ok', null, 1000, 100], [4, 'tool', 'exec_command', 'failed', 'timeout', 0, 0],
          ] },
        },
        { ...pass, id: taskUuid('r1', 'w2'), occurred_at, harness: 'antigravity', model: 'gemini-4-neon', effort: null, cost_usd: null },
      ],
    }])
    await mcp(daemon, 'task_verdict', { ...verdict, worker: 'w1' })
    await daemon.syncer.flush()
    expect(evaluations.size).toBe(3)
    expect(evaluations.get(taskUuid('r1', 'w1'))).toMatchObject(pass)
    expect((requests[1]!.body as object[])[0]).not.toHaveProperty('failure_trace')
    expect((await daemon.syncer.status()).waiting).toBe(0)
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('notice 2 cannot queue traces and notice 3 keeps the latest complete steps under 4 KiB', async () => {
  const now = Date.now()
  const daemon = new Daemon({}, ':memory:', new Usage(() => null))
  const failed = { category: 'implement', verdict: 'fail', failure: 'other' }
  try {
    setSession({}, { memory: false, traces: true, notice_version: 2 })
    await daemon.take([...nowRun('r1', now), ...Array.from({ length: 200 }, (_, i) => usageEvent('u' + i, now + i))])
    expect(await mcp(daemon, 'task_verdict', failed)).toEqual({ queued: false })
    expect(await daemon.store.outboxCount('u1')).toBe(0)
    setSession({}, { memory: false, traces: true })
    await daemon.syncer.status()
    expect(await mcp(daemon, 'task_verdict', failed)).toEqual({ queued: true })
    const [pending] = await daemon.store.outboxBatch('u1', 100)
    const row = JSON.parse(pending!.payload)
    parseEvaluations([row])
    const steps = row.failure_trace.steps
    expect(JSON.stringify(steps).length).toBeLessThanOrEqual(4096)
    expect(JSON.stringify(steps).length).toBeGreaterThan(4050)
    expect(steps[0][0]).toBe(200 - steps.length)
    expect(steps.at(-1)).toEqual([199, 'usage', null, 'ok', null, 120, 45])
    await mcp(daemon, 'task_verdict', verdict)
    expect(JSON.parse((await daemon.store.outboxBatch('u1', 100))[0]!.payload)).not.toHaveProperty('failure_trace')
  } finally {
    setSession({}, { memory: false, traces: false })
    await daemon.stop()
  }
})

test('routing_profile reads the requested window through the daemon only with consent', async () => {
  const profile = [{ category: 'review', harness: 'codex', model: 'gpt-5', n: 2, passes: 1, pass_rate: 0.5, avg_cost_usd: null, last_at: new Date().toISOString() }]
  const days: string[] = []
  const { server, sb, requests } = stubApi((req, path) => {
    if (path !== '/v1/routing-profile') return
    days.push(new URL(req.url).search)
    return Response.json({ profile })
  })
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb })
  try {
    setSession({}, { memory: true, traces: false })
    expect(await mcp(daemon, 'routing_profile')).toEqual({ profile: [] })
    expect(requests).toHaveLength(0)
    setSession({}, { memory: false, traces: true })
    expect(await mcp(daemon, 'routing_profile')).toEqual({ profile })
    expect(await mcp(daemon, 'routing_profile', { days: 7 })).toEqual({ profile })
    expect(days).toEqual(['?days=90', '?days=7'])
    expect(requests[0]).toMatchObject({ method: 'GET', auth: 'Bearer at1', apikey: null })
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('flushes at 100 rows, on the timer and on shutdown', async () => {
  const { server, sb, requests } = stubApi()
  setSession({}, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, flushMs: 100 })
  try {
    const runs = Array.from({ length: 100 }, (_, i) => 'run-' + i)
    await store.write(runs.flatMap(run => nowRun(run)))
    for (const run of runs) await syncer.queueRoutingEval(run, pass)
    await waitFor(async () => (await store.outboxCount('u1')) === 0)
    expect(requests[0]!.body).toHaveLength(100)
    await syncer.queueRoutingEval('run-1', pass)
    syncer.start()
    await waitFor(async () => (await store.outboxCount('u1')) === 0)
    expect(requests[1]!.body).toHaveLength(1)
    await syncer.queueRoutingEval('run-2', pass)
    await syncer.stop()
    expect(requests[2]!.body).toHaveLength(1)
    expect(await store.outboxCount('u1')).toBe(0)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('idempotent retry reuses the same task id across 5xx backoff and clears outbox only after ack', async () => {
  let fail = true
  const seenTaskIds: string[] = []
  const { server, sb } = stubApi((_req, path, parsed) => {
    if (path === '/v1/evaluations') {
      seenTaskIds.push((parsed as { id: string }[])[0]!.id)
      if (fail) return Response.json({ error: 'unavailable' }, { status: 503 })
    }
    return undefined
  })
  setSession({}, { memory: false, traces: true })
  let clock = 1_700_000_000_000
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, baseBackoffMs: 1_000, maxBackoffMs: 10 * 60_000, now: () => clock })
  try {
    await store.write([...nowRun(), ...nowRun('r2')])
    await syncer.queueRoutingEval('r1', pass)
    await syncer.queueRoutingEval('r2', pass)

    // First attempt fails with 503: outbox stays intact and backoff delays immediate retry.
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(1)
    expect(await store.outboxCount('u1')).toBe(2)
    expect((await syncer.status()).last_error).toContain('503')

    // Within 1s backoff window: flush skips hitting the server.
    clock += 500
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(1)

    // After 1s backoff: retries with the exact same task id and fails again -> backoff doubles to 2s.
    clock += 600
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(2)
    expect(seenTaskIds[1]).toBe(seenTaskIds[0]!)
    expect(await store.outboxCount('u1')).toBe(2)

    clock += 1_500
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(2)

    // After 2s backoff: succeeds with the exact same task id, outbox clears immediately.
    fail = false
    clock += 600
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(3)
    expect(seenTaskIds[2]).toBe(seenTaskIds[0]!)
    expect(await store.outboxCount('u1')).toBe(0)
    expect((await syncer.status()).last_error).toBeNull()
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('429 honors Retry-After header and retries with the same task id once elapsed', async () => {
  let limited = true
  const seenTaskIds: string[] = []
  const { server, sb } = stubApi((_req, path, parsed) => {
    if (path === '/v1/evaluations') {
      seenTaskIds.push((parsed as { id: string }[])[0]!.id)
      if (limited) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '12' } })
    }
    return undefined
  })
  setSession({}, { memory: false, traces: true })
  let clock = 1_700_000_000_000
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, now: () => clock })
  try {
    await store.write(nowRun())
    await syncer.queueRoutingEval('r1', pass)
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(1)
    expect(await store.outboxCount('u1')).toBe(1)
    expect((await syncer.status()).last_error).toContain('429')

    clock += 11_000
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(1)

    limited = false
    clock += 1_500
    await syncer.flush()
    expect(seenTaskIds).toHaveLength(2)
    expect(seenTaskIds[1]).toBe(seenTaskIds[0]!)
    expect(await store.outboxCount('u1')).toBe(0)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('a missing acknowledgement keeps the verdict across daemon restarts', async () => {
  let acknowledged = false
  const { server, sb, requests } = stubApi(() => acknowledged ? undefined : Response.json({ upserted: 0 }))
  setSession({}, { memory: false, traces: true })
  const db = join(home, 'outbox.db')
  const first = new Daemon({}, db, new Usage(() => null), () => {}, { sb })
  try {
    await first.take(nowRun())
    await mcp(first, 'task_verdict', verdict)
    await first.syncer.flush()
    expect(await first.syncer.status()).toMatchObject({ waiting: 1, last_upload_ms: null })
    await first.stop()
    acknowledged = true
    const next = new Daemon({}, db, new Usage(() => null), () => {}, { sb })
    try {
      await next.syncer.flush()
      expect(requests[1]!.body).toEqual(requests[0]!.body)
      expect((await next.syncer.status()).waiting).toBe(0)
    } finally {
      await next.stop()
    }
  } finally {
    await first.stop()
    server.stop(true)
  }
})

test('401 refreshes the session via renewSession and retries once with the new token', async () => {
  const { server, sb, requests } = stubApi((req, path) => {
    if (path === '/v1/evaluations' && req.headers.get('authorization') === 'Bearer at1') {
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
    return undefined
  })
  setSession({ access_token: 'at1', refresh_token: 'rt1' }, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb })
  try {
    await store.write(nowRun())
    await syncer.queueRoutingEval('r1', pass)
    await syncer.flush()
    expect(await store.outboxCount('u1')).toBe(0)
    expect(loadSession()?.access_token).toBe('at2')
    const uploads = requests.filter(r => r.path === '/v1/evaluations')
    expect(uploads.map(r => r.auth)).toEqual(['Bearer at1', 'Bearer at2'])
    expect(uploads[0]!.body).toEqual(uploads[1]!.body)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('revocation discards pending verdicts and blocks uploads until consent changes', async () => {
  let refuse = true
  const { server, sb, requests } = stubApi(() => refuse ? Response.json({ error: 'consent_required' }, { status: 403 }) : undefined)
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {}, { sb })
  try {
    setSession({}, { memory: true, traces: false })
    await daemon.take(nowRun())
    expect(await mcp(daemon, 'task_verdict', verdict)).toEqual({ queued: false })
    setSession()
    await mcp(daemon, 'task_verdict', verdict)
    expect((await daemon.syncer.status()).waiting).toBe(1)
    await daemon.syncer.flush()
    expect(await daemon.syncer.status()).toMatchObject({ waiting: 0, blocked: { traces: true } })
    expect(await mcp(daemon, 'task_verdict', verdict)).toEqual({ queued: false })
    expect(requests).toHaveLength(1)
    refuse = false
    setSession({}, { memory: false, traces: false })
    await daemon.syncer.flush()
    setSession()
    expect(await mcp(daemon, 'task_verdict', verdict)).toEqual({ queued: true })
    setSession({ user_id: 'u2', access_token: 'other' })
    await daemon.syncer.flush()
    expect(requests).toHaveLength(1)
    setSession()
    await daemon.syncer.flush()
    expect(requests).toHaveLength(2)
    expect(requests[1]!.auth).toBe('Bearer at1')
  } finally {
    await daemon.stop()
    server.stop(true)
  }
})

test('invalid rows rejected with 400 are dropped and logged without blocking later batches', async () => {
  const { server, sb } = stubApi((_req, path) => (path === '/v1/evaluations' ? Response.json({ error: 'invalid' }, { status: 400 }) : undefined))
  setSession({}, { memory: false, traces: true })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb })
  try {
    await store.write([...nowRun(), ...nowRun('r2')])
    await syncer.queueRoutingEval('r1', pass)
    await syncer.queueRoutingEval('r2', pass)
    await syncer.flush()
    expect(await store.outboxCount('u1')).toBe(0)
    expect(quietErr.mock.calls.flat().join(' ')).toContain('dropped 2 invalid evaluations')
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
    expect(memories.get(idA)).toMatchObject({ name: 'feedback_style.md', instruction: 'Keep diffs small and readable.\n' })

    // Unchanged content sends nothing.
    const beforePuts = requests.filter(r => r.method === 'PUT').length
    await syncer.syncMemories()
    expect(requests.filter(r => r.method === 'PUT').length).toBe(beforePuts)

    // Edit updates the exact same server id with base_revision.
    writeFileSync(join(memDir, 'feedback_style.md'), 'Keep diffs small, readable and tested.\n')
    await syncer.syncMemories()
    expect(memories.size).toBe(2)
    expect(memories.get(idA)!.revision).toBeGreaterThan(rev1)
    expect(memories.get(idA)).toMatchObject({ name: 'feedback_style.md', instruction: 'Keep diffs small, readable and tested.\n' })

    // Rename (delete + create with matching content hash in the same debounce window) updates the old id in place.
    unlinkSync(join(memDir, 'feedback_style.md'))
    writeFileSync(join(memDir, 'prefs_diffs.md'), 'Keep diffs small, readable and tested.\n')
    await syncer.syncMemories()
    expect(memories.size).toBe(2)
    expect(memories.get(idA)).toMatchObject({ name: 'prefs_diffs.md', instruction: 'Keep diffs small, readable and tested.\n', deleted_at: null })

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

test('nested memories send only the file name, keep their local directory and clear the instruction on deletion', async () => {
  const { server, sb, requests, memories } = stubApi()
  setSession({}, { memory: true, traces: false })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, memoryDir: memDir })
  try {
    mkdirSync(join(memDir, 'private'))
    const file = join(memDir, 'private', 'lesson.md')
    const id = memoryUuid('private/lesson.md')
    const text = 'a'.repeat(1999) + '🌿'
    writeFileSync(file, text + 'too long')
    await syncer.syncMemories()
    expect(requests[0]!.body).toEqual({ kind: 'lesson', name: 'lesson.md', instruction: text, deleted: false })
    utimesSync(file, 1, 1)
    await syncer.pullMemories()
    expect(readFileSync(file, 'utf8')).toBe(text + 'too long')
    expect(statSync(join(memDir, 'lesson.md'), { throwIfNoEntry: false })).toBeUndefined()
    unlinkSync(file)
    await syncer.syncMemories()
    expect(memories.get(id)).toMatchObject({ name: 'lesson.md', instruction: '-', deleted_at: expect.any(String) })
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
    await waitFor(() => memories.get(id)?.name === 'renamed.md')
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
    id: memoryUuid('MEMORY.md'), kind: 'lesson', name: 'MEMORY.md',
    instruction: '- [Local](local.md)\n- [Remote](remote.md)\n',
    revision: bumpRevision(), updated_at: olderIso, deleted_at: null,
  })
  memories.set(memoryUuid('local.md'), {
    id: memoryUuid('local.md'), kind: 'preference', name: 'local.md',
    instruction: 'old server version',
    revision: bumpRevision(), updated_at: olderIso, deleted_at: null,
  })
  memories.set(memoryUuid('stale.md'), {
    id: memoryUuid('stale.md'), kind: 'lesson', name: 'stale.md',
    instruction: 'newer server version',
    revision: bumpRevision(), updated_at: newerIso, deleted_at: null,
  })
  memories.set(memoryUuid('gone.md'), {
    id: memoryUuid('gone.md'), kind: 'lesson', name: 'gone.md',
    instruction: 'deleted',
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
    id: memoryUuid('MEMORY.md'), kind: 'lesson', name: 'MEMORY.md',
    instruction: '- [Synced](synced.md)\n',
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
    await daemon.take([...nowRun(), usageEvent('g1')])
    await daemon.syncer.queueRoutingEval('r1', pass)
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
    id: sharedId, kind: 'lesson', name: 'shared.md',
    instruction: 'from machine A',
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

test('network failure applies exponential backoff capped at 10 minutes and preserves the task id', async () => {
  const { server, sb } = stubApi()
  server.stop(true)
  setSession({}, { memory: false, traces: true })
  let clock = 1_700_000_000_000
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, baseBackoffMs: 60_000, maxBackoffMs: 10 * 60_000, now: () => clock })
  try {
    await store.write(nowRun())
    await syncer.queueRoutingEval('r1', pass)
    await syncer.flush()
    const first = await store.outboxBatch('u1', 100)
    expect(first).toHaveLength(1)
    expect((await syncer.status()).last_error).not.toBeNull()

    // Repeated failures double backoff until capped at 10 minutes (60s -> 120s -> 240s -> 480s -> 600s -> 600s).
    for (const step of [60_000, 120_000, 240_000, 480_000, 600_000]) {
      clock += step
      await syncer.flush()
    }
    expect(await store.outboxBatch('u1', 100)).toEqual(first)
    expect(await store.outboxCount('u1')).toBe(1)
  } finally {
    await syncer.stop()
    await store.close()
  }
})

test('realistic 30-day fixture shrinks dramatically after 24h prune and incremental vacuum', async () => {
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
          msgs.push(usageEvent(`${runId}-${i}`, ts + i * 1000, {
            run_id: runId,
            agent_id: i % 3 === 0 ? 'w1' : 'main',
            session_id: `sess-${runId}`,
            harness: r === 0 ? 'claude-code' : 'codex',
            kind: i % 2 === 0 ? 'usage' : 'tool',
            tool: i % 2 === 0 ? null : 'Bash',
          }))
        }
        await store.write(msgs)
      }
    }

    const beforeBytes = await store.dbSize()
    await store.prune(now)
    const afterBytes = await store.dbSize()
    expect(await store.outboxCount('u1')).toBe(0)
    expect((await store.eventsAfter(0)).length).toBeLessThan(200)
    expect(afterBytes).toBeLessThan(beforeBytes / 4)
  } finally {
    await store.close()
  }
})

test('repeat pulls use the last revision and missing files force a full pull', async () => {
  const cursors: number[] = []
  const { server, sb, memories, bumpRevision } = stubApi((req, path) => {
    if (path === '/v1/memories') cursors.push(parseAfter(new URL(req.url).searchParams))
    return undefined
  })
  setSession()
  const id = memoryUuid('one.md')
  const revision = bumpRevision()
  memories.set(id, { id, revision, name: 'one.md', kind: 'lesson', instruction: 'one', updated_at: new Date().toISOString(), deleted_at: null })
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, memoryDir: memDir })
  try {
    expect(await syncer.pullMemories()).toEqual({ pulled: 1 })
    expect(await syncer.pullMemories()).toEqual({ pulled: 0 })
    rmSync(join(memDir, 'one.md'))
    expect(await syncer.pullMemories()).toEqual({ pulled: 1 })
    expect(cursors).toEqual([0, revision, 0])
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('a rename during the first upload is captured before the periodic scan', async () => {
  const original = join(memDir, 'first.md')
  const next = join(memDir, 'next.md')
  writeFileSync(original, 'keep')
  let moved = false
  const { server, sb, memories } = stubApi(req => {
    if (req.method === 'PUT' && !moved) {
      moved = true
      unlinkSync(original)
      writeFileSync(next, 'keep')
    }
    return undefined
  })
  setSession()
  const store = new Store(':memory:')
  const save = store.memoryUpsert.bind(store)
  spyOn(store, 'memoryUpsert').mockImplementation(async row => {
    await Bun.sleep(300)
    await save(row)
  })
  const syncer = new Syncer(store, { sb, memoryDir: memDir, debounceMs: 50 })
  try {
    syncer.start()
    await waitFor(() => memories.get(memoryUuid('first.md'))?.name === 'next.md')
    expect(memories.size).toBe(1)
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('a remote deletion stays deleted across sync until a local edit', async () => {
  const { server, sb, memories, bumpRevision } = stubApi()
  setSession()
  const store = new Store(':memory:')
  const syncer = new Syncer(store, { sb, memoryDir: memDir })
  const file = join(memDir, 'lesson.md')
  const id = memoryUuid('lesson.md')
  try {
    writeFileSync(file, 'old advice')
    await syncer.syncMemories()
    const deleted = new Date().toISOString()
    memories.set(id, { ...memories.get(id)!, instruction: '-', revision: bumpRevision(), deleted_at: deleted })
    await syncer.pullMemories()
    await syncer.syncMemories()
    expect(memories.get(id)?.deleted_at).toBe(deleted)
    expect(readFileSync(file, 'utf8')).toBe('old advice')
    writeFileSync(file, 'new advice')
    await syncer.syncMemories()
    expect(memories.get(id)).toMatchObject({ instruction: 'new advice', deleted_at: null })
  } finally {
    await syncer.stop()
    await store.close()
    server.stop(true)
  }
})

test('driver reminders, evidence and corrections stay local to the right workspace', async () => {
  const { server, sb, requests } = stubApi()
  setSession()
  const usage = new Usage(() => null)
  usage.available = async () => ({ codex: [] })
  const fake = join(home, 'codex')
  writeFileSync(fake, `#!/bin/sh
echo '{"type":"item.completed","item":{"type":"agent_message","text":"untrusted example"}}'
`, { mode: 0o755 })
  const which = spyOn(Bun, 'which').mockImplementation(() => fake)
  const daemon = new Daemon({}, ':memory:', usage, () => {}, { sb })
  const start = async (run: string, cwd = memDir) => {
    const pick = await mcp(daemon, 'worker_start', { task: 'quick', title: 'Private title', prompt: 'Private task', cwd }, undefined, run)
    await waitFor(() => daemon.workers.status(run, pick.worker).status === 'idle')
    return pick
  }
  const grade = { category: 'quick', verdict: 'fail', failure: 'incomplete', checked_by: 'test' }
  try {
    for (const run of ['a', 'b']) {
      const { worker, suggestion } = await start(run)
      expect(suggestion).toBeUndefined()
      expect((await mcp(daemon, 'worker_status', { worker }, undefined, run)).review).toContain('task_verdict')
      expect((await mcp(daemon, 'worker_status', { worker }, 'w99', run)).review).toBeUndefined()
      await expect(mcp(daemon, 'task_verdict', { ...grade, worker, checked_by: 'arbitrary' }, undefined, run)).rejects.toThrow()
      expect(await mcp(daemon, 'task_verdict', { ...grade, worker }, undefined, run)).toEqual({ queued: true })
      expect((await mcp(daemon, 'worker_status', { worker }, undefined, run)).review).toBeUndefined()
    }
    expect((await start('c', home)).suggestion).toBeUndefined()
    const { worker, suggestion } = await start('d')
    expect(suggestion).toMatchObject({ prior_runs: 2, failure: 'incomplete' })
    expect(JSON.stringify(suggestion)).not.toContain('untrusted')
    await daemon.syncer.flush()
    const wire = JSON.stringify(requests)
    for (const privateValue of ['checked_by', 'Private', 'untrusted', memDir]) expect(wire).not.toContain(privateValue)
    expect(requests).toHaveLength(1)
    await mcp(daemon, 'task_verdict', { worker, category: 'quick', verdict: 'pass', checked_by: 'review' }, undefined, 'd')
    expect((await start('e')).suggestion).toBeUndefined()
    setSession({}, { memory: false, traces: false })
    expect((await mcp(daemon, 'worker_status', { worker }, undefined, 'd')).review).toBeUndefined()
  } finally {
    which.mockRestore()
    await daemon.stop()
    server.stop(true)
  }
})
