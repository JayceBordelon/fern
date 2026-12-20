// The one cloud syncer, owned by the garden daemon. Syncs preferences.json with GET/PUT /v1/preferences,
// loads recent failures from GET /v1/failures for the router, and flushes queued failures to POST /v1/failures
// when share_failures is enabled.
import { statSync, utimesSync } from 'node:fs'
import { NOTICE_VERSION, SUPABASE, loadSession, parseRemotePref, renewSession, sessionPath } from './account'
import type { AuthSession, Supabase } from './account'
import { loadPrefSync, prefPath, savePref } from './config'
import type { Pref } from './config'
import { toRouterFailure } from './failures'
import type { FailureRecord } from './failures'
import { FAILURE_WINDOW_DAYS, failureCutoff } from './router'
import type { Failure as RouterFailure } from './router'
import type { Store } from './store'

export const FLUSH_MS = 60_000
export const FLUSH_ROWS = 100
export const BASE_BACKOFF_MS = 2_000
export const MAX_BACKOFF_MS = 10 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const SHUTDOWN_TIMEOUT_MS = 2_000

export type SyncStatus = {
  share_failures: boolean
  blocked: boolean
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
  now?: () => number
}

type ApiResult =
  | { kind: 'ok'; status: number; body: Record<string, unknown> | null }
  | { kind: 'not_found' }
  | { kind: 'invalid'; status: number }
  | { kind: 'sharing_disabled' }
  | { kind: 'auth_failed' }
  | { kind: 'retry' }

function parseRetryAfter(header: string | null, now: number): number | null {
  if (header === null) return null
  const trimmed = header.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.ceil(Number(trimmed) * 1000))
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

export class Syncer {
  private readonly sb: Supabase
  private readonly flushMs: number
  private readonly flushRows: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => number

  private sessionCache: { stamp: string; value: AuthSession | null } | null = null
  private prefCache: { stamp: string; value: Pref | null } | null = null
  private lastUser: string | null = null
  private lastNotice: number | null = null
  private lastShare = false
  private blocked = false
  private backoffCount = 0
  private backoffUntil = 0
  private lastUploadMs: number | null = null
  private lastError: string | null = null

