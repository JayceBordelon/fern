import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError, parseFailures } from '../../server/supabase/functions/api/validate'
import { NOTICE_VERSION, SUPABASE, pullAccount, saveSession, syncPref } from '../account'
import type { Supabase } from '../account'
import { PREF_VERSION, loadPref, prefPath, savePref } from '../config'
import type { Pref } from '../config'
import { Daemon } from '../daemon'
import { failureUuid, gzipBase64, gzipOutput } from '../failures'
import type { FailureRecord } from '../failures'
import { HOST } from '../paths'
import { pref } from '../status'
import { Store } from '../store'
import { Syncer } from '../sync'
import { Usage } from '../usage'

const wasHome = process.env.FERN_HOME
const wasNoColor = process.env.NO_COLOR

let home: string
let store: Store
let server: ReturnType<typeof Bun.serve> | null = null

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-sync-'))
  process.env.FERN_HOME = home
  process.env.NO_COLOR = '1'
  store = new Store(':memory:')
})

afterEach(async () => {
  server?.stop(true)
  server = null
  await store.close()
  if (wasHome === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = wasHome
  if (wasNoColor === undefined) delete process.env.NO_COLOR
  else process.env.NO_COLOR = wasNoColor
  rmSync(home, { recursive: true, force: true })
})

function writeSession(over: { user_id?: string; token?: string; notice_version?: number } = {}) {
  saveSession({
    access_token: over.token ?? 'at1',
    refresh_token: 'rt1',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user_id: over.user_id ?? 'u1',
    email: 'gardener@example.com',
    notice_version: over.notice_version ?? NOTICE_VERSION,
  })
}

async function writePref(share_failures: boolean, harness: Pref['harness'] = 'claude', model: Pref['model'] = 'claude-opus-5-5') {
  await savePref({ version: PREF_VERSION, harness, model, share_failures })
}

type RequestLog = { method: string; path: string; query: string; auth: string | null; body: unknown }

function stubApi(opts: {
  initialPref?: { document: Pref; updated_at: string } | null
  initialFailures?: Array<Record<string, unknown>>
  onRequest?: (req: RequestLog) => Response | undefined
} = {}) {
  const requests: RequestLog[] = []
  let remotePref = opts.initialPref ?? null
  const storedFailures: Array<Record<string, unknown>> = [...(opts.initialFailures ?? [])]
  const seenIds = new Set(storedFailures.map(f => String(f.id ?? '')))

  server = Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: async req => {
      const url = new URL(req.url)
      const text = await req.text()
      const body = text === '' ? null : JSON.parse(text)
      const entry: RequestLog = { method: req.method, path: url.pathname, query: url.search, auth: req.headers.get('authorization'), body }
      requests.push(entry)

      const custom = opts.onRequest?.(entry)
      if (custom !== undefined) return custom

      if (url.pathname === '/auth/v1/token') {
        return Response.json({ access_token: 'at2', refresh_token: 'rt2', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', email: 'gardener@example.com' } })
      }

      const apiPath = url.pathname.replace(/^\/functions\/v1\/api/, '')
      if (apiPath === '/v1/preferences') {
        if (req.method === 'GET') {
          return remotePref ? Response.json(remotePref) : Response.json({ error: 'not_found' }, { status: 404 })
        }
        if (req.method === 'PUT') {
          remotePref = { document: body as Pref, updated_at: new Date().toISOString() }
          return Response.json(remotePref)
        }
      }
      if (apiPath === '/v1/failures' && req.method === 'POST') {
        try {
          const rows = parseFailures(body)
          let accepted = 0
          for (const row of rows) {
            const id = String(row.id ?? crypto.randomUUID())
            if (!seenIds.has(id)) {
              seenIds.add(id)
              storedFailures.push({ ...row, id })
              accepted++
            }
          }
          return Response.json({ accepted }, { status: 202 })
        } catch (error) {
          const status = error instanceof HttpError ? error.status : 400
          return Response.json({ error: 'invalid', detail: (error as Error).message }, { status })
        }
      }
      if (apiPath === '/v1/failures' && req.method === 'GET') {
        const since = url.searchParams.get('since')
        const list = storedFailures
          .filter(f => since === null || Date.parse(String(f.occurred_at)) >= Date.parse(since))
          .map(({ prompt: _p, output: _o, ...rest }) => rest)
        return Response.json({ failures: list })
      }
      return new Response('not found', { status: 404 })
    },
  })

  const sb: Supabase = { url: server.url.origin, key: 'sb_publishable_test' }
  return { sb, requests, storedFailures }
}

function sampleFailure(over: Partial<FailureRecord> = {}): FailureRecord {
  return {
    id: failureUuid('r1', 'w1'),
    occurred_at: new Date().toISOString(),
    harness: 'claude',
    harness_version: '2.1.352',
    model: 'claude-haiku-5-5',
    effort: 'low',
    role: 'quick-lookup',
    size: 'small',
    task: 'Look up the port',
    task_type: 'quick',
    prompt: gzipBase64('Look up the port.'),
    doing: [{ kind: 'tool', ms: 50, tool: 'Read', outcome: 'ok' }],
    blame: 'worker',
    detected_by: 'follow_up',
    kind: 'incomplete',
    explanation: 'missed OTLP port',
    repo: null,
    base_sha: null,
    head_sha: null,
    output: gzipOutput('port is 4319'),
    ...over,
  }
}

test('failures upload to POST /v1/failures (202) only when share_failures is true and clear even on duplicate accepted 0', async () => {
  const { sb, requests, storedFailures } = stubApi()
  writeSession()
  await writePref(false)

  const syncer = new Syncer(store, { sb })
  try {
    const rec = sampleFailure()
    expect(await syncer.queueFailure(rec, 'u1')).toBe(false)
    await syncer.flush()
    expect(requests.filter(r => r.path.endsWith('/v1/failures'))).toHaveLength(0)

    await writePref(true)
    expect(await syncer.queueFailure(rec, 'u1')).toBe(true)
    await syncer.flush()
    expect(storedFailures).toHaveLength(1)
    expect(await store.outboxCount('u1')).toBe(0)
    expect((await syncer.status()).last_upload_ms).not.toBeNull()

    // Re-queueing the same failure id gets 202 { accepted: 0 } and still clears outbox cleanly.
    expect(await syncer.queueFailure(rec, 'u1')).toBe(true)
    await syncer.flush()
    expect(await store.outboxCount('u1')).toBe(0)
    expect(storedFailures).toHaveLength(1)
  } finally {
    await syncer.stop()
  }
})

test('preferences sync via GET and PUT /v1/preferences without overwriting newer local preferences', async () => {
  const older = '2026-12-19T10:00:00.000Z'
  const newer = '2026-12-19T14:00:00.000Z'
  const remoteDoc: Pref = { version: PREF_VERSION, harness: 'codex', model: 'gpt-6.3-astra', share_failures: true }
  const { sb, requests } = stubApi({ initialPref: { document: remoteDoc, updated_at: newer } })
  writeSession()

  const syncer = new Syncer(store, { sb })
  try {
    // Missing local preferences are pulled from server.
    expect(await syncer.pull()).toEqual({ preferences: true, failures: 0 })
    expect(await loadPref()).toEqual(remoteDoc)

    // Newer local preferences are kept across pull.
    const localNewer: Pref = { version: PREF_VERSION, harness: 'claude', model: 'claude-opus-5-5', share_failures: false }
    await savePref(localNewer)
    const futureSec = Date.parse(newer) / 1000 + 60
    utimesSync(prefPath(), futureSec, futureSec)
    expect((await syncer.pull()).preferences).toBe(false)
    expect(await loadPref()).toEqual(localNewer)

    // Pushing local preferences sends PUT /v1/preferences.
    await syncPref(localNewer, sb)
    expect(requests.some(r => r.method === 'PUT' && r.path.endsWith('/v1/preferences'))).toBe(true)

    // Stale local file gets replaced by newer server preferences.
    const pastSec = Date.parse(older) / 1000
    utimesSync(prefPath(), pastSec, pastSec)
    expect((await syncer.pull()).preferences).toBe(true)
  } finally {
    await syncer.stop()
  }
})

test('failure sharing saves locally only after the hosted PUT succeeds', async () => {
  const { sb, requests } = stubApi({ onRequest: req =>
    (req.body as Pref).share_failures ? undefined : new Response('fixture refused the update', { status: 503 }),
  })
  const hosted = SUPABASE.url
  SUPABASE.url = sb.url
  try {
    writeSession()
    await writePref(false)
    const next: Pref = { version: PREF_VERSION, harness: 'claude', model: 'claude-opus-5-5', share_failures: true }
    await pref({ args: [], share: 'on' })
    expect(await loadPref()).toEqual(next)
    await expect(pref({ args: [], share: 'off' })).rejects.toThrow('could not save your preferences (503): fixture refused the update')
    expect(await loadPref()).toEqual(next)
    expect(requests).toEqual([
      { method: 'PUT', path: '/functions/v1/api/v1/preferences', query: '', auth: 'Bearer at1', body: next },
      { method: 'PUT', path: '/functions/v1/api/v1/preferences', query: '', auth: 'Bearer at1', body: { ...next, share_failures: false } },
    ])
  } finally {
    SUPABASE.url = hosted
  }
})

test('daemon loads GET /v1/failures at start and passes them to route() while ignoring orchestrator failures', async () => {
  const now = Date.now()
  const { sb, requests } = stubApi({
    initialFailures: [
      {
        id: failureUuid('old-run', 'w1'),
        occurred_at: new Date(now - 60_000).toISOString(),
        harness: 'claude',
        model: 'claude-haiku-5-5',
        task: 'Review port selection',
        task_type: 'quick',
        role: 'reviewer',
        blame: 'worker',
      },
      {
        id: failureUuid('old-run', 'w2'),
        occurred_at: new Date(now - 30_000).toISOString(),
        harness: 'codex',
        model: 'gpt-6-luna',
        task: 'Review port selection',
        task_type: 'quick',
        role: 'reviewer',
        blame: 'orchestrator',
      },
    ],
  })
  writeSession()
  await writePref(true)

  const usage = new Usage(() => null)
  usage.available = async () => ({ claude: [], codex: [] })
  const daemon = new Daemon({}, ':memory:', usage, () => {}, { sb })
  const which = spyOn(Bun, 'which').mockImplementation(name => join(home, name))
  const exe = join(home, 'codex')
  await Bun.write(exe, `#!/bin/sh\necho '{"type":"thread.started","thread_id":"t1"}'\necho '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'\n`)
  Bun.spawnSync(['chmod', '+x', exe])
  const [, mcp] = daemon.listen(null, { otlp: 0, mcp: 0 })
  try {
    await pullAccount(mcp!.url.origin)
    const res = await fetch(`${mcp!.url.origin}/mcp`, {
      method: 'POST',
      headers: { 'x-fern-run': 'r1', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'worker_start', arguments: { task: 'quick', title: 'Look up port', prompt: 'Find port.', cwd: home } },
      }),
    })
    const { result } = await res.json() as { result: { content: [{ text: string }] } }
    const pick = JSON.parse(result.content[0].text)
    expect(pick.model).toBe('gpt-6-luna')
    expect(pick.reason).toContain('skipped claude-haiku-5-5')
    expect(requests.filter(r => r.path.endsWith('/v1/failures'))).toHaveLength(1)
    expect(await daemon.syncer.counts()).toMatchObject({ workers: { 'claude-haiku-5-5': 1 }, drivers: { 'gpt-6-luna': 1 } })
  } finally {
    which.mockRestore()
    await daemon.stop()
  }
})

