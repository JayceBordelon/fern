// One app server for the daemon's lifetime while logged in. Its rolling updates are sparse and
// it runs no turns itself, so refresh the snapshot when checking logins.
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { WINDOWS, readQuotas, report } from './draw/plans'
import type { QuotaWindow } from './draw/types'
import { STATUS, parseAccount, planLabel } from './account'
import { loginEnv } from './harness'
import type { Availability } from './router'

const CHECK_MS = 5 * 60_000
const TIMEOUT_MS = 20_000
const POOLS = ['claude', 'codex', 'gemini', '3p'] as const

type Bucket = { id: string; remaining_fraction: number; reset_time?: string }
type CodexWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
type Limits = { limitId?: string | null; planType?: string | null; primary?: CodexWindow | null; secondary?: CodexWindow | null }
type Snapshot = { rateLimits: Limits; rateLimitsByLimitId?: { codex?: Limits } }
type Message = { id?: number; method?: string; result?: Snapshot; params?: Snapshot; error?: { code: number } }
type Server = Bun.Subprocess<'pipe', 'pipe', 'ignore'>

function codexWindows({ rateLimits, rateLimitsByLimitId }: Snapshot, before: QuotaWindow[] = []): QuotaWindow[] {
  const codex = rateLimitsByLimitId?.codex
  const tier = codex?.planType ?? rateLimits.planType
  let plan = before[0]?.plan ?? 'ChatGPT'
  if (tier && tier !== 'unknown') plan = 'ChatGPT ' + (tier === 'prolite' ? 'Pro Lite' : planLabel(tier))
  const windows = [codex?.primary, codex?.secondary, rateLimits.primary, rateLimits.secondary]
  return WINDOWS.flatMap(window => {
    const minutes = window === '5h' ? 300 : 10080
    const one = windows.find(w => w?.windowDurationMins === minutes)
    const previous = before.find(w => w.window === window)
    if (!one) return previous ? [{ ...previous, plan }] : []
    if (!Number.isFinite(one.usedPercent)) throw new Error('invalid Codex usage')
    const used = Math.min(100, Math.max(0, Math.round(one.usedPercent)))
    const reset = one.resetsAt
    const resets_at = reset === undefined ? previous?.resets_at ?? null : reset === null ? null : new Date(reset * 1000).toISOString()
    return [{ plan, window, used, resets_at }]
  })
}

function antigravityWindows(buckets: Bucket[], pool: 'gemini' | '3p'): QuotaWindow[] {
  const plan = pool === 'gemini' ? 'Antigravity Gemini' : 'Antigravity Claude/GPT'
  return WINDOWS.flatMap(window => {
    const id = pool + (window === '5h' ? '-5h' : '-weekly')
    const bucket = buckets.find(b => b.id === id)
    if (!bucket) return []
    const left = bucket.remaining_fraction
    if (!Number.isFinite(left) || left < 0 || left > 1) throw new Error('invalid Antigravity usage')
    return [{ plan, window, used: Math.round((1 - left) * 100), resets_at: bucket.reset_time ?? null }]
  })
}

function command(name: string) {
  const path = Bun.which(name)
  return path === null ? null : [path]
}

export class Usage {
  onChange?: () => void
  private claudePlan = 'Claude'
  private claudeExpiry?: ReturnType<typeof setTimeout>
  private pools: Availability = {}
  private timer?: ReturnType<typeof setInterval>
  private checks = new Map<keyof typeof STATUS, Promise<string[] | null>>()
  private pending?: Promise<void>
  private readonly stopSignal = new AbortController()
  private server?: Server
  private reading?: ReturnType<typeof Promise.withResolvers<void>>
  private closing?: Promise<number>
  private request = 0
  private deadline?: ReturnType<typeof setTimeout>

  constructor(private readonly find = command) {}

  get current() {
    return report(POOLS.flatMap(pool => this.pools[pool] ?? []))
  }

  private set(pool: keyof Availability, rows: QuotaWindow[]) {
    if (JSON.stringify(this.pools[pool] ?? []) === JSON.stringify(rows)) return
    this.pools[pool] = rows
    this.onChange?.()
  }

  noteClaude(value: unknown) {
    const { rows, mismatch } = readQuotas(value)
    if (mismatch || rows.length > 2 || new Set(rows.map(r => r.window)).size !== rows.length) return false
    this.set('claude', rows.map(({ window, used, resets_at }) => ({ plan: this.claudePlan, window, used, resets_at })))
    clearTimeout(this.claudeExpiry)
    this.claudeExpiry = setTimeout(() => this.set('claude', []), CHECK_MS)
    return true
  }

  // Check the login in the same environment as the worker.
  async available(): Promise<Availability> {
    const check = (name: keyof typeof STATUS) => this.loggedIn(name).catch(() => null)
    const [claude, codex, agy] = await Promise.all([check('claude'), check('codex'), check('agy'), this.pending])
    if (codex) await this.reading?.promise
    if (this.stopSignal.signal.aborted) return {}
    const available: Availability = {}
    if (claude) available.claude = this.pools.claude ?? []
    if (codex) available.codex = this.pools.codex ?? []
    if (agy) {
      available.gemini = this.pools.gemini ?? []
      available['3p'] = this.pools['3p'] ?? []
    }
    return available
  }

