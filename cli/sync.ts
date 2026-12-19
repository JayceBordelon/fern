// The one cloud uploader, owned by the garden daemon. Drains the evaluation outbox, watches and syncs Claude Code
// auto-memory files as revisioned upserts, and pulls remote memories on sign-in and daemon start.
import { Feedback } from './feedback'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, statSync, utimesSync, watch, writeFileSync } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import type { FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { NOTICE_VERSION, SUPABASE, loadSession, renewSession, sessionPath } from './account'
import type { AuthSession, Purpose, Supabase } from './account'
import { memoryUuid, taskUuid } from './outbox'
import type { Verdict } from './outbox'
import type { MemorySyncRow, Store } from './store'

export const FLUSH_MS = 60_000
export const FLUSH_ROWS = 100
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
  name: string
  instruction: string
  revision: number
  updated_at: string
  deleted_at: string | null
}

type DiskMemory = {
  relPath: string
  content: string
  hash: string
}

type ApiResult =
  | { kind: 'ok'; status: number; body: Record<string, unknown> | null }
  | { kind: 'conflict'; body: Record<string, unknown> | null }
  | { kind: 'not_found' }
  | { kind: 'invalid'; status: number }
  | { kind: 'consent_required' }
  | { kind: 'auth_failed' }
  | { kind: 'retry' }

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

function memoryFile(name: string) {
  return name.endsWith('.md') && !name.startsWith('.') && !/[/\\\p{Cc}]/u.test(name) && [...name].length <= 200
}

