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

const now = () => new Date().toISOString()
const evaluation = () => ({ id: crypto.randomUUID(), occurred_at: now(), category: 'review', harness: 'codex', model: 'gpt-5', verdict: 'pass' })

Deno.test('a request without a user token is refused', async () => {
  const res = await fetch(`${BASE}/export`)
  assertEquals(res.status, 401)
  await res.body?.cancel()
})

Deno.test('there is no event ingestion route', async () => {
  const a = await signIn()
  assertEquals((await call(a, 'POST', '/events', {})).status, 404)
})

Deno.test('evaluations need consent and corrections count once in the routing profile', async () => {
  const a = await signIn()
  const recent = { ...evaluation(), effort: 'high', cost_usd: 0.1256 }
  const older = { ...evaluation(), occurred_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), verdict: 'fail', failure: 'too_slow' }
  const refused = await call(a, 'POST', '/evaluations', [recent])
  assertEquals([refused.status, refused.body.error], [403, 'consent_required'])
  await call(a, 'PUT', '/consents/traces', { notice_version: 3 })
  assertEquals((await call(a, 'POST', '/evaluations', [older, { ...recent, verdict: 'fail', failure: 'wrong_result' }])).body, { upserted: 2 })
  assertEquals((await call(a, 'POST', '/evaluations', [recent])).body, { upserted: 1 })

  const { profile } = (await call(a, 'GET', '/routing-profile')).body
  assertEquals(profile.length, 1)
  const { last_at, ...stats } = profile[0]
  assertEquals(new Date(last_at).toISOString(), recent.occurred_at)
  assertEquals(stats, { category: 'review', harness: 'codex', model: 'gpt-5', n: 2, passes: 1, pass_rate: 0.5, avg_cost_usd: 0.1256 })
  assertEquals((await call(a, 'GET', '/routing-profile?days=1')).body.profile[0].pass_rate, 1)

  const b = await signIn()
  await call(b, 'PUT', '/consents/traces', { notice_version: 3 })
  assertEquals((await call(b, 'GET', '/routing-profile')).body.profile, [])
  assertEquals((await call(b, 'GET', '/export')).body.evaluations, [])

  assertEquals((await call(a, 'DELETE', '/consents/traces')).status, 200)
  assertEquals((await call(a, 'DELETE', '/consents/traces')).status, 404)
  assertEquals((await call(a, 'POST', '/evaluations', [recent])).status, 403)
  assertEquals((await call(a, 'GET', '/routing-profile')).body.profile, [])
  const mine = (await call(a, 'GET', '/export')).body
  assertEquals(Object.keys(mine).sort(), ['consents', 'evaluations', 'memories'])
  assert(!JSON.stringify(mine).includes('user_id'))
  assertEquals((await call(a, 'GET', '/export?page=1')).body, mine)
  assertEquals((await call(a, 'GET', '/export?page=2')).body, { consents: [], memories: [], evaluations: [] })
  assertEquals((await call(a, 'GET', '/export?page=0')).status, 400)
  const { evaluations } = mine
  assertEquals(evaluations.length, 2)
  assertEquals({ ...evaluations[1], occurred_at: new Date(evaluations[1].occurred_at).toISOString() }, { ...recent, failure: null })
})

