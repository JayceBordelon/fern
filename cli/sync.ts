// The one cloud uploader, owned by the garden daemon. Drains the trace outbox, watches and syncs Claude Code
// auto-memory files as revisioned upserts, and pulls remote memories on sign-in and daemon start.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, watch, writeFileSync } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { SUPABASE, loadSession, renewSession, sessionPath } from './account'
import type { AuthSession, Purpose, Supabase } from './account'
import { assembleTraceBatch, memoryUuid } from './outbox'
import type { OutboxKind, RoutingEvalPayload, TracePayload } from './outbox'
import type { Store } from './store'

export const FLUSH_MS = 60_000
export const FLUSH_ROWS = 200
export const BASE_BACKOFF_MS = 2_000
export const MAX_BACKOFF_MS = 10 * 60_000
export const MEMORY_DEBOUNCE_MS = 3_000
const REQUEST_TIMEOUT_MS = 15_000
const SHUTDOWN_TIMEOUT_MS = 2_000
const MEMORY_PAGE = 500
const MEMORY_MAX_CHARS = 2_000
const MEMORY_DIR_KEY = 'memory_dir'

export type SyncStatus = {
  consent: Record<Purpose, boolean>
  blocked: Record<Purpose, boolean>
  last_upload_ms: number | null
  waiting: number
  db_bytes: number
  last_error: string | null
}

export type SyncOpts = {
  sb?: Supabase
  flushMs?: number
  flushRows?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  debounceMs?: number
  memoryDir?: string | null
  now?: () => number
}

type ServerMemory = {
  id: string
  kind: 'lesson' | 'preference'
  scope: string
  trigger: string
  instruction: string
  support_count: number
  source_session_id: string | null
  revision: number
  updated_at: string
  deleted_at: string | null
}

type DiskMemory = {
  relPath: string
  content: string
  hash: string
  mtimeMs: number
}

type ApiResult =
  | { kind: 'ok'; status: number; body: Record<string, unknown> | null }
  | { kind: 'conflict'; body: Record<string, unknown> | null }
  | { kind: 'not_found' }
  | { kind: 'invalid'; status: number }
  | { kind: 'consent_required' }
  | { kind: 'auth_failed' }
  | { kind: 'retry' }

type OutboxSender = (session: AuthSession, batchId: string, payloads: string[], timeoutMs: number) => Promise<'ack' | 'drop' | 'retry' | 'stop'>
type OutboxRoute = { purpose: Purpose; send: OutboxSender }

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

export function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

export function encodeProjectDir(cwd: string) {
  return resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-')
}

export function projectMemoryDir(cwd: string) {
  return join(claudeConfigDir(), 'projects', encodeProjectDir(cwd), 'memory')
}

// Claude Code hooks report transcript_path under <claude>/projects/<project>/<session>.jsonl and cwd.
export function memoryDirFromHook(body: Record<string, unknown>): string | null {
  if (typeof body.transcript_path === 'string' && body.transcript_path !== '') {
    const projects = resolve(claudeConfigDir(), 'projects')
    const projectDir = dirname(resolve(body.transcript_path))
    if (dirname(projectDir) === projects) return join(projectDir, 'memory')
  }
  if (typeof body.cwd === 'string' && body.cwd !== '') return projectMemoryDir(body.cwd)
  return null
}

function parseRetryAfter(header: string | null, now: number): number | null {
  if (header === null) return null
  const trimmed = header.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.ceil(Number(trimmed) * 1000))
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

function memoryKind(relPath: string, content: string): 'lesson' | 'preference' {
  if (/^type:\s*user\b/im.test(content) || /(^|\/)(user|pref|preference)/i.test(relPath)) return 'preference'
  return 'lesson'
}

// Keeps pulled files strictly inside the target memory directory.
function safeMemoryRelPath(dir: string, trigger: string, id: string): string | null {
  const candidate = trigger.endsWith('.md') && !trigger.includes('\\') && !trigger.includes('\0') ? trigger : `${id}.md`
  if (candidate.startsWith('/')) return null
  const root = resolve(dir)
  const full = resolve(root, candidate)
  if (!full.startsWith(root + sep)) return null
  return relative(root, full).split(sep).join('/')
}