async function scanMemoryDir(dir: string) {
  const out = new Map<string, DiskMemory>()
  if (!existsSync(dir)) return out
  const walk = async (current: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile() || !memoryFile(entry.name)) continue
      // Only the first 2,000 code points can sync. Abort a partial scan before inferring deletions.
      const file = await open(full, 'r')
      const bytes = Buffer.allocUnsafe(MEMORY_MAX_CHARS * 4)
      let used = 0
      try {
        while (used < bytes.length) {
          const { bytesRead } = await file.read(bytes, used, bytes.length - used, used)
          if (!bytesRead) break
          used += bytesRead
        }
      } finally {
        await file.close()
      }
      const text = bytes.toString('utf8', 0, used)
      if (text.length === 0) continue
      const content = text.length <= MEMORY_MAX_CHARS ? text : [...text].slice(0, MEMORY_MAX_CHARS).join('')
      const relPath = relative(dir, full).split(sep).join('/')
      out.set(relPath, { relPath, content, hash: sha256(content) })
    }
  }
  await walk(dir)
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
  private cursor?: { key: string; after: number; at: number }
  private watcher: FSWatcher | null = null
  private watchedDir: string | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private flushTimer: ReturnType<typeof setInterval> | undefined
  private queue: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly store: Store, opts: SyncOpts = {}) {
    this.sb = opts.sb ?? SUPABASE
    this.flushMs = opts.flushMs ?? FLUSH_MS
    this.flushRows = Math.min(opts.flushRows ?? FLUSH_ROWS, FLUSH_ROWS)
    this.baseBackoffMs = opts.baseBackoffMs ?? BASE_BACKOFF_MS
    this.maxBackoffMs = opts.maxBackoffMs ?? MAX_BACKOFF_MS
    this.debounceMs = opts.debounceMs ?? MEMORY_DEBOUNCE_MS
    this.memoryDir = opts.memoryDir ?? null
    this.now = opts.now ?? Date.now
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
      traces: session?.consent?.traces === true && notice === NOTICE_VERSION,
    }
    const identityChanged = user !== this.lastUser || notice !== this.lastNotice
    for (const purpose of ['memory', 'traces'] as const) {
      if (identityChanged || !consent[purpose] || consent[purpose] !== this.lastConsent[purpose]) {
        this.blocked[purpose] = false
      }
    }
    if (identityChanged || !consent.memory || !consent.traces) this.feedback.select(null)
    this.lastUser = user
    this.lastNotice = notice
    this.lastConsent = consent
    return { session, consent }
  }

  private readonly feedback = new Feedback()

  reviewContext() {
    const { session, consent } = this.consentState()
    const enabled = !!session && consent.traces && !this.blocked.traces
    this.feedback.select(enabled && consent.memory && !this.blocked.memory ? session.user_id : null)
    return enabled ? this.feedback : null
  }

  async queueRoutingEval(run: string, { worker, category, verdict, failure }: Verdict): Promise<boolean> {
    const { session, consent } = this.consentState()
    if (!session || !consent.traces || this.blocked.traces) return false
    const info = await this.store.task(run, worker ?? 'main', verdict)
    const now = this.now()
    const count = await this.store.enqueueOutbox(session.user_id, {
      id: taskUuid(run, worker), occurred_at: new Date(now).toISOString(), category, ...info, verdict, failure,
    }, now)
    if (!this.stopped && count >= this.flushRows) void this.flush()
    return true
  }

  async routingProfile(days: number) {
    const { session, consent } = this.consentState()
    if (!session || !consent.traces || this.blocked.traces) return { profile: [] }
    const res = await this.apiRequest(session, 'traces', 'GET', `/v1/routing-profile?days=${days}`)
    if (res.kind !== 'ok' || !Array.isArray(res.body?.profile)) throw new Error('Could not read the routing profile.')
    return { profile: res.body.profile }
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
        this.ensureWatcher()
        await this.syncMemoriesLocked()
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
        this.ensureWatcher()
        await this.syncMemoriesLocked()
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
    const { session, consent } = this.consentState(true)
    const [waiting, db_bytes] = await Promise.all([session ? this.store.outboxCount(session.user_id) : 0, this.store.dbSize()])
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
    opts: { body?: string; timeoutMs?: number } = {},
  ): Promise<ApiResult> {
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS
    const signal = AbortSignal.timeout(timeoutMs)
    const send = (token: string) => {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` }
      if (opts.body !== undefined) headers['content-type'] = 'application/json'
      return fetch(`${this.sb.url}/functions/v1/api${path}`, {
        method,
        headers,
        body: opts.body,
        redirect: 'error',
        signal,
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
      if (renewed.user_id !== session.user_id || !renewed.consent?.[purpose]) return { kind: 'auth_failed' }
      if (purpose === 'traces' && renewed.consent.notice_version !== NOTICE_VERSION) return { kind: 'auth_failed' }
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
      return { kind: 'ok', status: res.status, body }
    }

    if (res.status === 403) {
      if (body?.error === 'consent_required' || body === null) {
        this.blocked[purpose] = true
        this.lastError = `${purpose} consent required (403)`
        if (purpose === 'traces') await this.store.clearOutbox(session.user_id)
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

  private async flushOutboxLocked(timeoutMs: number) {
    const shutdown = timeoutMs === SHUTDOWN_TIMEOUT_MS
    const deadline = performance.now() + timeoutMs
    for (;;) {
      if (this.stopped && !shutdown) return
      const { session, consent } = this.consentState(true)
      if (!session) return
      const user = session.user_id
      if (!consent.traces || this.blocked.traces) {
        await this.store.clearOutbox(user)
        return
      }
      if (this.now() < this.backoffUntil.traces) return
      const rows = await this.store.outboxBatch(user, this.flushRows)
      if (!rows.length) return
      const body = `[${rows.map(row => row.payload).join(',')}]`
      const remaining = shutdown ? Math.ceil(deadline - performance.now()) : timeoutMs
      if (remaining <= 0) return
      const res = await this.apiRequest(session, 'traces', 'POST', '/v1/evaluations', { body, timeoutMs: remaining })
      if (res.kind === 'ok') {
        if (res.body?.upserted !== rows.length) {
          this.recordBackoff('traces', 'Missing evaluation acknowledgement')
          return
        }
        this.lastUploadMs = this.now()
      } else if (res.kind === 'invalid') {
        console.error(`fern: dropped ${rows.length} invalid evaluations`)
      } else return
      await this.store.clearOutbox(user, rows.at(-1)!.id)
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
      name: basename(relPath),
      instruction: deleted ? '-' : content,
      deleted,
    })

    let res = await this.apiRequest(session, 'memory', 'PUT', `/v1/memories/${id}`, { body: build(baseRevision) })

    if (res.kind === 'conflict') {
      const current = res.body?.memory as ServerMemory | undefined
      if (current === undefined) return { ok: false, stop: false }
      // A conflict is not permission to revive a deletion or delete a newer remote edit.
      if (current.deleted_at !== null) return { ok: true, revision: current.revision }
      if (deleted) {
        this.cursor = undefined
        return { ok: false, stop: false }
      }
      if (current.name === basename(relPath) && sha256(current.instruction) === hash) {
        return { ok: true, revision: current.revision }
      }
      const fresh = this.readSession(false) ?? session
      res = await this.apiRequest(fresh, 'memory', 'PUT', `/v1/memories/${id}`, { body: build(current.revision) })
    } else if (res.kind === 'not_found' && baseRevision !== null && !deleted) {
      const fresh = this.readSession(false) ?? session
      res = await this.apiRequest(fresh, 'memory', 'PUT', `/v1/memories/${id}`, { body: build(null) })
    } else if (res.kind === 'not_found' && deleted) {
      return { ok: true, revision: baseRevision ?? 0 }
    }

    if (res.kind === 'ok') {
      this.lastUploadMs = this.now()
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

    const dir = this.memoryDir
    const disk = await scanMemoryDir(dir).catch(() => {
      this.lastError = 'Could not read the memory directory'
      return null
    })
    if (!disk) return
    if (dir !== this.memoryDir || !existsSync(dir) || this.stopped) return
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
    const byHash = new Map<string, typeof deleted>()
    for (const row of [...deleted].reverse()) {
      const rows = byHash.get(row.content_hash) ?? []
      rows.push(row)
      byHash.set(row.content_hash, rows)
    }
    const renamed = new Set<string>()
    for (const file of created) {
      const old = byHash.get(file.hash)?.pop()
      if (!old) {
        remainingCreated.push(file)
        continue
      }
      renamed.add(old.id)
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
      if (renamed.has(old.id)) continue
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

    const tracked = new Map((await this.store.memoryList()).map(row => [row.id, row]))
    const dir = this.memoryDir
    const key = sha256(JSON.stringify([session.user_id, dir]))
    const cursor = this.cursor
    // A missing file must be restored even if the server has no newer revision.
    const incremental = tracked.size > 0 && cursor?.key === key && Date.now() - cursor.at < 60 * 60_000 &&
      [...tracked.values()].every(row => existsSync(join(dir, row.rel_path)))
    let pulled = 0
    let after = incremental ? cursor.after : 0
    for (;;) {
      const current = this.readSession(false)
      if (!current?.consent?.memory || current.user_id !== session.user_id) break
      const res = await this.apiRequest(current, 'memory', 'GET', `/v1/memories?after=${after}`)
      if (res.kind !== 'ok' || dir !== this.memoryDir || this.stopped) break
      const memories = (res.body?.memories ?? []) as ServerMemory[]
      const changes: (MemorySyncRow | string)[] = []
      for (const m of memories) {
        if (m.deleted_at !== null) {
          // Keep the last synced hash as a local baseline. Only a later edit can revive this file.
          const old = tracked.get(m.id)
          if (old && old.revision < m.revision) {
            changes.push(existsSync(join(dir, old.rel_path)) ? { ...old, revision: m.revision } : m.id)
          }
          continue
        }
        if (!memoryFile(m.name)) continue
        const known = tracked.get(m.id)
        const relPath = known && basename(known.rel_path) === m.name ? known.rel_path : m.name
        const full = join(this.memoryDir, relPath)
        const serverMs = Date.parse(m.updated_at)
        const serverHash = sha256(m.instruction)
        const local = statSync(full, { throwIfNoEntry: false })
        // A file may have more text than the 2,000 characters we just synced.
        if (local && known?.revision === m.revision && known.content_hash === serverHash) continue
        if (local !== undefined && Number.isFinite(serverMs) && local.mtimeMs >= serverMs) {
          changes.push({ id: m.id, rel_path: relPath, content_hash: serverHash, revision: m.revision, synced_ms: this.now() })
          continue
        }
        mkdirSync(dirname(full), { recursive: true })
        const tmp = `${full}.fern.tmp`
        writeFileSync(tmp, m.instruction, 'utf8')
        renameSync(tmp, full)
        if (Number.isFinite(serverMs) && serverMs > 0) utimesSync(full, serverMs / 1000, serverMs / 1000)
        changes.push({ id: m.id, rel_path: relPath, content_hash: serverHash, revision: m.revision, synced_ms: this.now() })
        pulled++
      }
      if (changes.length) await this.store.memoryBatch(changes)
      const last = memories.at(-1)?.revision ?? after
      if (memories.length < MEMORY_PAGE) {
        this.cursor = { key, after: last, at: incremental ? cursor.at : Date.now() }
        break
      }
      if (last <= after) break
      after = last
    }
    return { pulled }
  }
}