  private recent = new Map<string, RouterFailure>()
  private loaded = false
  private loading: Promise<unknown> = Promise.resolve()
  private flushTimer: ReturnType<typeof setInterval> | undefined
  private queue: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly store: Store, opts: SyncOpts = {}) {
    this.sb = opts.sb ?? SUPABASE
    this.flushMs = opts.flushMs ?? FLUSH_MS
    this.flushRows = Math.min(opts.flushRows ?? FLUSH_ROWS, FLUSH_ROWS)
    this.baseBackoffMs = opts.baseBackoffMs ?? BASE_BACKOFF_MS
    this.maxBackoffMs = opts.maxBackoffMs ?? MAX_BACKOFF_MS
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

  private readPref(force = false): Pref | null {
    const st = statSync(prefPath(), { throwIfNoEntry: false })
    const stamp = st === undefined ? 'missing' : `${st.ino}:${st.mtimeMs}:${st.size}`
    if (!force && this.prefCache !== null && this.prefCache.stamp === stamp) return this.prefCache.value
    let value: Pref | null = null
    if (st !== undefined) {
      try { value = loadPrefSync() } catch { value = null }
    }
    this.prefCache = { stamp, value }
    return value
  }

  private sharingState(force = false) {
    const session = this.readSession(force)
    const pref = this.readPref(force)
    const user = session?.user_id ?? null
    const notice = session?.notice_version ?? null
    const share = session !== null && notice === NOTICE_VERSION && pref?.share_failures === true
    const changed = user !== this.lastUser || notice !== this.lastNotice || share !== this.lastShare
    if (changed) {
      this.blocked = false
      if (user !== this.lastUser) {
        this.recent.clear()
        this.loaded = false
        this.backoffCount = this.backoffUntil = 0
        this.lastError = this.lastUploadMs = null
      }
    }
    this.lastUser = user
    this.lastNotice = notice
    this.lastShare = share
    return { session, pref, share }
  }

  async failures() {
    await this.loading
    this.sharingState()
    const cutoff = failureCutoff(this.now())
    for (const [id, f] of this.recent) if (f.at < cutoff && !(f.quotaUntil && f.quotaUntil > this.now())) this.recent.delete(id)
    return [...this.recent.values()]
  }

  async counts() {
    const failures = await this.failures()
    const count = (blame: RouterFailure['blame']) => {
      const totals = new Map<string, number>()
      for (const f of failures) if (f.blame === blame) totals.set(f.model, (totals.get(f.model) ?? 0) + 1)
      return Object.fromEntries(totals)
    }
    return { days: FAILURE_WINDOW_DAYS, workers: count('worker'), drivers: count('orchestrator') }
  }

  noteFailure(failure: RouterFailure, id: string) {
    this.sharingState()
    this.recent.set(id, failure)
  }

  sharingUser() {
    const { session, share } = this.sharingState()
    return session && share && !this.blocked ? session.user_id : null
  }

  async queueFailure(record: FailureRecord, user: string): Promise<boolean> {
    if (this.sharingUser() !== user) return false
    await this.store.enqueueOutbox(user, record.id, JSON.stringify(record), this.now())
    if (!this.stopped) void this.flush()
    return true
  }

  start() {
    this.stopped = false
    this.flushTimer = setInterval(() => void this.tick(), this.flushMs)
    this.flushTimer.unref()
    void this.pull().then(() => this.flush()).catch(error => console.error('fern: sync failed', error))
  }

  pull(): Promise<{ preferences: boolean; failures: number }> {
    let result = { preferences: false, failures: 0 }
    const pull = this.enqueue(async () => {
      this.sharingState(true)
      const preferences = await this.pullPreferencesLocked().catch(error => {
        console.error('fern: could not sync preferences', error)
        return false
      })
      const failures = this.loaded ? 0 : await this.loadFailuresLocked()
      result = { preferences, failures }
    })
    this.loading = this.queue
    return pull.then(() => result)
  }

  flush(opts: { shutdown?: boolean } = {}): Promise<void> {
    return this.enqueue(() => this.flushOutboxLocked(opts.shutdown ? SHUTDOWN_TIMEOUT_MS : REQUEST_TIMEOUT_MS))
  }

  async status(): Promise<SyncStatus> {
    const { session, share } = this.sharingState(true)
    const [waiting, db_bytes] = await Promise.all([session ? this.store.outboxCount(session.user_id) : 0, this.store.dbSize()])
    return {
      share_failures: share,
      blocked: this.blocked,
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
    await this.enqueue(() => this.flushOutboxLocked(SHUTDOWN_TIMEOUT_MS))
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work, work)
    this.queue = next.catch(() => {})
    return next
  }

  private async tick() {
    if (this.stopped) return
    await this.enqueue(() => this.flushOutboxLocked(REQUEST_TIMEOUT_MS))
  }

  private recordBackoff(error: string) {
    const count = ++this.backoffCount
    const delay = Math.min(this.baseBackoffMs * 2 ** (count - 1), this.maxBackoffMs)
    this.backoffUntil = this.now() + delay
    this.lastError = error
  }

  private async apiRequest(
    session: AuthSession,
    method: 'GET' | 'POST',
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
      this.recordBackoff((error as Error).message || 'network error')
      return { kind: 'retry' }
    }

    if (res.status === 401) {
      const renewed = await renewSession(Infinity, this.now, this.sb).catch(() => session)
      this.sessionCache = null
      if (renewed === null) {
        this.lastError = 'sign-in expired'
        return { kind: 'auth_failed' }
      }
      if (renewed.user_id !== session.user_id) return { kind: 'auth_failed' }
      if (renewed.access_token === session.access_token) {
        this.recordBackoff('unauthorized (401)')
        return { kind: 'retry' }
      }
      try {
        res = await send(renewed.access_token)
      } catch (error) {
        this.recordBackoff((error as Error).message || 'network error')
        return { kind: 'retry' }
      }
      if (res.status === 401) {
        this.recordBackoff('unauthorized (401)')
        return { kind: 'retry' }
      }
    }

    const body = await res.json().catch(() => null) as Record<string, unknown> | null

    if (res.ok) {
      this.backoffCount = 0
      this.backoffUntil = 0
      this.lastError = null
      return { kind: 'ok', status: res.status, body }
    }

    if (res.status === 403) {
      if (body?.error === 'sharing_disabled' || body === null) {
        this.blocked = true
        this.lastError = 'failure sharing disabled (403)'
        await this.store.clearOutbox(session.user_id)
        return { kind: 'sharing_disabled' }
      }
      this.lastError = 'forbidden (403)'
      return { kind: 'invalid', status: 403 }
    }

    if (res.status === 429) {
      const waitMs = parseRetryAfter(res.headers.get('retry-after'), this.now())
      if (waitMs !== null) {
        this.backoffUntil = this.now() + waitMs
        this.lastError = `rate limited (429), retry after ${Math.max(1, Math.ceil(waitMs / 1000))}s`
      } else {
        this.recordBackoff('rate limited (429)')
      }
      return { kind: 'retry' }
    }

    if (res.status >= 500) {
      this.recordBackoff(`server error (${res.status})`)
      return { kind: 'retry' }
    }

    if (res.status === 404) return { kind: 'not_found' }
    this.lastError = `invalid request (${res.status})`
    return { kind: 'invalid', status: res.status }
  }

  private async pullPreferencesLocked(): Promise<boolean> {
    const session = this.readSession(true)
    if (!session || session.notice_version !== NOTICE_VERSION || this.now() < this.backoffUntil) return false
    const res = await this.apiRequest(session, 'GET', '/v1/preferences')
    if (res.kind !== 'ok' || res.body === null) return false
    const remote = parseRemotePref(res.body)
    const updatedAt = Date.parse(remote.updated_at)
    if (this.sharingState().session?.user_id !== session.user_id) return false
    const local = statSync(prefPath(), { throwIfNoEntry: false })
    if (local && local.mtimeMs >= updatedAt) return false
    await savePref(remote.document)
    utimesSync(prefPath(), updatedAt / 1000, updatedAt / 1000)
    this.prefCache = null
    return true
  }

  private async loadFailuresLocked(): Promise<number> {
    const session = this.readSession(true)
    if (!session || session.notice_version !== NOTICE_VERSION || this.now() < this.backoffUntil) return 0
    const since = new Date(failureCutoff(this.now())).toISOString()
    const res = await this.apiRequest(session, 'GET', `/v1/failures?since=${encodeURIComponent(since)}`)
    if (res.kind !== 'ok' || !Array.isArray(res.body?.failures)) return 0
    if (this.sharingState().session?.user_id !== session.user_id) return 0
    let loaded = 0
    for (const row of res.body.failures) {
      if (typeof row !== 'object' || row === null || typeof row.id !== 'string') continue
      const mapped = toRouterFailure(row)
      if (mapped !== null && !this.recent.has(row.id)) {
        this.recent.set(row.id, mapped)
        loaded++
      }
    }
    this.loaded = true
    return loaded
  }

  private async flushOutboxLocked(timeoutMs: number) {
    const shutdown = timeoutMs === SHUTDOWN_TIMEOUT_MS
    const deadline = performance.now() + timeoutMs
    let batch = this.flushRows
    for (;;) {
      if (this.stopped && !shutdown) return
      const { session, share } = this.sharingState(true)
      if (!session) return
      const user = session.user_id
      if (!share || this.blocked) {
        await this.store.clearOutbox(user)
        return
      }
      if (this.now() < this.backoffUntil) return
      const rows = await this.store.outboxBatch(user, batch)
      if (!rows.length) return
      const body = `[${rows.map(row => row.payload).join(',')}]`
      const remaining = shutdown ? Math.ceil(deadline - performance.now()) : timeoutMs
      if (remaining <= 0) return
      const res = await this.apiRequest(session, 'POST', '/v1/failures', { body, timeoutMs: remaining })
      if (res.kind === 'ok') {
        if (res.status !== 202 || typeof res.body?.accepted !== 'number') {
          this.recordBackoff('Missing failure acknowledgement')
          return
        }
        this.lastUploadMs = this.now()
      } else if (res.kind === 'invalid') {
        // Isolate an invalid row or split a batch over the API byte limit.
        if (rows.length > 1) {
          batch = Math.floor(rows.length / 2)
          continue
        }
        console.error(`fern: dropped invalid failure (${res.status})`)
      } else return
      await this.store.clearOutbox(user, rows.at(-1)!.id)
      batch = this.flushRows
    }
  }
}
