// The garden daemon holds 4318 as its lock and serves MCP, hooks, viewers and the sign-in callback on 4319.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../fern/.claude-plugin/plugin.json'
import { renewSession } from './account'
import { Callbacks } from './callback'
import { self, which } from './harness'
import { Ingest, allowlist } from './ingest'
import { handle } from './mcp'
import { decode } from './otlp'
import { GARDEN_URL, HOST, MCP_PORT, OTLP_PORT, stateDir } from './paths'
import { Store } from './store'
import { off, ok } from './style'
import { Syncer, memoryDirFromHook, projectMemoryDir } from './sync'
import type { SyncOpts, SyncStatus } from './sync'
import type { Milestone, Msg } from './types'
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
  const log = openSync(join(dir, 'daemon.log'), 'a', 0o600)
  try {
    const child = spawn(exe!, [...args, 'daemon'], { detached: true, stdio: ['ignore', 'ignore', log] })
    await once(child, 'spawn')
    child.unref()
  } finally {
    closeSync(log)
  }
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
  while (!signal.aborted) {
    try {
      const res = await fetch(`${url}/health`, { signal, redirect: 'error' })
      if (res.ok) {
        const health = await res.json() as { fern?: string; note?: string | null; viewers?: number }
        if (typeof health.fern === 'string') return health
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

export type Listener = (msg: Msg) => void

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
  private viewers = new Map<ReadableStreamDefaultController<string>, boolean>()
  private drivers = new Map<string, ReadableStreamDefaultController<string>>()
  private milestones = new Map<string, Milestone>()
  private pending = new Set<Promise<void>>()
  private servers: Array<ReturnType<typeof Bun.serve>> = []
  private timer: ReturnType<typeof setInterval> | undefined
  private stopping = false

  constructor(
    windows: Record<string, number>,
    dbPath = join(stateDir(), 'fern.db'),
    readonly usage = new Usage(),
    private onExit: () => void = () => process.exit(0),
    syncOpts: SyncOpts = {},
  ) {
    usage.onChange = () => {
      const line = JSON.stringify({ usage: usage.current }) + '\n'
      for (const [viewer, plans] of this.viewers) if (plans) viewer.enqueue(line)
    }
    this.store = new Store(dbPath)
    this.syncer = new Syncer(this.store, syncOpts)
    this.ingest = new Ingest(windows)
    this.workers = new Workers({
      started: (agent, harness) => this.take(this.ingest.workerStart(agent, harness, Date.now())),
      session: (run, agent, native) => this.ingest.workerSession(run, agent, native),
      ended: (run, owner, harness, result) => {
        void this.take(this.ingest.workerEnd(run, result.worker, harness, result.status === 'idle', Date.now()))
          .then(() => {
            // A nested worker belongs to the worker that launched it, never to the driver.
            if (owner === null) {
              try { this.drivers.get(run)?.enqueue(`${JSON.stringify(result)}\n`) } catch {}
            }
          })
          .catch(() => {})
      },
    }, usage)
  }

  // Ingest, the log, then every viewer: the one path every message takes.
  take(msgs: Msg[]): Promise<void> {
    if (msgs.length === 0) return Promise.resolve()
    const work = (async () => {
      const queue = this.syncer.shouldQueueTraces()
      const written = await this.store.write(msgs, queue)
      let queued = false
      for (const msg of written) {
        if ('milestone' in msg) this.milestones.set(`${msg.milestone.run_id}/${msg.milestone.agent_id}`, msg.milestone)
        if (queue && 'event' in msg) queued = true
        for (const listen of this.listeners) listen(msg)
      }
      if (queued) this.syncer.noteQueuedTraces()
    })()
    this.pending.add(work)
    void work.finally(() => this.pending.delete(work))
    return work
  }

  subscribe(listen: Listener, after = 0) {
    let live = false
    let cancelled = false
    let maxSeq = after
    const buffer: Msg[] = []
    const deliver: Listener = msg => {
      if (cancelled) return
      if (!live) {
        buffer.push(msg)
        return
      }
      if ('event' in msg && msg.event.seq !== undefined && msg.event.seq <= maxSeq) return
      listen(msg)
    }
    this.listeners.add(deliver)
    void this.store.snapshot(after).then(({ runs, agents, events }) => {
      if (cancelled) return
      for (const run of runs) listen({ run })
      for (const agent of agents) listen({ agent })
      for (const event of events) {
        if (event.seq !== undefined && event.seq > maxSeq) maxSeq = event.seq
        listen({ event })
      }
      for (const milestone of this.milestones.values()) listen({ milestone })
      live = true
      for (const msg of buffer) deliver(msg)
      buffer.length = 0
    }).catch(() => {})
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
      status: this.drivers.has(r.run_id) || working.has(r.run_id) || r.last_ms >= cutoff ? 'active' : 'idle',
    }))
    for (const run of this.drivers.keys()) {
      if (!runs.some(r => r.run === run)) runs.push({ run, harness: 'claude-code', model: null, status: 'active' })
    }
    return { runs, workers }
  }

  listen(note: string | null = null, ports = { otlp: OTLP_PORT, mcp: MCP_PORT }) {
    this.servers.push(Bun.serve({ hostname: HOST, port: ports.otlp, fetch: req => this.otlp(req) }))
    this.servers.push(Bun.serve({ hostname: HOST, port: ports.mcp, idleTimeout: 0, fetch: req => this.http(req, note) }))
    this.usage.start()
    this.syncer.start()
    void this.store.prune(Date.now()).catch(() => {})
    this.timer = setInterval(() => void this.store.prune(Date.now()).catch(() => {}), PRUNE_EVERY_MS)
    return this.servers
  }

  async shutdown() {
    if (this.stopping) return
    this.stopping = true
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
    for (const driver of this.drivers.values()) { try { driver.close() } catch {} }
    this.drivers.clear()
    await Promise.race([Promise.all(this.servers.map(server => server.stop())), Bun.sleep(200)])
    for (const server of this.servers) server.stop(true)
    await this.store.close()
  }

  private async otlp(req: Request) {
    const url = new URL(req.url)
    const kind = url.pathname === '/v1/logs' ? 'logs' : url.pathname === '/v1/traces' ? 'traces' : undefined
    if (req.method !== 'POST' || kind === undefined) return new Response('not found', { status: 404 })
    let records
    try {
      records = decode(new Uint8Array(await req.arrayBuffer()), req.headers.get('content-type') ?? '', req.headers.get('content-encoding') ?? '', kind, KEEP)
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
      const answer = await handle(body, run, req.headers.get('x-fern-agent') || null, this.workers, async (r, agent, done, total, label, title) => {
        if (!this.ingest.hasAgent(r, agent)) throw new Error(`No agent "${agent}" in this run. Use a worker id from worker_start.`)
        const updates = title === undefined ? [] : (this.workers.retitle(r, agent, title), this.ingest.retitle(r, agent, title))
        await this.take([...updates, { milestone: { run_id: r, agent_id: agent, done, total, label, ...(title === undefined ? {} : { title }) } }])
      }, pkg.version)
      return answer === null ? new Response(null, { status: 202 }) : Response.json(answer)
    }
    if (url.pathname === '/mcp') return new Response('method not allowed', { status: 405 })
    if (url.pathname === '/hook' && req.method === 'POST') {
      try {
        const body = await req.json() as Record<string, unknown>
        const memoryDir = memoryDirFromHook(body)
        if (memoryDir !== null) this.syncer.watchMemoryDir(memoryDir)
        await this.take(this.ingest.hook(body, run, Date.now()))
      } catch (error) {
        return new Response((error as Error).message, { status: 400 })
      }
      return Response.json({})
    }
    if (url.pathname === '/stream') return this.stream(Number(url.searchParams.get('after') ?? 0), url.searchParams.has('usage'))
    if (url.pathname === '/workers' && req.method === 'GET') {
      if (!run || req.headers.has('x-fern-agent')) return new Response('a driver run is required', { status: 400 })
      if (this.drivers.has(run)) return new Response('this run already has a listener', { status: 409 })
      return this.results(run)
    }
    if (url.pathname === '/usage' && req.method === 'GET') return Response.json(this.usage.current, { headers: { 'cache-control': 'no-store' } })
    if (url.pathname === '/usage' && req.method === 'POST' && req.headers.get('x-fern-claude') === '1') {
      const ok = this.usage.noteClaude(await req.json().catch(() => null))
      return new Response(null, { status: ok ? 204 : 400 })
    }
    if (url.pathname === '/sync' && req.method === 'GET') {
      return Response.json(await this.syncer.status(), { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/sync/pull' && req.method === 'POST') {
      const body = await req.json().catch(() => null) as { cwd?: unknown; memory_dir?: unknown } | null
      const dir = typeof body?.memory_dir === 'string' && body.memory_dir !== ''
        ? body.memory_dir
        : typeof body?.cwd === 'string' && body.cwd !== ''
          ? projectMemoryDir(body.cwd)
          : undefined
      return Response.json(await this.syncer.pullMemories(dir), { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/auth/wait' && req.method === 'GET') return this.callbacks.wait(url.searchParams.get('state') ?? '')
    if (url.pathname === '/auth/callback' && req.method === 'GET') return this.callbacks.arrive(url)
    if (url.pathname === '/auth/consent' && req.method === 'POST') return this.callbacks.consent(req)
    if (url.pathname === '/status' && req.method === 'GET') return Response.json(this.status(), { headers: { 'cache-control': 'no-store' } })
    if (url.pathname === '/health') return Response.json({ fern: pkg.version, note, viewers: this.listeners.size })
    if (url.pathname === '/stop' && req.method === 'POST' && req.headers.get('x-fern-stop') === '1') {
      // Send the reply before closing the viewer connections.
      setImmediate(() => this.shutdown())
      return new Response(null, { status: 204 })
    }
    return new Response('not found', { status: 404 })
  }

  // Live only. Replies never enter the log, exports or the viewer stream.
  private results(run: string) {
    const body = new ReadableStream<string>({
      start: controller => {
        this.drivers.set(run, controller)
        controller.enqueue('\n')
      },
      cancel: () => {
        this.drivers.delete(run)
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
  }

  // Newline-delimited messages: what the log holds after `after`, then each new one as it comes.
  private stream(after: number, plans: boolean) {
    let stop = () => false
    let ctrl: ReadableStreamDefaultController<string> | undefined
    const body = new ReadableStream<string>({
      start: controller => {
        ctrl = controller
        this.viewers.set(controller, plans)
        controller.enqueue('\n')
        stop = this.subscribe(msg => {
          try { controller.enqueue(`${JSON.stringify(msg)}\n`) } catch {}
        }, after)
      },
      cancel: () => {
        if (ctrl) this.viewers.delete(ctrl)
        stop()
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
  }
}