Deno.test('a failed task and its trace are corrected together under the new notice', async () => {
  const a = await signIn()
  const pass = evaluation()
  const trace = { harness_version: '0.178.0', steps: [[10, 'tool', 'exec_command', 'failed', 'timeout', 0, 0]] }
  const fail = { ...pass, verdict: 'fail', failure: 'incomplete', failure_trace: trace }
  await call(a, 'PUT', '/consents/traces', { notice_version: 2 })
  assertEquals((await call(a, 'POST', '/evaluations', [fail])).status, 403)
  await call(a, 'PUT', '/consents/traces', { notice_version: 3 })
  const invalid = { ...fail, failure_trace: { ...trace, prompt: 'private' } }
  assertEquals((await call(a, 'POST', '/evaluations', [evaluation(), invalid])).status, 400)
  assertEquals((await call(a, 'POST', '/evaluations', [{ ...pass, failure_trace: trace }])).status, 400)
  const exported = async () => (await call(a, 'GET', '/export')).body.evaluations
  assertEquals(await exported(), [])
  assertEquals((await call(a, 'POST', '/evaluations', [fail])).body, { upserted: 1 })
  assertEquals((await exported())[0].failure_trace, trace)
  const corrected = { harness_version: null, steps: [[0, 'usage', null, null, null, 120, 10]] }
  assertEquals((await call(a, 'POST', '/evaluations', [{ ...fail, failure_trace: corrected }])).body, { upserted: 1 })
  const rows = await exported()
  assertEquals(rows.length, 1)
  assertEquals(rows[0].failure_trace, corrected)
  assertEquals((await call(a, 'POST', '/evaluations', [pass])).body, { upserted: 1 })
  assert(!('failure_trace' in (await exported())[0]))
})

Deno.test('the API accepts 100 bounded traces and rejects a larger step array', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/traces', { notice_version: 3 })
  const step = [0, 'tool', 'Read', 'failed', 'timeout', 0, 0]
  const steps = Array(99).fill(step)
  const failed = () => ({ ...evaluation(), verdict: 'fail', failure: 'other', failure_trace: { steps } })
  const tooLarge = { ...failed(), failure_trace: { steps: [...steps, step] } }
  assertEquals((await call(a, 'POST', '/evaluations', [tooLarge])).status, 400)
  assertEquals((await call(a, 'POST', '/evaluations', Array.from({ length: 100 }, failed))).body, { upserted: 100 })
})

Deno.test('evaluations and profile parameters are validated strictly', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/traces', { notice_version: 3 })
  const row = evaluation()
  const refused = [
    row, [], [row, row], [row, { ...evaluation(), prompt: 'hello' }], [{ ...row, user_id: crypto.randomUUID() }],
    [{ ...row, id: 'bad' }], [{ ...row, session_id: crypto.randomUUID() }], [{ ...row, occurred_at: 'today' }],
    [{ ...row, occurred_at: '2026-02-30T00:00:00Z' }], [{ ...row, occurred_at: '2026-01-01T00:00:00+19:00' }],
    [{ ...row, category: 'a/b' }], [{ ...row, subcategory: 'sql' }], [{ ...row, constructor: 'unknown' }],
    [{ ...row, harness: 'cursor' }], [{ ...row, model: null }], [{ ...row, effort: 'very high' }],
    [{ ...row, input_tokens: 1200 }], [{ ...row, output_tokens: 300 }], [{ ...row, cost_usd: '1' }],
    [{ ...row, cost_usd: -1 }], [{ ...row, cost_usd: 0.00001 }], [{ ...row, cost_usd: 1_000_000 }],
    [{ ...row, verdict: 'ok' }], [{ ...row, verdict: 'fail' }], [{ ...row, failure: 'other' }],
    [{ ...row, verdict: 'fail', failure: 'custom' }],
  ]
  for (const body of refused) assertEquals((await call(a, 'POST', '/evaluations', body)).status, 400, JSON.stringify(body))
  for (const query of ['days=0', 'days=-1', 'days=1.5', 'days=2147483648', 'days=1&days=2', 'since=1']) {
    assertEquals((await call(a, 'GET', `/routing-profile?${query}`)).status, 400, query)
  }
  const rows = Array.from({ length: 100 }, () => ({ ...evaluation(), cost_usd: 999999.9999, effort: null }))
  assertEquals((await call(a, 'POST', '/evaluations', [...rows, row])).status, 400)
  assertEquals((await call(a, 'GET', '/export')).body.evaluations, [])
  assertEquals((await call(a, 'POST', '/evaluations', rows)).body, { upserted: 100 })
})

