// One app server for the daemon's lifetime while logged in. Its rolling updates are sparse and
// it runs no turns itself, so refresh the snapshot when checking both logins.
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import type { Quotas, QuotaWindow } from '../fern/types'
import type { Profile } from './config'
import { accountEnv } from './harness'
import type { Availability } from './router'
import type { Reading } from './types'

const CHECK_MS = 5 * 60_000
const TIMEOUT_MS = 20_000
const WINDOWS = [
  { label: '5h', minutes: 300, window: '5h' },
  { label: 'wk', minutes: 10080, window: 'weekly' },
]

const STATUS = {
  claude: ['auth', 'status', '--json'],
  codex: ['login', 'status'],
  agy: ['login', '--status'],
}

type Bucket = { id: string; window: string; remaining_fraction: number; reset_time?: string }
type CodexWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
type Limits = { limitId?: string | null; primary?: CodexWindow | null; secondary?: CodexWindow | null }
type Message = { id?: number; method?: string; result?: { rateLimits: Limits }; params?: { rateLimits: Limits }; error?: { code: number } }
type Server = Bun.Subprocess<'pipe', 'pipe', 'ignore'>

function codexReadings(limits: Limits): Reading[] {
  return WINDOWS.flatMap(({ label, minutes }) => {
    const one = [limits.primary, limits.secondary].find(w => w?.windowDurationMins === minutes)
    if (!one) return []
    if (!Number.isFinite(one.usedPercent)) throw new Error('invalid Codex usage')
    return [{ harness: 'codex', pool: 'codex', label, percent: Math.round(one.usedPercent), reset_ms: one.resetsAt ? one.resetsAt * 1000 : null }]
  })
}

function codexWindows(readings: Reading[], before: QuotaWindow[] = []) {
  return WINDOWS.flatMap(({ label }) => {
    const one = readings.find(r => r.label === label)
    return one ? [{ label, percent: one.percent }] : before.filter(w => w.label === label)
  })
}