function scanMemoryDir(dir: string): Map<string, DiskMemory> {
  const out = new Map<string, DiskMemory>()
  if (!existsSync(dir)) return out
  const walk = (current: string) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      let text: string
      let mtimeMs: number
      try {
        text = readFileSync(full, 'utf8')
        mtimeMs = statSync(full).mtimeMs
      } catch {
        continue
      }
      if (text.length === 0) continue
      const content = text.slice(0, MEMORY_MAX_CHARS)
      const relPath = relative(dir, full).split(sep).join('/')
      out.set(relPath, { relPath, content, hash: sha256(content), mtimeMs })
    }
  }
  walk(dir)
  return out
}

export class Syncer {
  private readonly sb: Supabase
  private readonly flushMs: number
  private readonly flushRows: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly debounceMs: number
  private readonly now: () => number
  private readonly routes: Record<OutboxKind, OutboxRoute | null>

  private sessionCache: { stamp: string; value: AuthSession | null } | null = null
  private lastUser: string | null = null
  private lastNotice: number | null = null
  private lastConsent: Record<Purpose, boolean> = { memory: false, traces: false }
  private blocked: Record<Purpose, boolean> = { memory: false, traces: false }
  private failures: Record<Purpose, number> = { memory: 0, traces: 0 }
  private backoffUntil: Record<Purpose, number> = { memory: 0, traces: 0 }
  private lastUploadMs: number | null = null
  private lastError: string | null = null

