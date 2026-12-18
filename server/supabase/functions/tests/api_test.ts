// Runs against the local stack with the api function served. See server/README.md.
import { assert, assertEquals } from 'jsr:@std/assert@^1'

const env = (name: string) => {
  const value = Deno.env.get(name)
  if (value === undefined) throw new Error(`${name} is not set`)
  return value
}
const API = env('API_URL')
const PUBLISHABLE = env('PUBLISHABLE_KEY')
const SECRET = env('SECRET_KEY')
const BASE = `${API}/functions/v1/api/v1`

async function signIn(): Promise<string> {
  const email = `${crypto.randomUUID()}@example.com`
  const password = crypto.randomUUID()
  const made = await fetch(`${API}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SECRET, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  })
  assertEquals(made.status, 200, await made.text())
  const session = await fetch(`${API}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: PUBLISHABLE, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  return (await session.json()).access_token
}

async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text === '' ? null : JSON.parse(text) }
}

async function post(token: string, batch: unknown) {
  const gzipped = await new Response(new Blob([JSON.stringify(batch)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body: gzipped,
  })
  return { status: res.status, headers: res.headers, body: await res.json() }
}

const now = () => new Date().toISOString()
const session = (id = crypto.randomUUID()) => ({ id, run_id: crypto.randomUUID(), harness: 'claude', harness_version: '2.1.352', role: 'driver', started_at: now() })
const usage = (session_id: string, seq: number) => ({ session_id, seq, occurred_at: now(), kind: 'usage', model: 'claude-opus-4-5', effort: 'high', input_tokens: 1200, output_tokens: 300, duration_ms: 900, outcome: 'ok' })

Deno.test('a request without a user token is refused', async () => {
  const res = await fetch(`${BASE}/export`)
  assertEquals(res.status, 401)
  await res.body?.cancel()
})

Deno.test('traces need consent, re-ingest is idempotent and rows stay with their owner', async () => {
  const a = await signIn()
  const b = await signIn()
  const s = session()
  const batch = { batch_id: crypto.randomUUID(), sessions: [s], events: [usage(s.id, 0), { ...usage(s.id, 1), kind: 'tool', tool: 'Bash', outcome: 'failed', error_code: 'permission_denied' }] }

  assertEquals((await post(a, batch)).status, 403)
  assertEquals((await call(a, 'PUT', '/consents/traces', { notice_version: 1 })).status, 200)
  assertEquals((await post(a, batch)).body, { inserted: { sessions: 1, events: 2 } })
  assertEquals((await post(a, batch)).body, { inserted: { sessions: 0, events: 0 } })
  assertEquals((await post(a, { ...batch, batch_id: crypto.randomUUID() })).body, { inserted: { sessions: 0, events: 0 } })

  assertEquals((await call(b, 'PUT', '/consents/traces', { notice_version: 1 })).status, 200)
  const foreign = await post(b, { batch_id: crypto.randomUUID(), sessions: [], events: [usage(s.id, 2)] })
  assertEquals(foreign.status, 422)

  const mine = (await call(a, 'GET', '/export')).body
  assertEquals([mine.sessions.length, mine.events.length, mine.consents.length], [1, 2, 1])
  assert(!JSON.stringify(mine).includes('user_id'))
  const theirs = (await call(b, 'GET', '/export')).body
  assertEquals([theirs.sessions.length, theirs.events.length], [0, 0])

  assertEquals((await call(a, 'DELETE', '/consents/traces')).status, 200)
  assertEquals((await post(a, { ...batch, batch_id: crypto.randomUUID() })).status, 403)
  assertEquals((await call(a, 'DELETE', '/consents/traces')).status, 404)
})

Deno.test('batches are validated strictly', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/traces', { notice_version: 1 })
  const s = session()
  const ok = { batch_id: crypto.randomUUID(), sessions: [s], events: [usage(s.id, 0)] }
  const refused: [unknown, number][] = [
    [{ ...ok, prompt: 'hello' }, 400],
    [{ ...ok, sessions: [{ ...s, cwd: '/tmp' }] }, 400],
    [{ ...ok, events: [{ ...usage(s.id, 0), tool: 'cat /etc/passwd' }] }, 400],
    [{ ...ok, events: [{ ...usage(s.id, 0), error_code: 'timeout' }] }, 400],
    [{ ...ok, events: [{ ...usage(s.id, 0), kind: 'prompt' }] }, 400],
    [{ ...ok, events: [{ ...usage(s.id, 0), occurred_at: '2020-01-01T00:00:00Z' }] }, 400],
    [{ ...ok, sessions: [{ ...s, harness: 'cursor' }] }, 400],
    [{ ...ok, sessions: [], events: [] }, 400],
  ]
  for (const [body, status] of refused) assertEquals((await post(a, body)).status, status, JSON.stringify(body))

  const plain = await call(a, 'POST', '/events', ok)
  assertEquals([plain.status, plain.body.error], [415, 'gzip_required'])
  const junk = await fetch(`${BASE}/events`, { method: 'POST', headers: { authorization: `Bearer ${a}`, 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: 'not gzip' })
  assertEquals(junk.status, 400)
  await junk.body?.cancel()
  assertEquals((await call(a, 'GET', '/nowhere')).status, 404)
})

Deno.test('over 60 batches a minute gets 429 with Retry-After', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/traces', { notice_version: 1 })
  for (let i = 0; i < 60; i++) assertEquals((await post(a, { batch_id: crypto.randomUUID(), sessions: [session()], events: [] })).status, 200)
  const limited = await post(a, { batch_id: crypto.randomUUID(), sessions: [session()], events: [] })
  assertEquals(limited.status, 429)
  assert(Number(limited.headers.get('retry-after')) >= 1)
})

