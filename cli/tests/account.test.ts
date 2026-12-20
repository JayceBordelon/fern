import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AuthSession, Supabase } from '../account'
import { INSTALL, NOTICE_VERSION, authorizeUrl, challengeFor, consentSummary, exchange, getRemotePref, harnessRow, loadSession, parseAccount, pkcePair, planLabel, putRemotePref, refresh, renewSession, saveSession, sessionPath, signedIn } from '../account'
import { Callbacks } from '../callback'
import { PREF_VERSION, loadPref, savePref } from '../config'
import { consentPage, donePage, errorPage, htmlResponse } from '../pages'
import { HOST } from '../paths'

let home: string
const wasHome = process.env.FERN_HOME
const wasNoColor = process.env.NO_COLOR
const quiet = spyOn(console, 'log').mockImplementation(() => {})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-account-'))
  process.env.FERN_HOME = home
  process.env.NO_COLOR = '1'
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (wasHome === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = wasHome
  if (wasNoColor === undefined) delete process.env.NO_COLOR
  else process.env.NO_COLOR = wasNoColor
  quiet.mockClear()
})

type Seen = { method: string; path: string; query: string; headers: Headers; body: unknown }

// Stands in for Supabase Auth, the hosted API and the garden daemon's sign-in routes. Never the real project.
function stub(answer: (seen: Seen) => Response | undefined = () => undefined) {
  const seen: Seen[] = []
  const callbacks = new Callbacks()
  let storedPref: { document: unknown; updated_at: string } | null = null
  const server = Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: async req => {
      const url = new URL(req.url)
      if (url.pathname === '/health') return Response.json({ fern: 'test', viewers: 0 })
      if (url.pathname === '/auth/wait') return callbacks.wait(url.searchParams.get('state') ?? '')
      if (url.pathname === '/auth/callback') return callbacks.arrive(url)
      if (url.pathname === '/auth/consent' && req.method === 'POST') return callbacks.consent(req)
      const text = await req.text()
      const one = { method: req.method, path: url.pathname, query: url.search, headers: req.headers, body: text === '' ? null : JSON.parse(text) }
      seen.push(one)
      const custom = answer(one)
      if (custom) return custom
      if (url.pathname === '/auth/v1/settings') return Response.json({ external: { google: true } })
      if (url.pathname === '/auth/v1/token') return Response.json({ access_token: 'at2', refresh_token: 'rt2', expires_at: 2_000_000_000, user: { id: 'u1', email: 'gardener@example.com' } })
      if (url.pathname === '/functions/v1/api/v1/preferences') {
        if (req.method === 'GET') return storedPref ? Response.json(storedPref) : Response.json({ error: 'not_found' }, { status: 404 })
        if (req.method === 'PUT') {
          storedPref = { document: one.body, updated_at: new Date().toISOString() }
          return Response.json(storedPref)
        }
      }
      return new Response('not found', { status: 404 })
    },
  })
  const sb: Supabase = { url: server.url.origin, key: 'sb_publishable_test' }
  return { server, sb, seen, garden: server.url.origin }
}

const SESSION: AuthSession = { access_token: 'at1', refresh_token: 'rt1', expires_at: 1_000, user_id: 'u1', email: 'gardener@example.com' }

