// The garden daemon holds 4318 as its lock and serves MCP, hooks, viewers and the sign-in callback on 4319.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../package.json'
import { renewSession } from './account'
import { Callbacks } from './callback'
import { self, which } from './harness'
import { Ingest, allowlist } from './ingest'
import { handle } from './mcp'
import { decode } from './otlp'
import { GARDEN_URL, HOST, MCP_PORT, OTLP_PORT, stateDir } from './paths'
import { Store } from './store'
import { off, ok } from './style'
import { Syncer } from './sync'
import type { SyncOpts, SyncStatus } from './sync'
import type { Milestone, Msg, StreamMsg } from './types'
import { Usage } from './usage'
import { Workers, groupAlive, killTree } from './workers'
import type { WorkerStatus } from './workers'

export type { SyncStatus }

const PRUNE_EVERY_MS = 60 * 60 * 1000
const KEEP = allowlist()
export const DAEMON_TIMEOUT_MS = 3000

export type DaemonStatus = {
  runs: Array<{ run: string; harness: string; model: string | null; status: 'active' | 'idle' }>
  workers: Array<{ id: string; run: string; role: string; harness: string; model: string; status: WorkerStatus; pid: number | null }>
}

export type StopResult = { running: boolean; workers: number; viewers: number }

async function spawnDaemon() {
  const [exe, ...args] = self()
  const dir = stateDir()
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'daemon.log')
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024) renameSync(path, path + '.1')
  const log = openSync(path, 'a', 0o600)
  try {
    const child = spawn(exe!, [...args, 'daemon'], { detached: true, stdio: ['ignore', 'ignore', log] })
    await once(child, 'spawn')
    child.unref()
  } finally {
    closeSync(log)
  }
}

function idle(workers: DaemonStatus['workers']) {
  return Array.isArray(workers) && workers.every(w =>
    w.pid === null && ['idle', 'failed', 'stopped'].includes(w.status))
}

// Older daemons only support /status and /stop. Newer ones also check at shutdown.
async function retire(url: string, version: string, signal: AbortSignal) {
  const options = { signal, redirect: 'error' } as const
  const status = await fetch(`${url}/status`, options)
  if (!status.ok || !idle((await status.json() as DaemonStatus).workers)) return false
  const stop = await fetch(`${url}/stop`, {
    ...options, method: 'POST', headers: { 'x-fern-stop': '1', 'x-fern-if-idle': version },
  })
  return stop.status === 204
}

