import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AuthSession, Supabase } from '../account'
import { INSTALL, NOTICE_VERSION, authorizeUrl, challengeFor, consentNotice, consentSummary, exchange, harnessRow, loadSession, parseAccount, pkcePair, planLabel, recordConsent, refresh, saveSession, sessionPath, signedIn } from '../account'
import { Callbacks } from '../callback'
import { HOST } from '../paths'

let home: string
const was = process.env.FERN_HOME
const quiet = spyOn(console, 'log').mockImplementation(() => {})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-account-'))
  process.env.FERN_HOME = home
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (was === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = was
  quiet.mockClear()
})

type Seen = { method: string; path: string; query: string; headers: Headers; body: unknown }

// Stands in for Supabase Auth, the hosted API and the garden daemon's sign-in routes. Never the real project.
function stub(answer: (seen: Seen) => Response | undefined = () => undefined) {
  const seen: Seen[] = []
  const callbacks = new Callbacks()
  const server = Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: async req => {
      const url = new URL(req.url)
      if (url.pathname === '/health') return Response.json({ fern: 'test', viewers: 0 })
      if (url.pathname === '/auth/wait') return callbacks.wait(url.searchParams.get('state') ?? '')
      if (url.pathname === '/auth/callback') return callbacks.arrive(url)
      const text = await req.text()
      const one = { method: req.method, path: url.pathname, query: url.search, headers: req.headers, body: text === '' ? null : JSON.parse(text) }
      seen.push(one)
      const custom = answer(one)
      if (custom) return custom
      if (url.pathname === '/auth/v1/settings') return Response.json({ external: { google: true } })
      if (url.pathname === '/auth/v1/token') return Response.json({ access_token: 'at2', refresh_token: 'rt2', expires_at: 2_000_000_000, user: { id: 'u1', email: 'gardener@example.com' } })
      if (url.pathname.startsWith('/functions/v1/api/v1/consents/')) return Response.json({ consent: {} })
      return new Response('not found', { status: 404 })
    },
  })
  const sb: Supabase = { url: server.url.origin, key: 'sb_publishable_test' }
  return { server, sb, seen, garden: server.url.origin }
}

const SESSION: AuthSession = { access_token: 'at1', refresh_token: 'rt1', expires_at: 1_000, user_id: 'u1', email: 'gardener@example.com' }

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

test('a callback with another state is refused and the waiting sign-in keeps waiting', async () => {
  const callbacks = new Callbacks()
  const state = 'a'.repeat(43)
  const waiting = callbacks.wait(state)
  expect(waiting.status).toBe(200)
  expect(callbacks.wait(state).status).toBe(409)
  expect(callbacks.wait('short').status).toBe(400)
  const wrong = callbacks.arrive(new URL(`http://x/auth/callback?state=${'b'.repeat(43)}&code=stolen`))
  expect(wrong.status).toBe(400)
  expect(await wrong.text()).toContain('does not match')
  const right = callbacks.arrive(new URL(`http://x/auth/callback?state=${state}&code=good`))
  expect(right.status).toBe(200)
  expect(JSON.parse((await waiting.text()).trim())).toEqual({ code: 'good' })
  expect(callbacks.arrive(new URL(`http://x/auth/callback?state=${state}&code=again`)).status).toBe(400)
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

test('a refresh keeps the consent, and a refused one means signing in again', async () => {
  const { server, sb, seen } = stub(one => one.body && (one.body as { refresh_token?: string }).refresh_token === 'dead' ? Response.json({ error_code: 'refresh_token_not_found' }, { status: 400 }) : undefined)
  const consent = { notice_version: NOTICE_VERSION, memory: true, traces: false }
  try {
    expect(await refresh({ ...SESSION, consent }, sb)).toMatchObject({ access_token: 'at2', refresh_token: 'rt2', consent })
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

test('yes grants a purpose under the notice and no revokes it, even if it was never on', async () => {
  const { server, sb, seen } = stub(one => one.method === 'DELETE' ? Response.json({ error: 'not_found' }, { status: 404 }) : undefined)
  try {
    await recordConsent(SESSION, 'memory', true, sb)
    await recordConsent(SESSION, 'traces', false, sb)
    expect(seen.map(one => `${one.method} ${one.path}`)).toEqual(['PUT /functions/v1/api/v1/consents/memory', 'DELETE /functions/v1/api/v1/consents/traces'])
    expect(seen[0]!.body).toEqual({ notice_version: NOTICE_VERSION })
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer at1')
  } finally {
    server.stop(true)
  }
})

test('a refused consent fails loudly', async () => {
  const { server, sb } = stub(() => Response.json({ error: 'unauthorized' }, { status: 401 }))
  try {
    await expect(recordConsent(SESSION, 'memory', true, sb)).rejects.toThrow('could not record your memory choice (401)')
  } finally {
    server.stop(true)
  }
})

test('a valid saved session with consent passes the gate without a request', async () => {
  const { server, sb, seen, garden } = stub()
  saveSession({ ...SESSION, expires_at: 2_000_000_000, consent: { notice_version: NOTICE_VERSION, memory: false, traces: false } })
  try {
    const opened: string[] = []
    const { fresh, session } = await signedIn({ sb, garden, open: url => opened.push(url), ask: async () => { throw new Error('asked') } })
    expect(fresh).toBe(false)
    expect(session.access_token).toBe('at1')
    expect(seen).toEqual([])
    expect(opened).toEqual([])
  } finally {
    server.stop(true)
  }
})

test('the first launch signs in through the browser, then records both choices', async () => {
  const { server, sb, seen, garden } = stub()
  try {
    const answers = [true, false]
    const { fresh, session } = await signedIn({
      sb,
      garden,
      open: url => {
        const back = new URL(new URL(url).searchParams.get('redirect_to')!)
        back.searchParams.set('code', 'code1')
        void fetch(back)
      },
      ask: async () => answers.shift()!,
    })
    expect(fresh).toBe(true)
    expect(session).toMatchObject({ access_token: 'at2', consent: { notice_version: NOTICE_VERSION, memory: true, traces: false } })
    expect(loadSession()).toEqual(session)
    expect(seen.map(one => `${one.method} ${one.path}`)).toEqual([
      'GET /auth/v1/settings',
      'POST /auth/v1/token',
      'PUT /functions/v1/api/v1/consents/memory',
      'DELETE /functions/v1/api/v1/consents/traces',
    ])
  } finally {
    server.stop(true)
  }
})

test('a first launch without a network fails loudly', async () => {
  const { server, sb, garden } = stub()
  server.stop(true)
  await expect(signedIn({ sb, garden, open: () => {}, ask: async () => false })).rejects.toThrow('The first launch needs a network connection')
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

test('the consent screen keeps the privacy promise and the summary says what is on', () => {
  expect(consentNotice()).toContain('Never your prompts, replies, code, files or paths.')
  expect(consentSummary({ memory: true, traces: false })).toContain('✓ Memory sync on   ○ Trace sharing off')
})
