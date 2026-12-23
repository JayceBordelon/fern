// Runs against the local stack with the api function served. See server/README.md.
import { assert, assertEquals } from 'jsr:@std/assert@^1'
import pg from 'npm:pg@^8'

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

async function send(token: string, method: string, path: string, headers: Record<string, string>, body?: BodyInit) {
  const res = await fetch(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers }, body })
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text) }
}

function call(token: string, method: string, path: string, body?: unknown) {
  return body === undefined
    ? send(token, method, path, {})
    : send(token, method, path, { 'content-type': 'application/json' }, JSON.stringify(body))
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64)
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function gzip(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  return toBase64(new Uint8Array(await new Response(stream).arrayBuffer()))
}

async function gunzip(b64: string): Promise<string> {
  const stream = new Blob([fromBase64(b64)]).stream().pipeThrough(new DecompressionStream('gzip'))
  return await new Response(stream).text()
}

// Sets who may add failures. It changes only the local stack.
async function shareInsert(condition: string) {
  const db = new pg.Client(env('DB_URL'))
  await db.connect()
  await db.query(`alter policy share_insert on fern.failures with check (${condition})`)
  await db.end()
}

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

Deno.test('requests without a user token are refused', async () => {
  for (const path of ['/preferences', '/failures', '/export']) {
    const res = await fetch(`${BASE}${path}`)
    assertEquals(res.status, 401, path)
    await res.body?.cancel()
  }
})

Deno.test('removed routes return 404', async () => {
  const token = await signIn()
  const removed: Array<[string, string, unknown?]> = [
    ['POST', '/evaluations', []],
    ['GET', '/routing-profile'],
    ['GET', '/memories'],
    ['PUT', `/memories/${crypto.randomUUID()}`, {}],
    ['PUT', '/consents/traces', { notice_version: 3 }],
    ['DELETE', '/consents/traces'],
    ['PUT', '/consents/memory', { notice_version: 1 }],
    ['DELETE', '/consents/memory'],
  ]
  for (const [method, path, body] of removed) {
    assertEquals((await call(token, method, path, body)).status, 404, `${method} ${path}`)
  }
})

Deno.test('a body that is not plain JSON of a few KiB is refused', async () => {
  const token = await signIn()
  const json = 'application/json'
  const document = { version: 2, share_failures: false }
  // Valid JSON once a decoder replaces the odd byte, so only a strict one refuses it.
  const latin1 = Uint8Array.from('{"version":2,"harness":"claude","model":"\xe9","share_failures":false}', (c) => c.charCodeAt(0))
  const refused: Array<[string, Record<string, string>, BodyInit, number, string]> = [
    ['another content type', { 'content-type': 'text/plain' }, JSON.stringify(document), 415, 'json_required'],
    ['a compressed body', { 'content-type': json, 'content-encoding': 'gzip' }, fromBase64(await gzip(JSON.stringify(document))), 415, 'encoding_not_accepted'],
    ['broken JSON', { 'content-type': json }, '{"version":2', 400, 'invalid'],
    ['bytes that are not UTF-8', { 'content-type': json }, latin1, 400, 'invalid'],
    ['more than 16 KiB', { 'content-type': json }, JSON.stringify({ ...document, extra: 'x'.repeat(16 * 1024) }), 413, 'too_large'],
  ]
  for (const [name, headers, body, status, error] of refused) {
    const res = await send(token, 'PUT', '/preferences', headers, body)
    assertEquals([res.status, res.body?.error], [status, error], name)
  }
})

Deno.test('a parameter that a route does not know stops it before it changes anything', async () => {
  const token = await signIn()
  const document = { version: 2, share_failures: false }
  await call(token, 'PUT', '/preferences', document)
  const requests: Array<[string, string, unknown?]> = [
    ['GET', '/preferences'],
    ['PUT', '/preferences', { version: 2, share_failures: true }],
    ['POST', '/failures', { occurred_at: new Date().toISOString(), output: 'H4sI' }],
    ['DELETE', '/account'],
  ]
  for (const [method, path, body] of requests) {
    const res = await call(token, method, `${path}?dry_run=1`, body)
    assertEquals([res.status, res.body?.detail], [400, 'dry_run: unknown parameter'], `${method} ${path}`)
  }
  assertEquals((await call(token, 'GET', '/preferences')).body.document, document)
})