// Both launch and garden wait for the same daemon. Spawn once and only poll for readiness.
export async function ensureDaemon({
  timeoutMs = Number(process.env.FERN_DAEMON_TIMEOUT_MS ?? DAEMON_TIMEOUT_MS),
  url = GARDEN_URL,
  launch = spawnDaemon,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('fern: FERN_DAEMON_TIMEOUT_MS must be a positive integer.')
  const signal = AbortSignal.timeout(timeoutMs)
  let launched = false
  let retiring = false
  while (!signal.aborted) {
    try {
      const res = await fetch(`${url}/health`, { signal, redirect: 'error' })
      if (res.ok) {
        const health = await res.json() as { fern?: string; note?: string | null; viewers?: number }
        const version = health.fern
        if (typeof version === 'string') {
          if (!/^\d+\.\d+\.\d+$/.test(version) || Bun.semver.order(version, pkg.version) >= 0) return health
          if (!retiring) {
            retiring = await retire(url, version, signal).catch(() => false)
            if (!retiring) return health
          }
          await Bun.sleep(25)
          continue
        }
      }
    } catch {
      // The daemon has not answered yet.
    }
    if (signal.aborted) break
    if (!launched) {
      await launch().catch(error => {
        throw new Error(`fern: could not start the garden daemon. ${error.message}`)
      })
      launched = true
    }
    await Bun.sleep(25)
  }
  throw new Error(`fern: the garden daemon did not answer on ${url} within ${timeoutMs} ms. Check ports ${OTLP_PORT} and ${MCP_PORT}.`)
}

export async function stopDaemon({ url = GARDEN_URL, timeoutMs = 5000 } = {}): Promise<StopResult> {
  const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000), redirect: 'error' })
    .then(r => (r.ok ? r.json() as Promise<{ fern?: string; viewers?: number }> : null))
    .catch(() => null)
  if (typeof health?.fern !== 'string') return { running: false, workers: 0, viewers: 0 }

  const status = await fetch(`${url}/status`, { signal: AbortSignal.timeout(1000), redirect: 'error' })
    .then(r => (r.ok ? r.json() as Promise<DaemonStatus> : null))
    .catch(() => null)
  const pids = (status?.workers ?? []).map(w => w.pid).filter((pid): pid is number => typeof pid === 'number')
  const workers = (status?.workers ?? []).filter(w => w.status === 'working' || (w.pid !== null && groupAlive(w.pid))).length
  const viewers = health.viewers ?? 0

  const res = await fetch(`${url}/stop`, {
    method: 'POST',
    headers: { 'x-fern-stop': '1' },
    signal: AbortSignal.timeout(DAEMON_TIMEOUT_MS),
    redirect: 'error',
  }).catch(() => undefined)
  if (res?.status !== 204) throw new Error(`fern: could not stop the garden daemon on ${url}.`)

  const deadline = Date.now() + timeoutMs
  let listening = true
  while (Date.now() < deadline) {
    if (!(await fetch(`${url}/health`, { signal: AbortSignal.timeout(300), redirect: 'error' }).then(() => true, () => false))) { listening = false; break }
    await Bun.sleep(50)
  }
  if (listening) throw new Error(`fern: daemon on ${url} is still listening after ${timeoutMs} ms.`)

  const stray: number[] = []
  for (const pid of pids) if (groupAlive(pid) && !(await killTree(pid))) stray.push(pid)
  if (stray.length > 0) throw new Error(`fern: worker processes did not exit (pid ${stray.join(', ')}).`)
  return { running: true, workers, viewers }
}

export function formatStop(result: StopResult) {
  if (!result.running) return `  ${off()} Nothing running.`
  const parts = ['daemon']
  if (result.workers > 0) parts.push(`${result.workers} ${result.workers === 1 ? 'worker' : 'workers'}`)
  if (result.viewers > 0) parts.push(`${result.viewers} ${result.viewers === 1 ? 'viewer' : 'viewers'}`)
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  return `  ${ok()} Stopped ${list}.`
}

export function runDaemon() {
  const { windows, note } = codexWindows()
  const daemon = new Daemon(windows)
  daemon.listen(note)
  const renew = () => renewSession(10 * 60).catch((error: Error) => console.error(error.message))
  void renew()
  setInterval(renew, 5 * 60 * 1000).unref()
  process.on('SIGTERM', () => daemon.shutdown())
  process.on('SIGINT', () => daemon.shutdown())
}

export type Listener = (msg: StreamMsg) => void

// Codex reports no context window per request, so the garden reads Codex's own model catalog once at start.
export function codexWindows(): { windows: Record<string, number>; note: string | null } {
  const codex = which('codex')
  if (codex === null) return { windows: {}, note: null }
  // Leave time for the daemon to bind both ports even if the catalog stalls.
  const out = spawnSync(codex, ['debug', 'models'], { encoding: 'utf8', timeout: DAEMON_TIMEOUT_MS / 2 })
  if (out.status !== 0) return { windows: {}, note: 'codex debug models failed, so Codex fill is not shown' }
  const catalog = JSON.parse(out.stdout) as { models?: Array<{ slug?: string; context_window?: number }> }
  const windows: Record<string, number> = {}
  for (const m of catalog.models ?? []) if (m.slug !== undefined && typeof m.context_window === 'number') windows[m.slug] = m.context_window
  return { windows, note: null }
}

