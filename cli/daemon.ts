// The garden daemon: OTLP/HTTP in on 127.0.0.1:4318, the MCP server, Claude Code's hooks and the viewers' stream on
// 127.0.0.1:4319. Every message goes through one path: ingest, the log, then each viewer. Holding port 4318 is the
// lock: a second garden finds it taken and becomes a viewer instead.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import pkg from '../fern/.claude-plugin/plugin.json'
import { Ingest, allowlist } from './ingest'
import { handle } from './mcp'
import { decode } from './otlp'
import { HOST, MCP_PORT, OTLP_PORT, stateDir } from './paths'
import { Store } from './store'
import type { Milestone, Msg } from './types'
import { Workers } from './workers'
import { which } from './harness'

const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000
const KEEP = allowlist()

export type Listener = (msg: Msg) => void

// Codex reports no context window per request, so the garden reads Codex's own model catalog once at start.
export function codexWindows(): { windows: Record<string, number>; note: string | null } {
  const codex = which('codex')
  if (codex === null) return { windows: {}, note: null }
  const out = spawnSync(codex, ['debug', 'models'], { encoding: 'utf8', timeout: 20_000 })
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
  private listeners = new Set<Listener>()
  private milestones = new Map<string, Milestone>()
  private servers: Array<ReturnType<typeof Bun.serve>> = []
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(windows: Record<string, number>, dbPath = join(stateDir(), 'fern.db')) {
    this.store = new Store(dbPath)
    this.ingest = new Ingest(windows)
    this.workers = new Workers({
      started: (agent, harness) => this.take(this.ingest.workerStart(agent, harness, Date.now())),
      session: (run, agent, native) => this.ingest.workerSession(run, agent, native),
      ended: (run, agent, harness, ok) => this.take(this.ingest.workerEnd(run, agent, harness, ok, Date.now())),
    })
  }

  // Ingest, the log, then every viewer: the one path every message takes.
  take(msgs: Msg[]) {
    if (msgs.length === 0) return
    for (const msg of this.store.write(msgs)) {
      if ('milestone' in msg) this.milestones.set(`${msg.milestone.run_id}/${msg.milestone.agent_id}`, msg.milestone)
      for (const listen of this.listeners) listen(msg)
    }
  }

  subscribe(listen: Listener, after = 0) {
    for (const run of this.store.runs()) listen({ run })
    for (const agent of this.store.agents()) listen({ agent })
    for (const event of this.store.eventsAfter(after)) listen({ event })
    for (const milestone of this.milestones.values()) listen({ milestone })
    this.listeners.add(listen)
    return () => this.listeners.delete(listen)
  }

  // Throws when either port is taken, which means another garden runs.
  listen() {
    this.servers.push(Bun.serve({ hostname: HOST, port: OTLP_PORT, fetch: req => this.otlp(req) }))
    this.servers.push(Bun.serve({ hostname: HOST, port: MCP_PORT, idleTimeout: 0, fetch: req => this.http(req) }))
    this.store.prune(Date.now())
    this.timer = setInterval(() => this.store.prune(Date.now()), PRUNE_EVERY_MS)
  }

  stop() {
    clearInterval(this.timer)
    this.workers.stopAll()
    for (const server of this.servers) server.stop(true)
    this.store.close()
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
    this.take(records.flatMap(rec => this.ingest.record(rec, now)))
    return Response.json({})
  }

  private async http(req: Request) {
    const url = new URL(req.url)
    const run = req.headers.get('x-fern-run') || null
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const body = await req.json()
      const answer = handle(body, run, req.headers.get('x-fern-agent') || null, this.workers, (r, agent, done, total, label) => {
        if (!this.ingest.hasAgent(r, agent)) throw new Error(`No agent "${agent}" in this run. Use a worker id from worker_start.`)
        this.take([{ milestone: { run_id: r, agent_id: agent, done, total, label } }])
      }, pkg.version)
      return answer === null ? new Response(null, { status: 202 }) : Response.json(answer)
    }
    if (url.pathname === '/mcp') return new Response('method not allowed', { status: 405 })
    if (url.pathname === '/hook' && req.method === 'POST') {
      try {
        this.take(this.ingest.hook(await req.json(), run, Date.now()))
      } catch (error) {
        return new Response((error as Error).message, { status: 400 })
      }
      return Response.json({})
    }
    if (url.pathname === '/stream') return this.stream(Number(url.searchParams.get('after') ?? 0))
    if (url.pathname === '/export') {
      try {
        return new Response(this.store.export(url.searchParams.get('run') ?? '').map(msg => JSON.stringify(msg)).join('\n') + '\n')
      } catch (error) {
        return new Response((error as Error).message, { status: 404 })
      }
    }
    if (url.pathname === '/health') return Response.json({ fern: pkg.version })
    return new Response('not found', { status: 404 })
  }

  // Newline-delimited messages: what the log holds after `after`, then each new one as it comes.
  private stream(after: number) {
    let stop = () => false
    const body = new ReadableStream<string>({
      start: controller => {
        stop = this.subscribe(msg => controller.enqueue(`${JSON.stringify(msg)}\n`), after)
      },
      cancel: () => {
        stop()
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
  }
}