  private memoryDir: string | null
  private watcher: FSWatcher | null = null
  private watchedDir: string | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private flushTimer: ReturnType<typeof setInterval> | undefined
  private queue: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly store: Store, opts: SyncOpts = {}) {
    this.sb = opts.sb ?? SUPABASE
    this.flushMs = opts.flushMs ?? FLUSH_MS
    this.flushRows = opts.flushRows ?? FLUSH_ROWS
    this.baseBackoffMs = opts.baseBackoffMs ?? BASE_BACKOFF_MS
    this.maxBackoffMs = opts.maxBackoffMs ?? MAX_BACKOFF_MS
    this.debounceMs = opts.debounceMs ?? MEMORY_DEBOUNCE_MS
    this.memoryDir = opts.memoryDir ?? null
    this.now = opts.now ?? Date.now
    this.routes = {
      trace: { purpose: 'traces', send: (session, batchId, payloads, timeoutMs) => this.sendTraceBatch(session, batchId, payloads, timeoutMs) },
      // Seam for a future per-task routing evaluation upload route.
      routing_eval: null,
    }
  }

  private readSession(force = false): AuthSession | null {
    const st = statSync(sessionPath(), { throwIfNoEntry: false })
    const stamp = st === undefined ? 'missing' : `${st.ino}:${st.mtimeMs}:${st.size}`
    if (!force && this.sessionCache !== null && this.sessionCache.stamp === stamp) return this.sessionCache.value
    let value: AuthSession | null = null
    if (st !== undefined) {
      try { value = loadSession() } catch { value = null }
    }
    this.sessionCache = { stamp, value }
    return value
  }

  // Reconciles consent changes from session.json so toggles or re-logins lift a 403 block without a restart.
  private consentState(force = false): { session: AuthSession | null; consent: Record<Purpose, boolean> } {
    const session = this.readSession(force)
    const user = session?.user_id ?? null
    const notice = session?.consent?.notice_version ?? null
    const consent: Record<Purpose, boolean> = {
      memory: session?.consent?.memory === true,
      traces: session?.consent?.traces === true,
    }
    const identityChanged = user !== this.lastUser || notice !== this.lastNotice
    for (const purpose of ['memory', 'traces'] as const) {
      if (identityChanged || !consent[purpose] || consent[purpose] !== this.lastConsent[purpose]) {
        this.blocked[purpose] = false
      }
    }
    this.lastUser = user
    this.lastNotice = notice
    this.lastConsent = consent
    return { session, consent }
  }

  shouldQueueTraces(): boolean {
    const { session, consent } = this.consentState(false)
    return session !== null && consent.traces && !this.blocked.traces
  }

  // Seam for queueing a future per-task routing evaluation record when traces consent is active.
  async queueRoutingEval(record: RoutingEvalPayload): Promise<boolean> {
    if (!this.shouldQueueTraces()) return false
    await this.store.enqueueOutbox('routing_eval', JSON.stringify(record), this.now())
    return true
  }

  // Called by the daemon after writing trace events. Triggers a flush as soon as the batch threshold is reached.
  noteQueuedTraces() {
    if (this.stopped) return
    void this.store.outboxCount('trace').then(count => {
      if (!this.stopped && count >= this.flushRows) void this.flush()
    }).catch(() => {})
  }

  start() {
    this.stopped = false
    this.flushTimer = setInterval(() => void this.tick(), this.flushMs)
    this.flushTimer.unref()
    void this.enqueue(async () => {
      if (this.memoryDir === null) this.memoryDir = await this.store.getMeta(MEMORY_DIR_KEY)
      const { session, consent } = this.consentState(true)
      if (session !== null && consent.memory && !this.blocked.memory && this.memoryDir !== null) {
        await this.pullMemoriesLocked()
        await this.syncMemoriesLocked()
        this.ensureWatcher()
      }
    })
  }

  watchMemoryDir(dir: string) {
    const resolved = resolve(dir)
    if (this.memoryDir === resolved && this.watchedDir === resolved) return
    this.memoryDir = resolved
    void this.enqueue(async () => {
      await this.store.setMeta(MEMORY_DIR_KEY, resolved)
      const { session, consent } = this.consentState(true)
      if (session !== null && consent.memory && !this.blocked.memory) {
        await this.pullMemoriesLocked()
        await this.syncMemoriesLocked()
        this.ensureWatcher()
      }
    })
  }

  pullMemories(dir?: string): Promise<{ pulled: number }> {
    let result = { pulled: 0 }
    return this.enqueue(async () => {
      if (dir !== undefined) {
        this.memoryDir = resolve(dir)
        await this.store.setMeta(MEMORY_DIR_KEY, this.memoryDir)
      } else if (this.memoryDir === null) {
        this.memoryDir = await this.store.getMeta(MEMORY_DIR_KEY)
      }
      this.blocked.memory = false
      result = await this.pullMemoriesLocked()
      const { session, consent } = this.consentState(false)
      if (session !== null && consent.memory && !this.blocked.memory) {
        this.ensureWatcher()
      }
    }).then(() => result)
  }

  syncMemories(): Promise<void> {
    return this.enqueue(() => this.syncMemoriesLocked())
  }

  flush(opts: { shutdown?: boolean } = {}): Promise<void> {
    return this.enqueue(() => this.flushOutboxLocked(opts.shutdown ? SHUTDOWN_TIMEOUT_MS : REQUEST_TIMEOUT_MS))
  }

  async status(): Promise<SyncStatus> {
    const { consent } = this.consentState(true)
    const [waiting, db_bytes] = await Promise.all([this.store.outboxCount(), this.store.dbSize()])
    return {
      consent,
      blocked: { ...this.blocked },
      last_upload_ms: this.lastUploadMs,
      waiting,
      db_bytes,
      last_error: this.lastError,
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.flushTimer)
    this.flushTimer = undefined
    this.stopWatcher()
    await this.enqueue(() => this.flushOutboxLocked(SHUTDOWN_TIMEOUT_MS))
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work, work)
    this.queue = next.catch(() => {})
    return next
  }

  private async tick() {
    if (this.stopped) return
    await this.enqueue(async () => {
      await this.flushOutboxLocked(REQUEST_TIMEOUT_MS)
      const { session, consent } = this.consentState(true)
      if (session !== null && consent.memory && !this.blocked.memory) {
        if (this.memoryDir === null) this.memoryDir = await this.store.getMeta(MEMORY_DIR_KEY)
        if (this.memoryDir !== null) {
          this.ensureWatcher()
          await this.syncMemoriesLocked()
        }
      } else {
        this.stopWatcher()
      }
    })
  }

  private ensureWatcher() {
    if (this.stopped || this.memoryDir === null) return
    if (this.watchedDir === this.memoryDir && this.watcher !== null) return
    this.stopWatcher()
    if (!existsSync(this.memoryDir)) return
    try {
      this.watcher = watch(this.memoryDir, { recursive: true }, () => this.scheduleMemorySync())
      this.watcher.on('error', () => this.stopWatcher())
      this.watchedDir = this.memoryDir
    } catch {
      this.stopWatcher()
    }
  }

  private stopWatcher() {
    clearTimeout(this.debounceTimer)
    this.debounceTimer = undefined
    if (this.watcher !== null) {
      try { this.watcher.close() } catch {}
      this.watcher = null
    }
    this.watchedDir = null
  }

  private scheduleMemorySync() {
    if (this.stopped) return
    clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      if (!this.stopped) void this.syncMemories()
    }, this.debounceMs)
    this.debounceTimer.unref()
  }

  private recordBackoff(purpose: Purpose, error: string) {
    const count = ++this.failures[purpose]
    const delay = Math.min(this.baseBackoffMs * 2 ** (count - 1), this.maxBackoffMs)
    this.backoffUntil[purpose] = this.now() + delay
    this.lastError = error
  }

  private async apiRequest(
    session: AuthSession,
    purpose: Purpose,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: { body?: BodyInit; gzip?: boolean; timeoutMs?: number; countAsUpload?: boolean } = {},
  ): Promise<ApiResult> {
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS
    const send = (token: string) => {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` }
      if (opts.body !== undefined) headers['content-type'] = 'application/json'
      if (opts.gzip) headers['content-encoding'] = 'gzip'
      return fetch(`${this.sb.url}/functions/v1/api${path}`, {
        method,
        headers,
        body: opts.body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    }

    let res: Response
    try {
      res = await send(session.access_token)
    } catch (error) {
      this.recordBackoff(purpose, (error as Error).message || 'network error')
      return { kind: 'retry' }
    }

    if (res.status === 401) {
      const renewed = await renewSession(Infinity, this.now, this.sb).catch(() => session)
      this.sessionCache = null
      if (renewed === null) {
        this.lastError = 'sign-in expired'
        return { kind: 'auth_failed' }
      }
      if (renewed.access_token === session.access_token) {
        this.recordBackoff(purpose, 'unauthorized (401)')
        return { kind: 'retry' }
      }
      try {
        res = await send(renewed.access_token)
      } catch (error) {
        this.recordBackoff(purpose, (error as Error).message || 'network error')
        return { kind: 'retry' }
      }
      if (res.status === 401) {
        this.recordBackoff(purpose, 'unauthorized (401)')
        return { kind: 'retry' }
      }
    }

    const body = await res.json().catch(() => null) as Record<string, unknown> | null

    if (res.ok) {
      this.failures[purpose] = 0
      this.backoffUntil[purpose] = 0
      this.lastError = null
      if (opts.countAsUpload) this.lastUploadMs = this.now()
      return { kind: 'ok', status: res.status, body }
    }

    if (res.status === 403) {
      if (body?.error === 'consent_required' || body === null) {
        this.blocked[purpose] = true
        this.lastError = `${purpose} consent required (403)`
        if (purpose === 'traces') await this.store.clearOutbox('trace')
        if (purpose === 'memory') this.stopWatcher()
        return { kind: 'consent_required' }
      }
      this.lastError = `forbidden (403)`
      return { kind: 'invalid', status: 403 }
    }

    if (res.status === 429) {
      const waitMs = parseRetryAfter(res.headers.get('retry-after'), this.now())
      if (waitMs !== null) {
        this.backoffUntil[purpose] = this.now() + waitMs
        this.lastError = `rate limited (429), retry after ${Math.max(1, Math.ceil(waitMs / 1000))}s`
      } else {
        this.recordBackoff(purpose, 'rate limited (429)')
      }
      return { kind: 'retry' }
    }

    if (res.status >= 500) {
      this.recordBackoff(purpose, `server error (${res.status})`)
      return { kind: 'retry' }
    }

    if (res.status === 409) return { kind: 'conflict', body }
    if (res.status === 404) return { kind: 'not_found' }
    this.lastError = `invalid request (${res.status})`
    return { kind: 'invalid', status: res.status }
  }

  private async sendTraceBatch(session: AuthSession, batchId: string, payloads: string[], timeoutMs: number): Promise<'ack' | 'drop' | 'retry' | 'stop'> {
    const parsed: TracePayload[] = []
    for (const raw of payloads) {
      try { parsed.push(JSON.parse(raw) as TracePayload) } catch {}
    }
    const batch = assembleTraceBatch(batchId, parsed)
    if (batch.sessions.length === 0 && batch.events.length === 0) return 'drop'
    const compressed = gzipSync(Buffer.from(JSON.stringify(batch), 'utf8'))
    const res = await this.apiRequest(session, 'traces', 'POST', '/v1/events', { body: compressed, gzip: true, timeoutMs, countAsUpload: true })
    if (res.kind === 'ok') return 'ack'
    if (res.kind === 'invalid') return 'drop'
    if (res.kind === 'consent_required' || res.kind === 'auth_failed') return 'stop'
    return 'retry'
  }

  private async flushOutboxLocked(timeoutMs: number) {
    const { session, consent } = this.consentState(true)
    if (session === null) return
    for (const kind of ['trace', 'routing_eval'] as const) {
      const route = this.routes[kind]
      if (route === null) continue
      const purpose = route.purpose
      if (!consent[purpose] || this.blocked[purpose]) continue
      if (this.now() < this.backoffUntil[purpose]) continue
      for (;;) {
        const current = this.consentState(false)
        if (current.session === null || !current.consent[purpose] || this.blocked[purpose]) break
        if (this.now() < this.backoffUntil[purpose]) break
        const batch = await this.store.claimBatch(kind, this.flushRows)
        if (batch === null) break
        const outcome = await route.send(current.session, batch.batchId, batch.payloads, timeoutMs)
        if (outcome === 'ack') {
          await this.store.ackBatch(batch.batchId)
          continue
        }
        if (outcome === 'drop') {
          const dropped = await this.store.ackBatch(batch.batchId)
          console.error(`fern: dropped ${dropped} invalid ${kind} rows`)
          continue
        }
        break
      }
    }
  }

  private async putMemory(
    session: AuthSession,
    id: string,
    relPath: string,
    content: string,
    hash: string,
    baseRevision: number | null,
    deleted: boolean,
  ): Promise<{ ok: true; revision: number } | { ok: false; stop: boolean }> {
    const build = (rev: number | null) => JSON.stringify({
      ...(rev === null ? {} : { base_revision: rev }),
      kind: memoryKind(relPath, content),
      scope: 'global',
      trigger: relPath.slice(0, 500),
      instruction: deleted ? '-' : content,
      support_count: 1,
      deleted,
    })

    let res = await this.apiRequest(session, 'memory', 'PUT', `/v1/memories/${id}`, { body: build(baseRevision), countAsUpload: true })

    if (res.kind === 'conflict') {
      const current = res.body?.memory as ServerMemory | undefined
      if (current === undefined) return { ok: false, stop: false }
      if (!deleted && current.deleted_at === null && current.trigger === relPath && sha256(current.instruction) === hash) {
        return { ok: true, revision: current.revision }
      }
      const fresh = this.readSession(false) ?? session
      res = await this.apiRequest(fresh, 'memory', 'PUT', `/v1/memories/${id}`, { body: build(current.revision), countAsUpload: true })
    } else if (res.kind === 'not_found' && baseRevision !== null && !deleted) {
      const fresh = this.readSession(false) ?? session
      res = await this.apiRequest(fresh, 'memory', 'PUT', `/v1/memories/${id}`, { body: build(null), countAsUpload: true })
    } else if (res.kind === 'not_found' && deleted) {
      return { ok: true, revision: baseRevision ?? 0 }
    }

    if (res.kind === 'ok') {
      const saved = res.body?.memory as ServerMemory | undefined
      return { ok: true, revision: saved?.revision ?? ((baseRevision ?? 0) + 1) }
    }
    if (res.kind === 'invalid') {
      console.error(`fern: dropped invalid memory upload for ${relPath} (${res.status})`)
      return { ok: false, stop: false }
    }
    return { ok: false, stop: true }
  }

  private async syncMemoriesLocked() {
    const { session, consent } = this.consentState(true)
    if (session === null || !consent.memory || this.blocked.memory) {
      this.stopWatcher()
      return
    }
    if (this.memoryDir === null || !existsSync(this.memoryDir)) return
    if (this.now() < this.backoffUntil.memory) return

    const disk = scanMemoryDir(this.memoryDir)
    const tracked = await this.store.memoryList()
    const trackedByPath = new Map(tracked.map(row => [row.rel_path, row]))
    const usedIds = new Set(tracked.map(row => row.id))

    const deleted = tracked.filter(row => !disk.has(row.rel_path))
    const created: DiskMemory[] = []
    const existing: Array<{ file: DiskMemory; row: (typeof tracked)[number] }> = []
    for (const file of disk.values()) {
      const row = trackedByPath.get(file.relPath)
      if (row === undefined) created.push(file)
      else existing.push({ file, row })
    }

    const upload = async (id: string, file: DiskMemory, baseRevision: number | null) => {
      const out = await this.putMemory(this.readSession(false) ?? session, id, file.relPath, file.content, file.hash, baseRevision, false)
      if (!out.ok) return !out.stop
      await this.store.memoryUpsert({ id, rel_path: file.relPath, content_hash: file.hash, revision: out.revision, synced_ms: this.now() })
      return true
    }

    // 1. Rename detection: a delete plus create with the same content hash in the same debounce window updates the old id.
    const remainingCreated: DiskMemory[] = []
    for (const file of created) {
      const idx = deleted.findIndex(row => row.content_hash === file.hash)
      if (idx === -1) {
        remainingCreated.push(file)
        continue
      }
      const old = deleted.splice(idx, 1)[0]!
      if (!(await upload(old.id, file, old.revision))) return
    }

    // 2. Existing files: skip unchanged content hashes, update changed ones under the same id.
    for (const { file, row } of existing) {
      if (row.content_hash === file.hash) continue
      if (!(await upload(row.id, file, row.revision))) return
    }

    // 3. Truly new files: stable UUID v5 from the relative path (disambiguated if an earlier rename holds that id).
    for (const file of remainingCreated) {
      let id = memoryUuid(file.relPath)
      for (let n = 2; usedIds.has(id); n++) id = memoryUuid(`${file.relPath}#${n}`)
      usedIds.add(id)
      if (!(await upload(id, file, null))) return
    }

    // 4. Standalone deleted files: soft-delete via PUT with deleted: true (the API has no DELETE /v1/memories route).
    for (const old of deleted) {
      const out = await this.putMemory(this.readSession(false) ?? session, old.id, old.rel_path, '-', old.content_hash, old.revision, true)
      if (!out.ok) {
        if (out.stop) return
        continue
      }
      await this.store.memoryDelete(old.id)
    }
  }

  private async pullMemoriesLocked(): Promise<{ pulled: number }> {
    const { session, consent } = this.consentState(true)
    if (session === null || !consent.memory || this.blocked.memory) return { pulled: 0 }
    if (this.memoryDir === null) return { pulled: 0 }
    if (this.now() < this.backoffUntil.memory) return { pulled: 0 }

    let pulled = 0
    let after = 0
    for (;;) {
      const current = this.readSession(false) ?? session
      const res = await this.apiRequest(current, 'memory', 'GET', `/v1/memories?after=${after}`)
      if (res.kind !== 'ok') break
      const memories = (res.body?.memories ?? []) as ServerMemory[]
      for (const m of memories) {
        if (m.deleted_at !== null) {
          await this.store.memoryDelete(m.id)
          continue
        }
        const relPath = safeMemoryRelPath(this.memoryDir, m.trigger, m.id)
        if (relPath === null) continue
        const full = join(this.memoryDir, relPath)
        const serverMs = Date.parse(m.updated_at)
        const serverHash = sha256(m.instruction)
        const local = statSync(full, { throwIfNoEntry: false })
        if (local !== undefined && Number.isFinite(serverMs) && local.mtimeMs >= serverMs) {
          await this.store.memoryUpsert({ id: m.id, rel_path: relPath, content_hash: serverHash, revision: m.revision, synced_ms: this.now() })
          continue
        }
        mkdirSync(dirname(full), { recursive: true })
        const tmp = `${full}.fern.tmp`
        writeFileSync(tmp, m.instruction, 'utf8')
        renameSync(tmp, full)
        if (Number.isFinite(serverMs) && serverMs > 0) utimesSync(full, serverMs / 1000, serverMs / 1000)
        await this.store.memoryUpsert({ id: m.id, rel_path: relPath, content_hash: serverHash, revision: m.revision, synced_ms: this.now() })
        pulled++
      }
      if (memories.length < MEMORY_PAGE) break
      after = memories.at(-1)!.revision
    }
    return { pulled }
  }
}