export class Daemon {
  readonly store: Store
  readonly ingest: Ingest
  readonly workers: Workers
  readonly syncer: Syncer
  readonly callbacks = new Callbacks()
  private listeners = new Set<Listener>()
  private viewers = new Map<ReadableStreamDefaultController<string>, (line: string) => void>()
  private milestones = new Map<string, Milestone>()
  private pending = new Set<Promise<void>>()
  private servers: Array<ReturnType<typeof Bun.serve>> = []
  private timer: ReturnType<typeof setInterval> | undefined
  private stopping = false
  private requests = 0
  private serialized = new WeakMap<StreamMsg, string>()

  constructor(
    windows: Record<string, number>,
    dbPath = join(stateDir(), 'fern.db'),
    readonly usage = new Usage(),
    private onExit: () => void = () => process.exit(0),
    syncOpts: SyncOpts = {},
  ) {
    usage.onChange = () => {
      const line = JSON.stringify({ usage: usage.current }) + '\n'
      for (const send of this.viewers.values()) send(line)
    }
    this.store = new Store(dbPath)
    this.syncer = new Syncer(this.store, syncOpts)
    this.ingest = new Ingest(windows)
    this.workers = new Workers({
      started: (agent, harness) => this.take(this.ingest.workerStart(agent, harness, Date.now())),
      session: (run, agent, native) => this.ingest.workerSession(run, agent, native),
      ended: (run, _owner, harness, result) => {
        void this.take(this.ingest.workerEnd(run, result.worker, harness, result.status === 'idle', Date.now())).catch(() => {})
      },
      failures: () => this.syncer.failures(),
      driver: run => this.ingest.driverOf(run),
      sharingUser: () => this.syncer.sharingUser(),
      noteFailure: (failure, id) => this.syncer.noteFailure(failure, id),
      failed: (record, user) => this.syncer.queueFailure(record, user),
    }, usage)
  }

  // Ingest, the log, then every viewer: the one path every message takes.
  take(msgs: Msg[]): Promise<void> {
    if (msgs.length === 0) return Promise.resolve()
    const work = (async () => {
      const written = await this.store.write(msgs)
      for (const msg of written) {
        if ('event' in msg) this.workers.observe(msg.event)
        if ('milestone' in msg) this.milestones.set(`${msg.milestone.run_id}/${msg.milestone.agent_id}`, msg.milestone)
        for (const listen of this.listeners) listen(msg)
      }
    })()
    this.pending.add(work)
    const done = () => this.pending.delete(work)
    void work.then(done, done)
    return work
  }

  subscribe(listen: Listener, after = 0, runId: string | null = null, fail: (error: unknown) => void = () => {}, ready?: () => Promise<void>) {
    let live = false
    let cancelled = false
    let maxSeq = after
    const buffer: StreamMsg[] = []
    const deliver: Listener = msg => {
      if (cancelled) return
      if (runId !== null && Object.values(msg)[0].run_id !== runId) return
      if (!live) {
        if (ready && buffer.length >= 8192) {
          fail(new Error('fern: viewer fell behind during replay'))
          return
        }
        buffer.push(msg)
        return
      }
      if ('event' in msg && msg.event.seq !== undefined && msg.event.seq <= maxSeq) return
      listen(msg)
    }
    this.listeners.add(deliver)
    // Fix the replay boundary before reading pages. Writes after it arrive through deliver.
    const milestones = Array.from(this.milestones.values()).filter(milestone => runId === null || runId === milestone.run_id)
    void this.store.replayStart(runId).then(async ({ runs, agents, last }) => {
      if (cancelled) return
      for (const run of runs) listen({ run })
      for (const agent of agents) listen({ agent })
      while (!cancelled && maxSeq < last) {
        if (ready) await ready()
        if (cancelled) return
        const page = await this.store.replayPage(maxSeq, last, runId)
        if (cancelled || !page.length) break
        for (const event of page) {
          maxSeq = event.seq!
          listen({ event })
        }
      }
      if (cancelled) return
      for (const milestone of milestones) listen({ milestone })
      live = true
      for (const msg of buffer) deliver(msg)
      buffer.length = 0
    }).catch(error => {
      this.listeners.delete(deliver)
      if (!cancelled) fail(error)
    })
    return () => {
      cancelled = true
      return this.listeners.delete(deliver)
    }
  }

