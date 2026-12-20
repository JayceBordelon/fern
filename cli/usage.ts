// Quota helpers run only on demand. A routing read, a viewer that asked for plan usage or an explicit
// status refresh holds demand. Once nothing has held it for IDLE_MS, the Codex app server stops and the
// rows fetched on demand are dropped. Claude rows come from the status line and expire on their own.
// The app server's rolling updates are sparse, so every demand also reads the limits once.
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { WINDOWS, readQuotas, report } from './draw/plans'
import type { QuotaWindow } from './draw/types'
import { STATUS, parseAccount, planLabel } from './account'
import { loginEnv } from './harness'
import type { Availability } from './router'

const CHECK_MS = 5 * 60_000
const IDLE_MS = 60_000
const TIMEOUT_MS = 20_000
const POOLS = ['claude', 'codex', 'gemini', '3p'] as const

type Bucket = { id: string; remaining_fraction: number; reset_time?: string }
type CodexWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null }
type Limits = { limitId?: string | null; planType?: string | null; primary?: CodexWindow | null; secondary?: CodexWindow | null }
type Snapshot = { rateLimits: Limits; rateLimitsByLimitId?: { codex?: Limits } }
type Message = { id?: number; method?: string; result?: Snapshot; params?: Snapshot; error?: { code: number } }
type Server = Bun.Subprocess<'pipe', 'pipe', 'ignore'>
type Reading = ReturnType<typeof Promise.withResolvers<QuotaWindow[] | null>>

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
  private demand = 0
  private tick?: ReturnType<typeof setInterval>
  private idle?: ReturnType<typeof setTimeout>
  private pending?: Promise<Availability>
  private checks = new Map<keyof typeof STATUS, Promise<string[] | null>>()
  private readonly stopSignal = new AbortController()
  private server?: Server
  private reading?: Reading
  private closing?: Promise<number>
  private request = 0
  private deadline?: ReturnType<typeof setTimeout>

  constructor(private readonly find = command, private readonly timing = { check: CHECK_MS, idle: IDLE_MS }) {}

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

  // Routing reads fresh quotas. A provider whose read did not answer is left out, never counted as spare.
  async available(): Promise<Availability> {
    const release = this.hold()
    try {
      return await this.refresh()
    } finally {
      release()
    }
  }

  // An explicit refresh, such as fern status, answers once the reads it waited for have finished.
  async refreshNow() {
    const release = this.hold()
    try {
      await this.refresh()
    } finally {
      release()
    }
  }

  // Holding demand keeps the helpers up. Taking it refreshes now and again every check interval until released.
  hold(): () => void {
    if (this.stopSignal.signal.aborted) return () => {}
    this.demand++
    clearTimeout(this.idle)
    this.idle = undefined
    this.tick ??= setInterval(() => void this.refresh(), this.timing.check)
    void this.refresh()
    let held = true
    return () => {
      if (!held) return
      held = false
      if (--this.demand > 0) return
      clearInterval(this.tick)
      this.tick = undefined
      this.arm()
    }
  }

  // One pass runs at a time. Callers that arrive while it runs share its result.
  refresh(): Promise<Availability> {
    return this.pending ??= this.pass().finally(() => {
      this.pending = undefined
      this.arm()
    })
  }

  // The idle clock runs only when nobody holds demand and no pass is in flight.
  private arm() {
    clearTimeout(this.idle)
    this.idle = undefined
    if (this.demand > 0 || this.pending || this.stopSignal.signal.aborted) return
    this.idle = setTimeout(() => {
      this.idle = undefined
      if (this.demand === 0 && !this.pending) void this.retire()
    }, this.timing.idle)
  }

  // Nobody asked for quotas for the whole idle window. The rows fetched on demand would be stale now, so they go.
  private async retire() {
    this.set('gemini', [])
    this.set('3p', [])
    await this.closeServer()
  }

  async stop() {
    this.stopSignal.abort()
    clearInterval(this.tick)
    clearTimeout(this.idle)
    clearTimeout(this.claudeExpiry)
    this.tick = undefined
    this.idle = undefined
    this.onChange = undefined
    // Closing first answers a read that waits on the server, so shutdown never waits out its timeout.
    await this.closeServer()
    await this.pending
    this.pools = {}
  }

  // Each signed-in provider is read once. Codex and Antigravity are listed only when their read answered in this pass.
  private async pass(): Promise<Availability> {
    if (this.stopSignal.signal.aborted) return {}
    const [claude, codex, agy] = await Promise.all([
      this.loggedIn('claude').catch(() => {
        console.error('fern: Claude plan check failed')
        return null
      }),
      this.codex(),
      this.antigravity(),
    ])
    if (this.stopSignal.signal.aborted) return {}
    const available: Availability = {}
    if (claude) available.claude = this.pools.claude ?? []
    if (codex) available.codex = codex
    if (agy) {
      available.gemini = agy.gemini
      available['3p'] = agy['3p']
    }
    return available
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

  // Antigravity rows are listed only when `agy usage` answered in this pass.
  private async antigravity(): Promise<Record<'gemini' | '3p', QuotaWindow[]> | null> {
    try {
      const agy = await this.loggedIn('agy')
      if (!agy) {
        this.set('gemini', [])
        this.set('3p', [])
        return null
      }
      const proc = Bun.spawn([...agy, 'usage', '--json'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TIMEOUT_MS, signal: this.stopSignal.signal })
      const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
      if (code !== 0) throw new Error('agy usage failed')
      const { groups } = JSON.parse(text).command.data as { groups: { buckets: Bucket[] }[] }
      const buckets = groups.flatMap(group => group.buckets)
      const gemini = antigravityWindows(buckets, 'gemini')
      const hosted = antigravityWindows(buckets, '3p')
      this.set('gemini', gemini)
      this.set('3p', hosted)
      return { gemini, '3p': hosted }
    } catch {
      if (!this.stopSignal.signal.aborted) console.error('fern: Antigravity usage check failed')
      this.set('gemini', [])
      this.set('3p', [])
      return null
    }
  }

  // Codex rows for this pass, or null when Codex is signed out or its read did not answer.
  private async codex(): Promise<QuotaWindow[] | null> {
    try {
      const codex = await this.loggedIn('codex')
      if (!codex) {
        await this.closeServer()
        return null
      }
      return await this.read(codex)
    } catch {
      if (!this.stopSignal.signal.aborted) console.error('fern: Codex usage check failed')
      await this.closeServer()
      return null
    }
  }

  // A running server gets one read, shared with a read already in flight. Otherwise a server starts first.
  private async read(codex: string[]): Promise<QuotaWindow[] | null> {
    if (this.server) {
      if (!this.deadline) this.readLimits(this.server)
    } else {
      await this.closing
      if (this.stopSignal.signal.aborted) return null
      this.start(codex)
    }
    return this.reading?.promise ?? null
  }

  private start(codex: string[]) {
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

  private answer(rows: QuotaWindow[] | null) {
    this.reading?.resolve(rows)
    this.reading = undefined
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
          this.answer(null)
        } else if (msg.id === 1) {
          this.send(server, { method: 'initialized' })
          this.readLimits(server)
        } else {
          const rows = codexWindows(msg.result!)
          this.set('codex', rows)
          this.answer(rows)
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
    this.reading?.resolve(null)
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