// Every constraint has its test in supabase/tests. One of each kind shows here how the API answers.
Deno.test('preferences round-trip per user, and one that Postgres refuses is not stored', async () => {
  const a = await signIn()
  const b = await signIn()

  const refused: Array<[string, unknown, string]> = [
    ['a constraint', { version: 1, share_failures: false }, 'preferences_document_shape'],
    ['a character Postgres cannot store', { version: 2, harness: 'claude', model: '\0', share_failures: false }, 'invalid input'],
  ]
  for (const [name, body, detail] of refused) {
    const res = await call(a, 'PUT', '/preferences', body)
    assertEquals([res.status, res.body], [400, { error: 'invalid', detail }], name)
  }
  assertEquals((await call(a, 'GET', '/preferences')).status, 404)

  const firstDoc = { version: 2, harness: 'claude', model: 'claude-opus-5-5', share_failures: false }
  const saved = await call(a, 'PUT', '/preferences', firstDoc)
  assertEquals(saved.status, 200)
  assertEquals(saved.body.document, firstDoc)
  assert(typeof saved.body.updated_at === 'string')
  assert(!('user_id' in saved.body))

  const fetched = await call(a, 'GET', '/preferences')
  assertEquals(fetched.status, 200)
  assertEquals(fetched.body, saved.body)
  assertEquals((await call(b, 'GET', '/preferences')).status, 404)

  const secondDoc = { version: 2, harness: null, model: null, share_failures: true }
  const updated = await call(a, 'PUT', '/preferences', secondDoc)
  assertEquals(updated.status, 200)
  assertEquals(updated.body.document, secondDoc)
  assert(Date.parse(updated.body.updated_at) >= Date.parse(saved.body.updated_at))
})

Deno.test('this release refuses every failure, also with share_failures on', async () => {
  const a = await signIn()
  const failure = { occurred_at: new Date().toISOString(), output: 'H4sI' }
  for (const share_failures of [false, true]) {
    await call(a, 'PUT', '/preferences', { version: 2, share_failures })
    for (const body of [failure, [failure, failure]]) {
      const res = await call(a, 'POST', '/failures', body)
      assertEquals([res.status, res.body.error], [403, 'sharing_disabled'])
    }
  }
  assertEquals((await call(a, 'GET', '/failures')).body, { failures: [] })
})