Deno.test('memories sync by revision and detect conflicts', async () => {
  const a = await signIn()
  const b = await signIn()
  const id = crypto.randomUUID()
  const lesson = { kind: 'lesson', name: 'release.md', instruction: 'Bump the plugin version.', deleted: false }

  assertEquals((await call(a, 'GET', '/memories')).status, 403)
  assertEquals((await call(a, 'PUT', '/consents/memory', { notice_version: 1 })).status, 200)
  const made = await call(a, 'PUT', `/memories/${id}`, lesson)
  assertEquals(made.status, 200)
  const first = made.body.memory.revision
  assertEquals(Object.keys(made.body.memory).sort(), ['deleted_at', 'id', 'instruction', 'kind', 'name', 'revision', 'updated_at'])
  const other = crypto.randomUUID()
  const duplicate = await call(a, 'PUT', `/memories/${other}`, lesson)
  assertEquals([duplicate.status, duplicate.body.error], [409, 'name_conflict'])
  assertEquals((await call(a, 'PUT', `/memories/${id}`, lesson)).status, 409)

  const updated = await call(a, 'PUT', `/memories/${id}`, { ...lesson, base_revision: first, name: 'new.md' })
  assertEquals(updated.status, 200)
  assert(updated.body.memory.revision > first)
  const stale = await call(a, 'PUT', `/memories/${id}`, { ...lesson, base_revision: first })
  assertEquals([stale.status, stale.body.memory.name], [409, 'new.md'])

  const removed = await call(a, 'PUT', `/memories/${id}`, { ...lesson, base_revision: updated.body.memory.revision, deleted: true })
  assert(removed.body.memory.deleted_at !== null)
  assertEquals((await call(a, 'GET', `/memories?after=${first}`)).body.memories.length, 1)
  assertEquals((await call(a, 'GET', `/memories?after=${removed.body.memory.revision}`)).body.memories.length, 0)
  assertEquals((await call(a, 'PUT', `/memories/${other}`, lesson)).status, 200)
  assertEquals((await call(a, 'GET', '/memories?since=0')).status, 400)
  assertEquals((await call(a, 'GET', '/memories?after=0&after=1')).status, 400)
  assertEquals((await call(a, 'PUT', `/memories/${id}`, { ...lesson, path: '/home' })).status, 400)

  await call(b, 'PUT', '/consents/memory', { notice_version: 1 })
  assertEquals((await call(b, 'GET', '/memories')).body.memories, [])
  assertEquals((await call(b, 'PUT', `/memories/${id}`, { ...lesson, base_revision: first })).status, 404)
})

Deno.test('memory names and instructions have strict bounds and legacy fields are refused', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/memory', { notice_version: 1 })
  const path = `/memories/${crypto.randomUUID()}`
  const valid = { name: 'a'.repeat(200), kind: 'preference', instruction: 'b'.repeat(2000), deleted: false }
  for (const invalid of [
    { name: '' }, { name: 'a'.repeat(201) }, { name: '../a.md' }, { name: 'dir\\a.md' }, { name: '..' },
    { instruction: '' }, { instruction: 'b'.repeat(2001) }, { deleted: true }, { kind: 'user' },
    { trigger: 'always' }, { scope: 'global' }, { support_count: 2 }, { source_session_id: null },
  ]) assertEquals((await call(a, 'PUT', path, { ...valid, ...invalid })).status, 400, JSON.stringify(invalid))
  assertEquals((await call(a, 'PUT', path, valid)).status, 200)
})

Deno.test('deleting the account removes every row', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/consents/traces', { notice_version: 3 })
  await call(a, 'PUT', '/consents/memory', { notice_version: 1 })
  assertEquals((await call(a, 'POST', '/evaluations', [evaluation()])).status, 200)
  assertEquals((await call(a, 'PUT', `/memories/${crypto.randomUUID()}`, { kind: 'preference', name: 'prefs.md', instruction: 'Keep diffs small.', deleted: false })).status, 200)

  assertEquals((await call(a, 'DELETE', '/account')).status, 204)
  assertEquals((await call(a, 'GET', '/export')).body, { consents: [], evaluations: [], memories: [] })
})