  start() {
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), CHECK_MS)
  }

  refresh() {
    return this.pending ??= Promise.all([
      this.loggedIn('claude').catch(() => console.error('fern: Claude plan check failed')),
      this.codex().catch(() => {
        if (!this.stopSignal.signal.aborted) console.error('fern: Codex usage check failed')
        return this.closeServer()
      }),
      this.antigravity().catch(() => {
        if (!this.stopSignal.signal.aborted) console.error('fern: Antigravity usage check failed')
        this.set('gemini', [])
        this.set('3p', [])
      }),
    ]).then(() => { this.pending = undefined })
  }

  async stop() {
    clearInterval(this.timer)
    clearTimeout(this.claudeExpiry)
    this.onChange = undefined
    this.stopSignal.abort()
    await this.pending
    await this.closeServer()
    this.pools = {}
  }

  private loggedIn(name: keyof typeof STATUS) {
    const pending = this.checks.get(name)
    if (pending) return pending
    const check = this.checkLogin(name).finally(() => { this.checks.delete(name) })
    this.checks.set(name, check)
    return check
  }

  private async checkLogin(name: keyof typeof STATUS) {
    const cmd = this.find(name)
    if (!cmd) return null
    const proc = Bun.spawn([...cmd, ...STATUS[name]], {
      env: loginEnv(), stdin: 'ignore', stdout: name === 'claude' ? 'pipe' : 'ignore',
      stderr: 'ignore', timeout: TIMEOUT_MS, signal: this.stopSignal.signal,
    })
    const [code, json] = await Promise.all([proc.exited, proc.stdout && new Response(proc.stdout).text()])
    if (this.stopSignal.signal.aborted) return null
    if (code !== 0 && code !== 1) console.error(`fern: ${name} login check failed (${proc.signalCode ?? code})`)
    if (name === 'claude' && code === 0) {
      const account = parseAccount(name, json!)
      this.claudePlan = account?.plan ? 'Claude ' + account.plan : 'Claude'
      if (!account) return null
      if (this.pools.claude?.length) this.set('claude', this.pools.claude.map(row => ({ ...row, plan: this.claudePlan })))
    }
    return code === 0 ? cmd : null
  }

  private async antigravity() {
    const agy = await this.loggedIn('agy')
    if (!agy) {
      this.set('gemini', [])
      this.set('3p', [])
      return
    }
    const proc = Bun.spawn([...agy, 'usage', '--json'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS, signal: this.stopSignal.signal })
    const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    if (code !== 0) throw new Error('agy usage failed')
    const { groups } = JSON.parse(text).command.data as { groups: { buckets: Bucket[] }[] }
    const buckets = groups.flatMap(group => group.buckets)
    this.set('gemini', antigravityWindows(buckets, 'gemini'))
    this.set('3p', antigravityWindows(buckets, '3p'))
  }

  private async codex() {
    const codex = await this.loggedIn('codex')
    if (!codex) return this.closeServer()
    if (this.server) {
      if (!this.deadline) this.readLimits(this.server)
      return
    }

    await this.closing
    if (this.stopSignal.signal.aborted) return
    const server = Bun.spawn([...codex, 'app-server'], { env: loginEnv(), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
    this.server = server
    this.reading = Promise.withResolvers()
    this.request = 1
    void server.exited.then(code => {
      if (server !== this.server) return
      console.error(`fern: codex app-server exited (${server.signalCode ?? code})`)
      return this.closeServer()
    })
    void this.listen(server)
    this.send(server, { id: 1, method: 'initialize', params: { clientInfo: { name: 'fern', title: null, version: '1' }, capabilities: null } })
  }

  private send(server: Server, message: { method: string; id?: number; params?: object }) {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    if (message.id === undefined) return
    this.deadline = setTimeout(() => {
      console.error(`fern: codex app-server ${message.method} timed out`)
      void this.closeServer()
    }, TIMEOUT_MS)
  }

  private readLimits(server: Server) {
    this.reading ??= Promise.withResolvers()
    this.send(server, { id: ++this.request, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } })
  }

  private async listen(server: Server) {
    try {
      const lines = createInterface({ input: Readable.from(server.stdout) })
      for await (const line of lines) {
        if (server !== this.server) return
        const msg = JSON.parse(line) as Message
        if (msg.method === 'account/rateLimits/updated') {
          const limits = msg.params!.rateLimits
          if (!limits.limitId || limits.limitId === 'codex') this.set('codex', codexWindows(msg.params!, this.pools.codex))
          continue
        }
        if (!this.deadline || msg.id !== this.request) continue
        clearTimeout(this.deadline)
        this.deadline = undefined
        if (msg.error) {
          console.error(`fern: codex app-server request ${msg.id} failed (${msg.error.code})`)
          this.set('codex', [])
          if (msg.id === 1) return this.closeServer()
        } else if (msg.id === 1) {
          this.send(server, { method: 'initialized' })
          this.readLimits(server)
        } else {
          this.set('codex', codexWindows(msg.result!))
        }
        if (msg.id !== 1) {
          this.reading?.resolve()
          this.reading = undefined
        }
      }
    } catch {
      if (server !== this.server) return
      console.error('fern: codex app-server protocol failed')
      await this.closeServer()
    }
  }

  private async closeServer() {
    const server = this.server
    this.reading?.resolve()
    this.reading = undefined
    this.server = undefined
    clearTimeout(this.deadline)
    this.set('codex', [])
    this.deadline = undefined
    if (!server) return this.closing
    if (server.exitCode !== null || server.signalCode !== null) return
    this.closing = server.exited
    const kill = setTimeout(() => server.kill(), 2000)
    try {
      await server.stdin.end()
    } catch {
      console.error('fern: could not close codex app-server stdin')
    }
    await server.exited
    clearTimeout(kill)
  }
}