const consentReq = (body: unknown, contentType = 'application/json') =>
  new Request('http://127.0.0.1/auth/consent', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

function completeBrowser(url: string, choices: { share_failures: boolean }) {
  const back = new URL(new URL(url).searchParams.get('redirect_to')!)
  const state = back.searchParams.get('state')!
  back.searchParams.set('code', 'code1')
  void (async () => {
    await fetch(back)
    await fetch(`${back.origin}/auth/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state, ...choices }),
    })
  })()
}

test('the PKCE challenge is the S256 of the verifier, and every pair is new', () => {
  expect(challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  const a = pkcePair()
  const b = pkcePair()
  expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(a.challenge).toBe(challengeFor(a.verifier))
  expect(a.verifier).not.toBe(b.verifier)
})

test('the authorize URL asks Supabase for Google with the challenge and a loopback callback', () => {
  const url = new URL(authorizeUrl('chal', 'st', 'http://127.0.0.1:4319', { url: 'https://ref.supabase.co', key: 'k' }))
  expect(url.origin + url.pathname).toBe('https://ref.supabase.co/auth/v1/authorize')
  expect(Object.fromEntries(url.searchParams)).toEqual({
    provider: 'google',
    redirect_to: 'http://127.0.0.1:4319/auth/callback?state=st',
    code_challenge: 'chal',
    code_challenge_method: 's256',
  })
})

test('a callback withholds the code until consent is posted, and refuses bad states', async () => {
  const callbacks = new Callbacks()
  const state = 'a'.repeat(43)
  const waiting = callbacks.wait(state)
  expect(waiting.status).toBe(200)
  expect(waiting.headers.get('x-fern-notice')).toBe(String(NOTICE_VERSION))
  expect(callbacks.wait(state).status).toBe(409)
  expect(callbacks.wait('short').status).toBe(400)

  const wrong = callbacks.arrive(new URL(`http://x/auth/callback?state=${'b'.repeat(43)}&code=stolen`))
  expect(wrong.status).toBe(400)
  expect(await wrong.text()).toContain('does not match')

  // Consent before the callback has delivered a code is rejected.
  expect((await callbacks.consent(consentReq({ state, share_failures: false }))).status).toBe(400)

  const page = callbacks.arrive(new URL(`http://x/auth/callback?state=${state}&code=secretcode`))
  expect(page.status).toBe(200)
  expect(page.headers.get('cache-control')).toBe('no-store')
  const html = await page.text()
  expect(html).not.toContain('secretcode')
  expect(html).toContain(state)

  // The waiting CLI must not receive the code before consent is submitted.
  const settled = waiting.text()
  expect(await Promise.race([settled.then(() => 'done'), Bun.sleep(25).then(() => 'pending')])).toBe('pending')

  const submitted = await callbacks.consent(consentReq({ state, share_failures: true }))
  expect(submitted.status).toBe(200)
  expect(submitted.headers.get('cache-control')).toBe('no-store')
  expect(JSON.parse((await settled).trim())).toEqual({ code: 'secretcode', consent: { share_failures: true } })

  // A completed state cannot be reused.
  expect((await callbacks.consent(consentReq({ state, share_failures: false }))).status).toBe(400)
  expect(callbacks.arrive(new URL(`http://x/auth/callback?state=${state}&code=again`)).status).toBe(400)
})

test('consent POST rejects bad content types, malformed JSON, extra fields and non-booleans', async () => {
  const callbacks = new Callbacks()
  const state = 'c'.repeat(43)
  const waiting = callbacks.wait(state)
  expect(callbacks.arrive(new URL(`http://x/auth/callback?state=${state}&code=good`)).status).toBe(200)

  const bad: Request[] = [
    consentReq({ state, share_failures: false }, 'text/plain'),
    consentReq({ state, share_failures: false }, 'application/x-www-form-urlencoded'),
    consentReq('{not json'),
    consentReq('[]'),
    consentReq('null'),
    consentReq({ state, share_failures: 'true' }),
    consentReq({ state, share_failures: 1 }),
    consentReq({ state }),
    consentReq({ state, share_failures: false, extra: true }),
    consentReq({ state, memory: false, traces: false }),
    consentReq({ state: 'short', share_failures: false }),
    consentReq({ state: 'd'.repeat(43), share_failures: false }),
    consentReq(' '.repeat(1200)),
  ]
  for (const req of bad) expect((await callbacks.consent(req)).status).toBe(400)

  // Rejections leave the waiting sign-in intact for a valid submission.
  expect((await callbacks.consent(consentReq({ state, share_failures: true }))).status).toBe(200)
  expect(JSON.parse((await waiting.text()).trim())).toEqual({ code: 'good', consent: { share_failures: true } })
})

test('a Google error callback stops the waiting CLI and serves the error page', async () => {
  const callbacks = new Callbacks()
  const state = 'e'.repeat(43)
  const waiting = callbacks.wait(state)
  const res = callbacks.arrive(new URL(`http://x/auth/callback?state=${state}&error=access_denied`))
  expect(res.status).toBe(400)
  expect(await res.text()).toContain('access_denied')
  expect(JSON.parse((await waiting.text()).trim())).toEqual({ error: 'access_denied' })
})

test('sign-in pages embed live garden frames, describe the new notice and make no external requests', () => {
  const consent = consentPage('f'.repeat(43), { seed: 7 })
  const done = donePage({ share_failures: true })
  const err = errorPage('Bad <script>', 'Try & retry')

  for (const html of [consent, done, err]) {
    expect(html).not.toMatch(/https?:\/\//i)
    expect(html).not.toMatch(/<link\b/i)
    expect(html).toContain('<svg ')
    const match = /<script id="scene" type="application\/json">([\s\S]*?)<\/script>/.exec(html)
    expect(match).not.toBeNull()
    const scene = JSON.parse(match![1]!) as { p: string[]; r: unknown[][]; m: Array<[number, number[]]>; d?: Array<[number, number[]]> }
    expect(scene.p.length).toBeGreaterThan(2)
    expect(scene.r.length).toBeGreaterThan(10)
    expect(scene.m.length).toBeGreaterThan(5)
    expect(scene.m[0]![1].length).toBe(20)
  }

  const scene = JSON.parse(/<script id="scene" type="application\/json">([\s\S]*?)<\/script>/.exec(consent)![1]!) as { d?: unknown[] }
  expect(scene.d?.length).toBeGreaterThan(5)
  expect(NOTICE_VERSION).toBe(4)
  expect(consent).toContain('task prompt, the correction')
  expect(consent).toContain('compressed copy of the output and file changes')
  expect(consent).toContain('name="share_failures"')
  expect(consent).not.toMatch(/name="share_failures"[^>]*\bchecked\b/)
  expect(done).toContain("You're signed in.")
  expect(done).toContain('Return to your terminal.')
  expect(err).toContain('Bad &#60;script&#62;')
  expect(err).toContain('Try &#38; retry')
  expect(err).not.toContain('Bad <script>')

  const res = htmlResponse(consent)
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
})

test('the code is exchanged with its verifier', async () => {
  const { server, sb, seen } = stub()
  try {
    expect(await exchange('code1', 'verifier1', sb)).toEqual({ access_token: 'at2', refresh_token: 'rt2', expires_at: 2_000_000_000, user_id: 'u1', email: 'gardener@example.com' })
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/auth/v1/token', query: '?grant_type=pkce', body: { auth_code: 'code1', code_verifier: 'verifier1' } })
    expect(seen[0]!.headers.get('apikey')).toBe('sb_publishable_test')
  } finally {
    server.stop(true)
  }
})

test('a refresh keeps the notice version, and a refused one means signing in again', async () => {
  const { server, sb, seen } = stub(one => one.body && (one.body as { refresh_token?: string }).refresh_token === 'dead' ? Response.json({ error_code: 'refresh_token_not_found' }, { status: 400 }) : undefined)
  try {
    expect(await refresh({ ...SESSION, notice_version: NOTICE_VERSION }, sb)).toMatchObject({ access_token: 'at2', refresh_token: 'rt2', notice_version: NOTICE_VERSION })
    expect(seen[0]).toMatchObject({ query: '?grant_type=refresh_token', body: { refresh_token: 'rt1' } })
    expect(await refresh({ ...SESSION, refresh_token: 'dead' }, sb)).toBeNull()
  } finally {
    server.stop(true)
  }
})

test('offline, an expired session is kept as it is', async () => {
  const { server, sb } = stub()
  server.stop(true)
  expect(await refresh(SESSION, sb)).toBe(SESSION)
})

test('the session file is readable by its owner alone', () => {
  saveSession(SESSION)
  expect(statSync(sessionPath()).mode & 0o777).toBe(0o600)
  expect(loadSession()).toEqual(SESSION)
})

test('remote preferences round-trip through PUT and GET /v1/preferences', async () => {
  const { server, sb, seen } = stub()
  try {
    expect(await getRemotePref(SESSION, sb)).toBeNull()
    const doc = { version: PREF_VERSION, harness: 'claude' as const, model: 'claude-opus-5-5', share_failures: true }
    const saved = await putRemotePref(SESSION, doc, sb)
    expect(saved.document).toEqual(doc)
    expect((await getRemotePref(SESSION, sb))?.document).toEqual(doc)
    expect(seen.map(one => `${one.method} ${one.path}`)).toEqual([
      'GET /functions/v1/api/v1/preferences',
      'PUT /functions/v1/api/v1/preferences',
      'GET /functions/v1/api/v1/preferences',
    ])
    expect(seen[1]!.headers.get('authorization')).toBe('Bearer at1')
  } finally {
    server.stop(true)
  }
})

test('refused and malformed preference writes fail loudly', async () => {
  const doc = { version: PREF_VERSION, harness: null, model: null, share_failures: true }
  let status = 401
  const { server, sb } = stub(() => Response.json({ document: doc, updated_at: 'yesterday' }, { status }))
  try {
    await expect(putRemotePref(SESSION, doc, sb)).rejects.toThrow('could not save your preferences (401)')
    status = 200
    await expect(putRemotePref(SESSION, doc, sb)).rejects.toThrow('malformed preferences')
  } finally {
    server.stop(true)
  }
})

test('a valid saved session with current notice passes the gate without a request', async () => {
  const { server, sb, seen, garden } = stub()
  saveSession({ ...SESSION, expires_at: 2_000_000_000, notice_version: NOTICE_VERSION })
  try {
    const opened: string[] = []
    const { fresh, session } = await signedIn({ sb, garden, open: url => opened.push(url) })
    expect(fresh).toBe(false)
    expect(session.access_token).toBe('at1')
    expect(seen).toEqual([])
    expect(opened).toEqual([])
  } finally {
    server.stop(true)
  }
})

test('the first launch signs in through the browser, preserves remote default and saves share_failures', async () => {
  const remotePref = { version: PREF_VERSION, harness: 'codex', model: 'gpt-6.3-astra', share_failures: false }
  const { server, sb, seen, garden } = stub(one =>
    one.method === 'GET' && one.path === '/functions/v1/api/v1/preferences'
      ? Response.json({ document: remotePref, updated_at: '2026-12-19T12:00:00Z' })
      : undefined,
  )
  try {
    const { fresh, session } = await signedIn({
      sb,
      garden,
      open: url => completeBrowser(url, { share_failures: true }),
    })
    expect(fresh).toBe(true)
    expect(session).toMatchObject({ access_token: 'at2', notice_version: NOTICE_VERSION })
    expect(loadSession()).toEqual(session)
    expect(await loadPref()).toEqual({ version: PREF_VERSION, harness: 'codex', model: 'gpt-6.3-astra', share_failures: true })
    expect(seen.map(one => `${one.method} ${one.path}`)).toEqual([
      'GET /auth/v1/settings',
      'POST /auth/v1/token',
      'GET /functions/v1/api/v1/preferences',
      'PUT /functions/v1/api/v1/preferences',
    ])
    expect(seen[3]!.body).toEqual({ version: PREF_VERSION, harness: 'codex', model: 'gpt-6.3-astra', share_failures: true })
  } finally {
    server.stop(true)
  }
})

test('an older daemon cannot present a previous notice as the current one', async () => {
  const { server, sb, seen, garden } = stub()
  const wait = spyOn(Callbacks.prototype, 'wait').mockReturnValueOnce(new Response('\n'))
  try {
    const opened: string[] = []
    await expect(signedIn({ sb, garden, open: url => opened.push(url) })).rejects.toThrow('different consent notice')
    expect(opened).toEqual([])
    expect(seen.map(one => one.path)).toEqual(['/auth/v1/settings'])
  } finally {
    wait.mockRestore()
    server.stop(true)
  }
})

test('a saved session with a stale notice version signs in again through the browser', async () => {
  const { server, sb, seen, garden } = stub()
  await savePref({ version: PREF_VERSION, harness: 'claude', model: 'claude-opus-5-5', share_failures: true })
  saveSession({ ...SESSION, expires_at: 2_000_000_000, notice_version: NOTICE_VERSION - 1 })
  try {
    const opened: string[] = []
    const { fresh, session } = await signedIn({
      sb,
      garden,
      open: url => {
        opened.push(url)
        completeBrowser(url, { share_failures: false })
      },
    })
    expect(opened.length).toBe(1)
    expect(fresh).toBe(true)
    expect(session.notice_version).toBe(NOTICE_VERSION)
    expect(await loadPref()).toEqual({ version: PREF_VERSION, harness: 'claude', model: 'claude-opus-5-5', share_failures: false })
    expect(seen.map(one => `${one.method} ${one.path}`)).toEqual([
      'GET /auth/v1/settings',
      'POST /auth/v1/token',
      'GET /functions/v1/api/v1/preferences',
      'PUT /functions/v1/api/v1/preferences',
    ])
    const logged = quiet.mock.calls.map(args => args.join(' ')).join('\n')
    expect(logged).toContain('Sign in again in your browser')
  } finally {
    server.stop(true)
  }
})

test('a first launch without a network fails loudly', async () => {
  const { server, sb, garden } = stub()
  server.stop(true)
  await expect(signedIn({ sb, garden, open: () => {} })).rejects.toThrow('The first launch needs a network connection')
})

test('a plan tier reads as a plan name', () => {
  expect(planLabel('max_20x')).toBe('Max 20x')
  expect(planLabel('pro')).toBe('Pro')
})

test('each harness status reads as an account', () => {
  const claude = JSON.stringify({ loggedIn: true, email: 'gardener@example.com', subscriptionType: 'max', planTier: 'max_20x' })
  expect(parseAccount('claude', claude)).toEqual({ who: 'gardener@example.com', plan: 'Max 20x' })
  expect(parseAccount('claude', JSON.stringify({ loggedIn: true, email: 'gardener@example.com', subscriptionType: 'pro' }))).toEqual({ who: 'gardener@example.com', plan: 'Pro' })
  expect(parseAccount('claude', JSON.stringify({ loggedIn: false }))).toBeNull()
  expect(parseAccount('codex', 'Logged in using ChatGPT\n')).toEqual({ who: 'via ChatGPT' })
  expect(parseAccount('agy', 'Signed in as gardener@example.com (Google OAuth).\n')).toEqual({ who: 'gardener@example.com' })
})

test('the harness rows line up and say what to do', () => {
  expect(harnessRow('claude', { who: 'gardener@example.com', plan: 'Max 20x' })).toBe('  ✓ claude  gardener@example.com · Max 20x')
  expect(harnessRow('codex', 'out')).toBe('  ! codex   not signed in')
  expect(harnessRow('agy', 'missing')).toBe(`  – agy     not installed · ${INSTALL.agy}`)
})

test('the consent summary says what is on', () => {
  expect(consentSummary({ share_failures: true })).toContain('✓ Share failures on')
  expect(consentSummary({ share_failures: false })).toContain('○ Share failures off')
})

test('concurrent renewals refresh once and keep the file private', async () => {
  const { server, sb, seen } = stub()
  saveSession(SESSION)
  const [a, b] = await Promise.all([renewSession(60, Date.now, sb), renewSession(60, Date.now, sb)])
  expect(seen.filter(one => one.path === '/auth/v1/token')).toHaveLength(1)
  expect(a?.refresh_token).toBe('rt2')
  expect(b?.refresh_token).toBe('rt2')
  expect(statSync(sessionPath()).mode & 0o777).toBe(0o600)
  server.stop(true)
})

test('a refused refresh ends the sign-in', async () => {
  const { server, sb } = stub(seen => (seen.path === '/auth/v1/token' ? new Response('invalid', { status: 400 }) : undefined))
  saveSession(SESSION)
  expect(await renewSession(60, Date.now, sb)).toBeNull()
  expect(loadSession()).toBeNull()
  server.stop(true)
})