// The tests below cover what waits for the next version, so they open the policy. The last one closes it.
Deno.test('failures require share_failures, support single and batch writes, filter by since and omit bytes on GET', async () => {
  await shareInsert(`user_id = (select auth.uid()) and (select exists (select 1 from fern.preferences p
    where p.user_id = (select auth.uid()) and p.document->>'share_failures' = 'true'))`)
  const a = await signIn()
  const b = await signIn()
  const promptB64 = await gzip('Implement the parser for preferences and failures.')
  const highEntropy = crypto.getRandomValues(new Uint8Array(180))
  const outputB64 = toBase64(highEntropy)
  assert(outputB64.length > 200, 'base64 fixture must span multiple 76-char lines')

  const tOld = new Date(Date.now() - 3 * 3600_000).toISOString()
  const tMid = new Date(Date.now() - 2 * 3600_000).toISOString()
  const tNew = new Date(Date.now() - 1 * 3600_000).toISOString()

  const repoFailure = {
    id: crypto.randomUUID(),
    occurred_at: tOld,
    harness: 'claude',
    harness_version: '2.1.352',
    model: 'claude-opus-5-5',
    effort: 'high',
    role: 'implementer',
    size: 'medium',
    task: 'Implement the parser',
    task_type: 'implement',
    quota_reset_at: tMid,
    prompt: promptB64,
    doing: ['read files', 'edit migration'],
    blame: 'worker',
    detected_by: 'follow_up',
    kind: 'incomplete',
    explanation: 'forgot the index',
    repo: 'org/fern',
    base_sha: SHA_A,
    head_sha: SHA_B,
  }
  const outputFailure = {
    id: crypto.randomUUID(),
    occurred_at: tNew,
    harness: 'codex',
    model: 'gpt-6.3-astra',
    blame: 'orchestrator',
    detected_by: 'worker_failed',
    kind: 'too_slow',
    explanation: 'timed out',
    output: outputB64,
  }

  // Blocked without preferences or with share_failures = false.
  assertEquals((await call(a, 'POST', '/failures', repoFailure)).status, 403)
  await call(a, 'PUT', '/preferences', { version: 2, harness: 'claude', model: 'claude-opus-5-5', share_failures: false })
  assertEquals((await call(a, 'POST', '/failures', repoFailure)).status, 403)

  // Enable share_failures and post single failure, then duplicate retry, then batch.
  await call(a, 'PUT', '/preferences', { version: 2, harness: 'claude', model: 'claude-opus-5-5', share_failures: true })
  const first = await call(a, 'POST', '/failures', repoFailure)
  assertEquals(first.status, 202)
  assertEquals(first.body, { accepted: 1 })

  const retry = await call(a, 'POST', '/failures', repoFailure)
  assertEquals(retry.status, 202)
  assertEquals(retry.body, { accepted: 0 })

  const midFailure = { occurred_at: tMid, blame: 'worker', detected_by: 'user', kind: 'wrong_result', output: outputB64 }
  const batch = await call(a, 'POST', '/failures', [midFailure, outputFailure])
  assertEquals(batch.status, 202)
  assertEquals(batch.body, { accepted: 2 })

  // GET /v1/failures returns newest first without prompt, output or user_id.
  const all = await call(a, 'GET', '/failures')
  assertEquals(all.status, 200)
  assertEquals(all.body.failures.length, 3)
  assertEquals(all.body.failures[0].id, outputFailure.id)
  assertEquals(all.body.failures[2].id, repoFailure.id)
  for (const row of all.body.failures) {
    assert(!('prompt' in row), 'GET /v1/failures must omit prompt')
    assert(!('output' in row), 'GET /v1/failures must omit output')
    assert(!('user_id' in row), 'GET /v1/failures must omit user_id')
  }
  assertEquals(all.body.failures[2].doing, ['read files', 'edit migration'])
  assertEquals(all.body.failures[2].repo, 'org/fern')
  assertEquals(all.body.failures[2].base_sha, SHA_A)
  assertEquals(all.body.failures[2].head_sha, SHA_B)

  // GET /v1/failures?since=ISO filters inclusively and validates query params.
  const since = await call(a, 'GET', `/failures?since=${encodeURIComponent(tMid)}`)
  assertEquals(since.status, 200)
  assertEquals(since.body.failures.length, 2)
  assertEquals(since.body.failures[0].id, outputFailure.id)
  assertEquals((await call(a, 'GET', '/failures?since=yesterday')).status, 400)
  assertEquals((await call(a, 'GET', '/failures?other=1')).status, 400)

  // Another user sees nothing and cannot probe or overwrite user A's failure id.
  assertEquals((await call(b, 'GET', '/failures')).body, { failures: [] })
  assertEquals((await call(b, 'POST', '/failures', outputFailure)).status, 403)
  await call(b, 'PUT', '/preferences', { version: 2, share_failures: true })
  assertEquals((await call(b, 'POST', '/failures', outputFailure)).body, { accepted: 0 })
  assertEquals((await call(b, 'GET', '/failures')).body, { failures: [] })

  // Disabling share_failures stops new writes while keeping reads and exports working.
  await call(a, 'PUT', '/preferences', { version: 2, harness: 'claude', model: 'claude-opus-5-5', share_failures: false })
  assertEquals((await call(a, 'POST', '/failures', outputFailure)).status, 403)
  assertEquals((await call(a, 'GET', '/failures')).body.failures.length, 3)

  // Export includes preferences and full failures with single-line base64 bytea.
  const exp = await call(a, 'GET', '/export')
  assertEquals(exp.status, 200)
  assertEquals(Object.keys(exp.body).sort(), ['failures', 'preferences'])
  assert(!JSON.stringify(exp.body).includes('user_id'))
  assertEquals(exp.body.preferences.document.share_failures, false)
  assertEquals(exp.body.failures.length, 3)

  const exportedOutput = exp.body.failures[0]
  assertEquals(exportedOutput.output, outputB64)
  assert(!exportedOutput.output.includes('\n'))
  assertEquals(fromBase64(exportedOutput.output), highEntropy)
  assertEquals(exportedOutput.prompt, null)

  const exportedRepo = exp.body.failures[2]
  assertEquals(exportedRepo.task, repoFailure.task)
  assertEquals(exportedRepo.task_type, repoFailure.task_type)
  assertEquals(Date.parse(exportedRepo.quota_reset_at), Date.parse(tMid))
  assertEquals(exportedRepo.prompt, promptB64)
  assertEquals(await gunzip(exportedRepo.prompt), 'Implement the parser for preferences and failures.')
  assertEquals(exportedRepo.output, null)

  // Paginated export and invalid page param.
  assertEquals((await call(a, 'GET', '/export?page=1')).body, exp.body)
  assertEquals((await call(a, 'GET', '/export?page=0')).status, 400)
})