Deno.test('memories sync by revision and detect conflicts', async () => {
  const a = await signIn()
  const b = await signIn()
  const id = crypto.randomUUID()
  const lesson = { kind: 'lesson', scope: 'global', trigger: 'Before a release', instruction: 'Bump the plugin version.', support_count: 2, deleted: false }

  assertEquals((await call(a, 'GET', '/memories')).status, 403)
  assertEquals((await call(a, 'PUT', '/consents/memory', { notice_version: 1 })).status, 200)
  const made = await call(a, 'PUT', `/memories/${id}`, lesson)
  assertEquals(made.status, 200)
  const first = made.body.memory.revision
  assertEquals((await call(a, 'PUT', `/memories/${id}`, lesson)).status, 409)

  const updated = await call(a, 'PUT', `/memories/${id}`, { ...lesson, base_revision: first, support_count: 3 })
  assertEquals(updated.status, 200)
  assert(updated.body.memory.revision > first)
  const stale = await call(a, 'PUT', `/memories/${id}`, { ...lesson, base_revision: first })
  assertEquals([stale.status, stale.body.memory.support_count], [409, 3])

  const removed = await call(a, 'PUT', `/memories/${id}`, { ...lesson, base_revision: updated.body.memory.revision, deleted: true })
  assert(removed.body.memory.deleted_at !== null)
  assertEquals((await call(a, 'GET', `/memories?after=${first}`)).body.memories.length, 1)
  assertEquals((await call(a, 'GET', `/memories?after=${removed.body.memory.revision}`)).body.memories.length, 0)
  assertEquals((await call(a, 'GET', '/memories?since=0')).status, 400)
  assertEquals((await call(a, 'PUT', `/memories/${id}`, { ...lesson, path: '/home' })).status, 400)

  await call(b, 'PUT', '/consents/memory', { notice_version: 1 })
  assertEquals((await call(b, 'GET', '/memories')).body.memories, [])
  assertEquals((await call(b, 'PUT', `/memories/${id}`, { ...lesson, base_revision: first })).status, 404)
})

Deno.test('deleting the account removes every row', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/traces', { notice_version: 1 })
  await call(a, 'PUT', '/consents/memory', { notice_version: 1 })
  const s = session()
  const child = { ...session(), parent_id: s.id, role: 'implementer' }
  assertEquals((await post(a, { batch_id: crypto.randomUUID(), sessions: [s, child], events: [usage(s.id, 0), usage(child.id, 0)] })).status, 200)
  await call(a, 'PUT', `/memories/${crypto.randomUUID()}`, { kind: 'preference', scope: 'global', trigger: 'Always', instruction: 'Keep diffs small.', support_count: 1, deleted: false })

  assertEquals((await call(a, 'DELETE', '/account')).status, 204)
  assertEquals((await call(a, 'GET', '/export')).body, { consents: [], sessions: [], events: [], memories: [] })
})