test('403 sharing_disabled blocks and clears outbox, 500 retries with backoff, 401 refreshes token', async () => {
  let mode: '401' | '500' | '403' | 'ok' = '401'
  let now = Date.now()
  const { sb, storedFailures } = stubApi({
    onRequest: req => {
      if (!req.path.endsWith('/v1/failures') || req.method !== 'POST') return undefined
      if (mode === '401' && req.auth === 'Bearer at1') {
        mode = 'ok'
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      }
      if (mode === '500') return Response.json({ error: 'boom' }, { status: 500 })
      if (mode === '403') return Response.json({ error: 'sharing_disabled' }, { status: 403 })
      return undefined
    },
  })
  writeSession()
  await writePref(true)

  const syncer = new Syncer(store, { sb, now: () => now, baseBackoffMs: 1000 })
  try {
    // 401 refreshes token and retries cleanly.
    await syncer.queueFailure(sampleFailure({ id: failureUuid('r1', 'w1') }), 'u1')
    await syncer.flush()
    expect(storedFailures).toHaveLength(1)

    // 500 keeps outbox pending and applies backoff.
    mode = '500'
    await syncer.queueFailure(sampleFailure({ id: failureUuid('r1', 'w2') }), 'u1')
    await syncer.flush()
    expect(await store.outboxCount('u1')).toBe(1)
    expect((await syncer.status()).last_error).toContain('500')

    // After backoff passes and server recovers, flush delivers the row.
    now += 2000
    mode = 'ok'
    await syncer.flush()
    expect(await store.outboxCount('u1')).toBe(0)
    expect(storedFailures).toHaveLength(2)

    // 403 sharing_disabled blocks further uploads and clears outbox.
    mode = '403'
    await syncer.queueFailure(sampleFailure({ id: failureUuid('r1', 'w3') }), 'u1')
    await syncer.flush()
    expect(await store.outboxCount('u1')).toBe(0)
    expect((await syncer.status()).blocked).toBe(true)
  } finally {
    await syncer.stop()
  }
})