Deno.test('a failure is refused with the reason, and one bad failure stops its whole batch', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/preferences', { version: 2, share_failures: true })
  const now = new Date().toISOString()
  const output = 'H4sI'

  // The largest output fits. It is far over the limit of a preferences body.
  assertEquals((await call(a, 'POST', '/failures', { occurred_at: now, output: toBase64(new Uint8Array(65536)) })).status, 202)

  const refused: Array<[string, unknown, string]> = [
    ['a constraint', { occurred_at: now }, 'failures_repo_or_output'],
    ['a size', { occurred_at: now, output: toBase64(new Uint8Array(65537)) }, 'failures_output_size'],
    ['a value Postgres cannot read', { occurred_at: now, id: 'not-a-uuid', output }, 'invalid input'],
    ['a field the API does not know', { occurred_at: now, user_id: crypto.randomUUID(), output }, 'failure.user_id: unknown field'],
    ['a batch with one bad failure', [{ occurred_at: now, output }, { occurred_at: now, blame: 'invalid', output }], 'failures_blame_check'],
  ]
  for (const [name, body, detail] of refused) {
    const res = await call(a, 'POST', '/failures', body)
    assertEquals([res.status, res.body], [400, { error: 'invalid', detail }], name)
  }
  assertEquals((await call(a, 'GET', '/failures')).body.failures.length, 1)
})

Deno.test('the export hands out 100 failures per page, and preferences only with the first', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/preferences', { version: 2, share_failures: true })
  const failure = { occurred_at: new Date().toISOString(), output: 'H4sI' }
  assertEquals((await call(a, 'POST', '/failures', Array(100).fill(failure))).body, { accepted: 100 })
  assertEquals((await call(a, 'POST', '/failures', failure)).body, { accepted: 1 })

  const pages = [1, 2, 3].map((page) => call(a, 'GET', `/export?page=${page}`))
  const got = (await Promise.all(pages)).map(({ body }) => [body.preferences !== null, body.failures.length])
  assertEquals(got, [[true, 100], [false, 1], [false, 0]])
})

Deno.test('posting failures purges entries older than 180 days', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/preferences', { version: 2, share_failures: true })
  const oldAt = new Date(Date.now() - 181 * 86_400_000).toISOString()
  const recentAt = new Date().toISOString()
  const out = toBase64(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]))
  const oldId = crypto.randomUUID()
  const recentId = crypto.randomUUID()

  assertEquals((await call(a, 'POST', '/failures', [
    { id: oldId, occurred_at: oldAt, output: out },
    { id: recentId, occurred_at: recentAt, output: out },
  ])).status, 202)

  const rows = (await call(a, 'GET', '/failures')).body.failures
  assertEquals(rows.length, 1)
  assertEquals(rows[0].id, recentId)
})

Deno.test('deleting the account removes preferences and failures', async () => {
  const a = await signIn()
  await call(a, 'PUT', '/preferences', { version: 2, harness: 'claude', model: 'claude-opus-5-5', share_failures: true })
  assertEquals((await call(a, 'POST', '/failures', {
    occurred_at: new Date().toISOString(),
    output: toBase64(new Uint8Array([0x1f, 0x8b, 0x08, 0x00])),
  })).status, 202)

  assertEquals((await call(a, 'DELETE', '/account')).status, 204)
  assertEquals((await call(a, 'GET', '/export')).body, { preferences: null, failures: [] })
  assertEquals((await call(a, 'GET', '/preferences')).status, 404)
  await shareInsert('false')
})
