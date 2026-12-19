// Fern's own account: Google sign-in through Supabase with PKCE, the session in Fern's config dir, and the two
// consent choices. Fern never reads a harness's or Google's credentials. It only asks each harness CLI whether it
// is signed in.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { NOTICE_VERSION, type Arrival } from './callback'
import { ensureDaemon } from './daemon'
import { loginEnv } from './harness'
import { CHOICES } from './pages'
import { GARDEN_URL, configDir } from './paths'
import { accent, bold, dim, off, ok, spin, warn } from './style'

export { CHOICES, NOTICE_VERSION }

// The publishable key is public by design. Row level security and the API's own checks guard the data.
export type Supabase = { url: string; key: string }
export const SUPABASE: Supabase = { url: 'https://wslkrrkrytprygitaksv.supabase.co', key: 'sb_publishable_J2JvEhSMklJlMFRN8euUZA_L9DWzOuv' }
export const PURPOSES = ['memory', 'traces'] as const
export type Purpose = (typeof PURPOSES)[number]

export type Consent = { notice_version: number } & Record<Purpose, boolean>
export type AuthSession = { access_token: string; refresh_token: string; expires_at: number; user_id: string; email: string; consent?: Consent }

const SIGN_IN_MS = 5 * 60_000
const EARLY_S = 60

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

export function challengeFor(verifier: string) {
  return base64url(createHash('sha256').update(verifier).digest())
}

export function pkcePair() {
  const verifier = base64url(randomBytes(32))
  return { verifier, challenge: challengeFor(verifier) }
}

export const newState = () => base64url(randomBytes(32))

// The state rides in redirect_to. Supabase keeps it and adds the code beside it.
export function authorizeUrl(challenge: string, state: string, garden = GARDEN_URL, sb = SUPABASE) {
  const redirect = `${garden}/auth/callback?state=${state}`
  const query = new URLSearchParams({ provider: 'google', redirect_to: redirect, code_challenge: challenge, code_challenge_method: 's256' })
  return `${sb.url}/auth/v1/authorize?${query}`
}

export const sessionPath = () => join(configDir(), 'session.json')

export function loadSession(): AuthSession | null {
  const path = sessionPath()
  if (!existsSync(path)) return null
  try {
    const s = JSON.parse(readFileSync(path, 'utf8')) as AuthSession
    for (const key of ['access_token', 'refresh_token', 'user_id', 'email'] as const) if (typeof s[key] !== 'string') throw new Error(`${key} is missing`)
    if (!Number.isFinite(s.expires_at)) throw new Error('expires_at is missing')
    return s
  } catch (error) {
    throw new Error(`fern: ${path} is not a valid session (${(error as Error).message}). Run fern logout, then fern login.`)
  }
}