  status(): DaemonStatus {
    const workers = this.workers.list()
    const working = new Set(workers.filter(w => w.status === 'working').map(w => w.run))
    const cutoff = Date.now() - 5 * 60_000
    const runs: DaemonStatus['runs'] = this.ingest.liveRuns().map(r => ({
      run: r.run_id,
      harness: r.harness,
      model: r.model,
      status: working.has(r.run_id) || r.last_ms >= cutoff ? 'active' : 'idle',
    }))
    return { runs, workers }
  }

  listen(note: string | null = null, ports = { otlp: OTLP_PORT, mcp: MCP_PORT }) {
    this.servers.push(Bun.serve({ hostname: HOST, port: ports.otlp, fetch: req => this.otlp(req) }))
    this.servers.push(Bun.serve({ hostname: HOST, port: ports.mcp, idleTimeout: 0, fetch: req => this.http(req, note) }))
    this.syncer.start()
    const prune = async () => {
      const now = Date.now()
      const keep = this.workers.list().filter(w => w.status === 'working' || w.pid !== null).map(w => w.run)
      const expired = new Set(await this.store.prune(now, keep))
      this.ingest.prune(now, expired)
      this.workers.prune(expired)
      for (const [key, value] of this.milestones) if (expired.has(value.run_id)) this.milestones.delete(key)
    }
    const sweep = () => void prune().catch(error => console.error('fern: pruning failed', error))
    sweep()
    this.timer = setInterval(sweep, PRUNE_EVERY_MS)
    return this.servers
  }

  async shutdown() {
    if (this.stopping) return
    this.stopping = true
    // Send the reply before closing the viewer connections.
    await Bun.sleep(0)
    await this.stop()
    this.onExit()
  }

  async stop() {
    clearInterval(this.timer)
    await Promise.all([this.workers.stopAll(), this.usage.stop()])
    await Promise.allSettled([...this.pending])
    await this.syncer.stop()
    for (const viewer of this.viewers.keys()) { try { viewer.close() } catch {} }
    this.viewers.clear()
    this.listeners.clear()
    await Promise.race([Promise.all(this.servers.map(server => server.stop())), Bun.sleep(200)])
    for (const server of this.servers) server.stop(true)
    await this.store.close()
  }

  private async otlp(req: Request) {
    const url = new URL(req.url)
    if (req.method !== 'POST' || url.pathname !== '/v1/logs') return new Response('not found', { status: 404 })
    let records
    try {
      records = decode(new Uint8Array(await req.arrayBuffer()), req.headers.get('content-encoding') ?? '', KEEP)
    } catch (error) {
      return new Response(`malformed OTLP: ${(error as Error).message}`, { status: 400 })
    }
    const now = Date.now()
    await this.take(records.flatMap(rec => this.ingest.record(rec, now)))
    return Response.json({})
  }