test('failure counts deduplicate, expire and stay with the signed-in user', async () => {
  let now = Date.now()
  const syncer = new Syncer(store, { now: () => now })
  writeSession()
  await writePref(true)
  const failure = { model: 'gpt-6-luna', task: 'quick', at: now, blame: 'worker' } as const
  syncer.noteFailure(failure, 'one')
  syncer.noteFailure(failure, 'one')
  const { workers, days } = await syncer.counts()
  expect(workers).toEqual({ 'gpt-6-luna': 1 })
  now += days * 86_400_000 + 1
  expect(await syncer.failures()).toEqual([])
  syncer.noteFailure({ ...failure, at: now }, 'two')
  writeSession({ user_id: 'u2' })
  expect(await syncer.queueFailure(sampleFailure(), 'u1')).toBe(false)
  expect(await syncer.failures()).toEqual([])
})

test('a rejected batch is split without losing its valid failures', async () => {
  writeSession()
  await writePref(true)
  const { sb, storedFailures } = stubApi({
    onRequest: ({ body }) => Array.isArray(body) && body.length > 1 ? new Response(null, { status: 413 }) : undefined,
  })
  const syncer = new Syncer(store, { sb })
  for (const worker of ['w1', 'w2']) {
    const row = sampleFailure({ id: failureUuid('r1', worker) })
    await store.enqueueOutbox('u1', row.id, JSON.stringify(row))
  }
  await syncer.flush()
  expect(storedFailures).toHaveLength(2)
  expect(await store.outboxCount('u1')).toBe(0)
})