export function saveSession(session: AuthSession) {
  mkdirSync(configDir(), { recursive: true })
  const path = sessionPath()
  writeFileSync(`${path}.tmp`, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

// Supabase rotates the refresh token on every use and revokes the whole session when a spent one comes back, so
// only one process may refresh at a time. Whoever holds the lock rereads the file first, in case another just did.
async function withSessionLock<T>(work: () => Promise<T>): Promise<T> {
  const lock = `${sessionPath()}.lock`
  mkdirSync(configDir(), { recursive: true })
  for (let waited = 0; ; waited += 100) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const current = statSync(lock, { throwIfNoEntry: false })
      if (!current) continue
      if (Date.now() - current.mtimeMs > 30_000) {
        try { rmdirSync(lock) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      } else if (waited > 15_000) throw new Error(`fern: another Fern process is holding ${lock}.`)
      await Bun.sleep(100)
    }
  }
  try {
    return await work()
  } finally {
    try { rmdirSync(lock) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

// Refreshes the saved session when it expires within `within` seconds. Null means the sign-in has ended.
export function renewSession(within = EARLY_S, now = Date.now, sb = SUPABASE): Promise<AuthSession | null> {
  return withSessionLock(async () => {
    const session = loadSession()
    if (session === null || session.expires_at - within > now() / 1000) return session
    const renewed = await refresh(session, sb)
    if (renewed === null) rmSync(sessionPath())
    else if (renewed !== session) saveSession(renewed)
    return renewed
  })
}

export function logout() {
  const path = sessionPath()
  if (!existsSync(path)) return console.log('Not signed in.')
  rmSync(path)
  console.log('Signed out. Run fern login to sign in again.')
}

type TokenReply = { access_token: string; refresh_token: string; expires_at: number; user: { id: string; email?: string } }

function fromReply(reply: TokenReply, consent?: Consent): AuthSession {
  return { access_token: reply.access_token, refresh_token: reply.refresh_token, expires_at: reply.expires_at, user_id: reply.user.id, email: reply.user.email ?? '', ...(consent ? { consent } : {}) }
}

function token(grant: 'pkce' | 'refresh_token', body: object, sb: Supabase) {
  return fetch(`${sb.url}/auth/v1/token?grant_type=${grant}`, {
    method: 'POST',
    headers: { apikey: sb.key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
  })
}

export async function exchange(code: string, verifier: string, sb = SUPABASE): Promise<AuthSession> {
  const res = await token('pkce', { auth_code: code, code_verifier: verifier }, sb)
  if (!res.ok) throw new Error(`fern: sign-in was refused (${res.status}): ${await res.text()}`)
  return fromReply(await res.json() as TokenReply)
}

// A refused refresh means signing in again. Offline the saved session is kept as it is, since nothing runs
// that needs the server. Any other failure is thrown.
export async function refresh(session: AuthSession, sb = SUPABASE): Promise<AuthSession | null> {
  const res = await token('refresh_token', { refresh_token: session.refresh_token }, sb).catch(() => undefined)
  if (res === undefined) return session
  if (res.status >= 400 && res.status < 500) return null
  if (!res.ok) throw new Error(`fern: could not refresh the sign-in (${res.status}): ${await res.text()}`)
  return fromReply(await res.json() as TokenReply, session.consent)
}

// Turning a purpose on grants it under this notice. Turning it off revokes it, and 404 means it was never on. The
// API reads the user's token alone, so the project key is not sent.
export async function recordConsent(session: AuthSession, purpose: Purpose, on: boolean, sb = SUPABASE) {
  const res = await fetch(`${sb.url}/functions/v1/api/v1/consents/${purpose}`, {
    method: on ? 'PUT' : 'DELETE',
    headers: { authorization: `Bearer ${session.access_token}`, ...(on ? { 'content-type': 'application/json' } : {}) },
    body: on ? JSON.stringify({ notice_version: NOTICE_VERSION }) : undefined,
    redirect: 'error',
  })
  if (res.ok || (!on && res.status === 404)) return
  throw new Error(`fern: could not record your ${purpose} choice (${res.status}): ${await res.text()}`)
}

export type Ask = (question: string) => Promise<boolean>

export const askYesNo: Ask = async question => {
  if (!process.stdin.isTTY) throw new Error('fern: Fern needs an answer from an interactive terminal. Run fern login in one.')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await rl.question(`  ${accent('›')} ${bold(question)} ${dim('(y/N)')} `)).trim().toLowerCase()
  rl.close()
  if (answer === 'y' || answer === 'yes') return true
  if (answer === '' || answer === 'n' || answer === 'no') return false
  throw new Error('fern: answer y or n.')
}

export function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
  const out = Bun.spawnSync(cmd, { stdout: 'ignore', stderr: 'pipe' })
  if (out.exitCode !== 0) throw new Error(`fern: could not open your browser to sign in: ${out.stderr.toString().trim()}`)
}

export type GateOpts = { sb?: Supabase; garden?: string; open?: (url: string) => void; now?: () => number }

async function signIn({ sb = SUPABASE, garden = GARDEN_URL, open = openBrowser }: GateOpts): Promise<AuthSession> {
  const reach = await fetch(`${sb.url}/auth/v1/settings`, { headers: { apikey: sb.key }, signal: AbortSignal.timeout(10_000) }).catch((error: Error) => {
    throw new Error(`fern: cannot reach Fern's sign-in server at ${sb.url}. The first launch needs a network connection. (${error.message})`)
  })
  if (!reach.ok) throw new Error(`fern: Fern's sign-in server answered ${reach.status}. Try again shortly.`)
  await ensureDaemon({ url: garden })
  const { verifier, challenge } = pkcePair()
  const state = newState()
  const wait = await fetch(`${garden}/auth/wait?state=${state}`, { redirect: 'error', signal: AbortSignal.timeout(SIGN_IN_MS) })
  if (wait.status === 404) throw new Error('fern: the running garden daemon is older than this Fern and cannot take a sign-in. Run fern stop once its workers finish, then fern login.')
  if (!wait.ok) throw new Error(`fern: the garden daemon refused the sign-in (${wait.status}): ${await wait.text()}`)
  if (wait.headers.get('x-fern-notice') !== String(NOTICE_VERSION)) {
    await wait.body?.cancel()
    throw new Error('fern: the running garden daemon has a different consent notice. Restart it once its workers finish, then run fern login.')
  }
  const url = authorizeUrl(challenge, state, garden, sb)
  console.log(`\n  ${bold(accent('fern'))} ${dim('sign in')}\n`)
  console.log('  Sign in with your Google account. Your browser is opening.')
  console.log(`  If it does not, open this link:\n  ${dim(url)}\n`)
  open(url)
  const session = await spin(
    'Waiting for sign-in in your browser…',
    async () => {
      const text = await wait.text().catch(() => {
        throw new Error('fern: no sign-in arrived within 5 minutes. Run fern login to try again.')
      })
      if (text.trim() === '') throw new Error('fern: the garden daemon stopped during sign-in. Run fern login to try again.')
      const arrival = JSON.parse(text.trim()) as Arrival
      if ('error' in arrival) throw new Error(`fern: Google sign-in did not finish: ${arrival.error}`)
      if (typeof arrival.consent?.memory !== 'boolean' || typeof arrival.consent?.traces !== 'boolean') {
        throw new Error('fern: the running garden daemon is older than this Fern and cannot record your choices. Run fern stop once its workers finish, then fern login.')
      }
      const exchanged = await exchange(arrival.code, verifier, sb)
      await recordConsent(exchanged, 'memory', arrival.consent.memory, sb)
      await recordConsent(exchanged, 'traces', arrival.consent.traces, sb)
      const next: AuthSession = { ...exchanged, consent: { notice_version: NOTICE_VERSION, memory: arrival.consent.memory, traces: arrival.consent.traces } }
      saveSession(next)
      return next
    },
    signedInLine,
  )
  console.log(consentSummary(session.consent!))
  return session
}

const signedInLine = (session: AuthSession) => `${ok()} Signed in as ${bold(session.email)}`

export function consentSummary(consent: Record<Purpose, boolean>) {
  const one = ({ purpose, name }: (typeof CHOICES)[number]) => `${consent[purpose] ? ok() : off()} ${name} ${consent[purpose] ? 'on' : 'off'}`
  return `  ${CHOICES.map(one).join('   ')}\n  ${dim('Change either later: run fern logout, then fern login.')}\n`
}

// The gate before any harness runs. A valid saved session passes without touching the network. An expired one
// is refreshed, and offline it is kept as it is. A stale notice version signs in again through the browser.
// `fresh` is true when this call signed in.
export async function signedIn(opts: GateOpts = {}): Promise<{ session: AuthSession; fresh: boolean }> {
  const now = opts.now ?? Date.now
  let session = loadSession()
  let fresh = false
  let staleNotice = false
  if (session !== null && session.consent?.notice_version !== NOTICE_VERSION) {
    staleNotice = true
    session = null
  }
  if (session !== null && session.expires_at - EARLY_S <= now() / 1000) {
    session = await renewSession(EARLY_S, now, opts.sb)
    if (session === null) console.log('Your Fern sign-in has ended.')
  }
  if (session === null) {
    if (!process.stdin.isTTY && opts.open === undefined) {
      throw new Error(
        staleNotice
          ? 'fern: Fern has updated its data choices. Run fern login in an interactive terminal to review them in your browser.'
          : 'fern: sign in first. Run fern login in an interactive terminal.',
      )
    }
    if (staleNotice) console.log('Fern has updated its data choices. Sign in again in your browser to review them.')
    session = await signIn(opts)
    fresh = true
  }
  return { session, fresh }
}

export async function pullAccountMemories(garden = GARDEN_URL, cwd = process.cwd()) {
  try {
    await ensureDaemon({ url: garden })
    await fetch(`${garden}/sync/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    // Offline or an older daemon should not stop sign-in.
  }
}

export async function login(opts: GateOpts = {}) {
  const { session, fresh } = await signedIn(opts)
  if (!fresh) console.log(`\n  ${signedInLine(session)}`)
  if (session.consent?.memory) await pullAccountMemories(opts.garden ?? GARDEN_URL)
  await harnessLogins()
}

export const INSTALL = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  agy: 'brew install --cask antigravity-cli',
} as const
export const STATUS = {
  claude: ['auth', 'status', '--json'],
  codex: ['login', 'status'],
  agy: ['login', '--status'],
}

const LOGIN = { claude: ['auth', 'login'], codex: ['login'], agy: ['login'] } as const
type Harness = keyof typeof INSTALL
const NAME_WIDTH = Math.max(...Object.keys(INSTALL).map(name => name.length))

export type Account = { who: string; plan?: string }

// "max_20x" reads "Max 20x".
export function planLabel(tier: string) {
  const words = tier.replaceAll('_', ' ')
  return words[0]!.toUpperCase() + words.slice(1)
}

// What each status command prints (Codex on stderr). Codex names only the kind of login, not the account.
export function parseAccount(name: Harness, out: string): Account | null {
  if (name === 'claude') {
    const status = JSON.parse(out) as { loggedIn?: boolean; email?: string; planTier?: string; subscriptionType?: string }
    if (status.loggedIn !== true) return null
    const tier = status.planTier ?? status.subscriptionType
    return { who: status.email ?? 'signed in', ...(tier ? { plan: planLabel(tier) } : {}) }
  }
  if (name === 'agy') return { who: /Signed in as (\S+)/.exec(out)?.[1] ?? 'signed in' }
  const kind = /Logged in using (.+)/.exec(out)?.[1]
  return { who: kind ? `via ${kind}` : 'signed in' }
}

export function harnessRow(name: Harness, state: Account | 'out' | 'missing') {
  const label = name.padEnd(NAME_WIDTH)
  if (state === 'missing') return `  ${dim('–')} ${dim(label)}  ${dim(`not installed · ${INSTALL[name]}`)}`
  if (state === 'out') return `  ${warn()} ${bold(label)}  not signed in`
  return `  ${ok()} ${bold(label)}  ${state.who}${state.plan ? dim(` · ${state.plan}`) : ''}`
}

// Each harness's own status command, on the default account.
export async function accountOf(name: Harness, exe: string) {
  const proc = Bun.spawn([exe, ...STATUS[name]], { env: loginEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return code === 0 ? parseAccount(name, out + err) : null
}

export async function harnessLogins(ask: Ask = askYesNo) {
  const found = await Promise.all(
    (Object.keys(INSTALL) as Harness[]).map(async name => {
      const exe = Bun.which(name)
      return { name, exe, state: exe === null ? ('missing' as const) : ((await accountOf(name, exe)) ?? ('out' as const)) }
    }),
  )
  console.log(`\n  ${bold('Harnesses')}`)
  for (const { name, exe, state } of found) {
    console.log(harnessRow(name, state))
    if (exe === null || state !== 'out' || !(await ask(`Sign in to ${name}?`))) continue
    const code = await Bun.spawn([exe, ...LOGIN[name]], { env: loginEnv(), stdio: ['inherit', 'inherit', 'inherit'] }).exited
    if (code !== 0) throw new Error(`fern: ${name} login exited with ${code}.`)
    console.log(harnessRow(name, (await accountOf(name, exe)) ?? 'out'))
  }
  console.log()
}