function percentUsed(b: Bucket) {
  if (!Number.isFinite(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1) throw new Error('invalid Antigravity usage')
  return Math.round((1 - b.remaining_fraction) * 100)
}

function antigravityWindows(buckets: Bucket[]) {
  return WINDOWS.flatMap(({ label, window }) => {
    const used = buckets.filter(b => b.window === window).map(percentUsed)
    return used.length ? [{ label, percent: Math.max(...used) }] : []
  })
}

function antigravityReadings(buckets: Bucket[]): Reading[] {
  return WINDOWS.flatMap(({ label, window }) => buckets.filter(b => b.window === window).map(b => ({
    harness: 'agy' as const, pool: b.id.split('-')[0]!, label, percent: percentUsed(b), reset_ms: b.reset_time ? Date.parse(b.reset_time) : null,
  })))
}

function command(name: string) {
  const path = Bun.which(name)
  return path === null ? null : [path]
}

export class Usage {
  readonly current: Quotas = {}
  // Every reading as it arrives, for the log. The daemon sets it.
  onReadings: (readings: Reading[]) => void = () => {}
  private claudeExpiry?: ReturnType<typeof setTimeout>
  private pools: Availability = {}
  private timer?: ReturnType<typeof setInterval>
  private pending?: Promise<void>
  private readonly stopSignal = new AbortController()
  private server?: Server
  private reading?: ReturnType<typeof Promise.withResolvers<void>>
  private closing?: Promise<number>
  private request = 0
  private deadline?: ReturnType<typeof setTimeout>

  constructor(private readonly find = command) {}

  noteClaude(windows: unknown) {
    if (!Array.isArray(windows) || windows.length > 2 || !windows.every(w =>
      WINDOWS.some(one => one.label === w?.label) && Number.isInteger(w.percent) && w.percent >= 0 && w.percent <= 100 &&
      (w.resetsAt == null || (typeof w.resetsAt === 'string' && !Number.isNaN(Date.parse(w.resetsAt))))
    )) return false
    this.current.claude = windows.map(({ label, percent }) => ({ label, percent }))
    this.onReadings(windows.map(({ label, percent, resetsAt }) => ({ harness: 'claude-code', pool: 'claude', label, percent, reset_ms: resetsAt ? Date.parse(resetsAt) : null })))
    clearTimeout(this.claudeExpiry)
    this.claudeExpiry = setTimeout(() => { delete this.current.claude }, CHECK_MS)
    return true
  }

  // Check the login in the same environment as the worker. A named account can only
  // use its own harness, and an isolated config has no share in the default quotas.
  async available(profile: Profile | null): Promise<Availability> {
    const check = (name: keyof typeof STATUS) => {
      if (profile && profile.harness !== name) return null
      return this.loggedIn(name, profile).catch(() => null)
    }
    const [claude, codex, agy] = await Promise.all([check('claude'), check('codex'), check('agy'), this.pending])
    if (codex && !profile?.config_dir) await this.reading?.promise
    if (this.stopSignal.signal.aborted) return {}
    const plans = profile?.config_dir ? {} : this.current
    const available: Availability = {}
    if (claude) available.claude = plans.claude ?? []
    if (codex) available.codex = plans.codex ?? []
    if (agy) {
      available.gemini = this.pools.gemini ?? plans.antigravity ?? []
      available['3p'] = this.pools['3p'] ?? plans.antigravity ?? []
    }
    return available
  }

  start() {
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), CHECK_MS)
  }

  refresh() {
    return this.pending ??= Promise.all([
      this.codex().catch(() => {
        if (!this.stopSignal.signal.aborted) console.error('fern: Codex usage check failed')
        return this.closeServer()
      }),
      this.antigravity().catch(() => {
        if (!this.stopSignal.signal.aborted) console.error('fern: Antigravity usage check failed')
        delete this.current.antigravity
        this.pools = {}
      }),
    ]).then(() => { this.pending = undefined })
  }

  async stop() {
    clearInterval(this.timer)
    clearTimeout(this.claudeExpiry)
    delete this.current.claude
    this.stopSignal.abort()
    await this.pending
    await this.closeServer()
    delete this.current.antigravity
  }

  private async loggedIn(name: keyof typeof STATUS, profile: Profile | null = null) {
    const cmd = this.find(name)
    if (!cmd) return null
    const proc = Bun.spawn([...cmd, ...STATUS[name]], {
      env: accountEnv(profile), stdin: 'ignore', stdout: name === 'claude' ? 'pipe' : 'ignore',
      stderr: 'ignore', timeout: TIMEOUT_MS, signal: this.stopSignal.signal,
    })
    const [code, json] = await Promise.all([proc.exited, proc.stdout && new Response(proc.stdout).text()])
    if (this.stopSignal.signal.aborted) return null
    if (code !== 0 && code !== 1) console.error(`fern: ${name} login check failed (${proc.signalCode ?? code})`)
    if (name === 'claude' && code === 0 && JSON.parse(json!).loggedIn !== true) return null
    return code === 0 ? cmd : null
  }

  private async antigravity() {
    const agy = await this.loggedIn('agy')
    if (!agy) {
      delete this.current.antigravity
      this.pools = {}
      return
    }
    const proc = Bun.spawn([...agy, 'usage', '--json'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS, signal: this.stopSignal.signal })
    const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    if (code !== 0) throw new Error('agy usage failed')
    const { groups } = JSON.parse(text).command.data as { groups: { buckets: Bucket[] }[] }
    const buckets = groups.flatMap(group => group.buckets)
    const readings = antigravityReadings(buckets)
    this.current.antigravity = antigravityWindows(buckets)
    this.pools = {}
    for (const key of ['gemini', '3p'] as const) {
      const group = buckets.filter(b => b.id?.startsWith(key + '-'))
      if (group.length) this.pools[key] = antigravityWindows(group)
    }
    this.onReadings(readings)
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
    const server = Bun.spawn([...codex, 'app-server'], { env: accountEnv(null), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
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
          if (!limits.limitId || limits.limitId === 'codex') {
            const readings = codexReadings(limits)
            this.current.codex = codexWindows(readings, this.current.codex)
            this.onReadings(readings)
          }
          continue
        }
        if (!this.deadline || msg.id !== this.request) continue
        clearTimeout(this.deadline)
        this.deadline = undefined
        if (msg.error) {
          console.error(`fern: codex app-server request ${msg.id} failed (${msg.error.code})`)
          delete this.current.codex
          if (msg.id === 1) return this.closeServer()
        } else if (msg.id === 1) {
          this.send(server, { method: 'initialized' })
          this.readLimits(server)
        } else {
          const readings = codexReadings(msg.result!.rateLimits)
          this.current.codex = codexWindows(readings)
          this.onReadings(readings)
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
    delete this.current.codex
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