  async http(req: Request, note: string | null = null) {
    const url = new URL(req.url)
    const run = req.headers.get('x-fern-run') || null
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const body = await req.json()
      if (this.stopping) return new Response(null, { status: 503 })
      this.requests++
      const answer = await handle(body, run, req.headers.get('x-fern-agent'), this, async (r, agent, done, total, label, title) => {
        if (!this.ingest.hasAgent(r, agent)) throw new Error(`No agent "${agent}" in this run. Use a worker id from worker_start.`)
        const updates = title === undefined ? [] : (this.workers.retitle(r, agent, title), this.ingest.retitle(r, agent, title))
        await this.take([...updates, { milestone: { run_id: r, agent_id: agent, done, total, label } }])
      }, pkg.version).finally(() => { this.requests-- })
      return answer === null ? new Response(null, { status: 202 }) : Response.json(answer)
    }
    if (url.pathname === '/mcp') return new Response('method not allowed', { status: 405 })
    if (url.pathname === '/hook' && req.method === 'POST') {
      try {
        const body = await req.json() as Record<string, unknown>
        await this.take(this.ingest.hook(body, run, Date.now()))
      } catch (error) {
        return new Response((error as Error).message, { status: 400 })
      }
      return Response.json({})
    }
    if (url.pathname === '/stream') return this.stream(Number(url.searchParams.get('after') ?? 0), url.searchParams.has('usage'), url.searchParams.get('run'))
    if (url.pathname === '/usage' && req.method === 'GET') return Response.json(this.usage.current, { headers: { 'cache-control': 'no-store' } })
    if (url.pathname === '/usage/refresh' && req.method === 'POST' && req.headers.get('x-fern-refresh') === '1') {
      await this.usage.refreshNow()
      return Response.json(this.usage.current, { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/usage' && req.method === 'POST' && req.headers.get('x-fern-claude') === '1') {
      const ok = this.usage.noteClaude(await req.json().catch(() => null))
      return new Response(null, { status: ok ? 204 : 400 })
    }
    if (url.pathname === '/failures' && req.method === 'GET') {
      return Response.json(await this.syncer.counts(), { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/sync' && req.method === 'GET') {
      return Response.json(await this.syncer.status(), { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/sync/pull' && req.method === 'POST') {
      return Response.json(await this.syncer.pull(), { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/auth/wait' && req.method === 'GET') return this.callbacks.wait(url.searchParams.get('state') ?? '')
    if (url.pathname === '/auth/callback' && req.method === 'GET') return this.callbacks.arrive(url)
    if (url.pathname === '/auth/consent' && req.method === 'POST') return this.callbacks.consent(req)
    if (url.pathname === '/status' && req.method === 'GET') return Response.json(this.status(), { headers: { 'cache-control': 'no-store' } })
    if (url.pathname === '/health') return Response.json({ fern: pkg.version, note, viewers: this.listeners.size })
    if (url.pathname === '/stop' && req.method === 'POST' && req.headers.get('x-fern-stop') === '1') {
      const version = req.headers.get('x-fern-if-idle')
      if (version !== null && (version !== pkg.version || this.requests > 0 || !idle(this.workers.list()))) return new Response(null, { status: 409 })
      void this.shutdown()
      return new Response(null, { status: 204 })
    }
    return new Response('not found', { status: 404 })
  }

  // Newline-delimited messages: initial usage when requested, what the log holds after `after`, then live updates.
  private stream(after: number, plans: boolean, run: string | null) {
    let stop = () => false
    let resume: (() => void) | undefined
    let close: () => void
    const body = new ReadableStream<string>({
      start: controller => {
        // A viewer that asked for plan usage holds demand until it disconnects.
        const release = plans ? this.usage.hold() : () => {}
        close = () => {
          this.viewers.delete(controller)
          stop()
          release()
          resume?.()
        }
        const fail = (error: unknown) => {
          close()
          controller.error(error)
        }
        const send = (line: string) => {
          if ((controller.desiredSize ?? 0) < -8192) return fail(new Error('fern: viewer fell behind'))
          try { controller.enqueue(line) } catch { close() }
        }
        const ready = async () => {
          if ((controller.desiredSize ?? 0) > 0) return
          await new Promise<void>(resolve => { resume = resolve })
        }
        this.viewers.set(controller, plans ? send : () => {})
        send(plans ? `${JSON.stringify({ usage: this.usage.current })}\n` : '\n')
        stop = this.subscribe(msg => {
          let line = this.serialized.get(msg)
          if (!line) {
            line = JSON.stringify(msg) + '\n'
            this.serialized.set(msg, line)
          }
          send(line)
        }, after, run, fail, ready)
      },
      pull: () => {
        resume?.()
        resume = undefined
      },
      cancel: () => close(),
    }, { highWaterMark: 512 })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
  }
}
