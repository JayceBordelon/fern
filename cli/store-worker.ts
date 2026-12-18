// Dedicated Bun Worker owning the SQLite database so every read and write stays off the daemon's event loop.
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { tracePayload } from './outbox'
import type { OutboxKind } from './outbox'
import type { Agent, Event, Msg, Run } from './types'

export const RETENTION_MS = 24 * 60 * 60 * 1000
const OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, harness TEXT, label TEXT, started_ms INTEGER, ended_ms INTEGER, tok_in INTEGER DEFAULT 0, tok_out INTEGER DEFAULT 0, n_events INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS agents (run_id TEXT, agent_id TEXT, parent_id TEXT, role TEXT, title TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id));
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, dur_ms INTEGER, tok_in INTEGER, tok_out INTEGER, tok_cache_r INTEGER, tok_cache_w INTEGER, tok_reason INTEGER, fill_pm INTEGER, native_ref TEXT);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq);
CREATE INDEX IF NOT EXISTS events_agent ON events (agent_id, seq);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts_ms);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, batch_id TEXT, created_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS outbox_kind_batch ON outbox (kind, batch_id, id);
CREATE TABLE IF NOT EXISTS memory_sync (id TEXT PRIMARY KEY, rel_path TEXT NOT NULL UNIQUE, content_hash TEXT NOT NULL, revision INTEGER NOT NULL, synced_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

const EVENT_COLUMNS = ['run_id', 'agent_id', 'session_id', 'harness', 'kind', 'ts_ms', 'recv_ms', 'dkey', 'tool', 'ok', 'dur_ms', 'tok_in', 'tok_out', 'tok_cache_r', 'tok_cache_w', 'tok_reason', 'fill_pm', 'native_ref'] as const

export type MemorySyncRow = {
  id: string
  rel_path: string
  content_hash: string
  revision: number
  synced_ms: number
}

export type OutboxBatch = {
  batchId: string
  payloads: string[]
}

export type Snapshot = {
  runs: Run[]
  agents: Agent[]
  events: Event[]
}

export type WorkerReq = { id: number; op: string; args: unknown[] }
export type WorkerRes = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string }

class StoreDb {
  private db: Database
  private readonly path: string

  constructor(path: string) {
    this.path = path
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec(SCHEMA)
    const cols = this.db.query('PRAGMA table_info(agents)').all() as Array<{ name: string }>
    if (!cols.some(c => c.name === 'title')) this.db.exec('ALTER TABLE agents ADD COLUMN title TEXT')
    this.db.exec('PRAGMA user_version = 3')
  }

  write(msgs: readonly Msg[], queueTraces = false): Msg[] {
    const insertEvent = this.db.prepare(`INSERT OR IGNORE INTO events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(', ')}) RETURNING seq`)
    const upsertRun = this.db.prepare('INSERT INTO runs (run_id, harness, label, started_ms) VALUES (?, ?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET harness = excluded.harness')
    const upsertAgent = this.db.prepare(
      'INSERT INTO agents (run_id, agent_id, parent_id, role, title, family, model, effort, access, first_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, agent_id) DO UPDATE SET role = COALESCE(excluded.role, agents.role), title = COALESCE(excluded.title, agents.title), model = COALESCE(excluded.model, agents.model), effort = COALESCE(excluded.effort, agents.effort)',
    )
    const tally = this.db.prepare('UPDATE runs SET n_events = n_events + 1, tok_in = tok_in + ?, tok_out = tok_out + ?, ended_ms = MAX(COALESCE(ended_ms, 0), ?) WHERE run_id = ?')
    const getRun = this.db.prepare('SELECT run_id, harness, label, started_ms FROM runs WHERE run_id = ?')
    const getAgent = this.db.prepare('SELECT run_id, agent_id, parent_id, role, title, family, model, effort, access, first_ms FROM agents WHERE run_id = ? AND agent_id = ?')
    const insertOutbox = this.db.prepare('INSERT INTO outbox (kind, payload, created_ms) VALUES (?, ?, ?)')
    const fresh: Msg[] = []
    this.db.transaction(() => {
      for (const msg of msgs) {
        if ('run' in msg) {
          const r = msg.run
          upsertRun.run(r.run_id, r.harness, r.label, r.started_ms)
          fresh.push(msg)
        } else if ('agent' in msg) {
          const a = msg.agent
          upsertAgent.run(a.run_id, a.agent_id, a.parent_id, a.role, a.title ?? null, a.family, a.model, a.effort, a.access, a.first_ms)
          fresh.push(msg)
        } else if ('event' in msg) {
          const e = msg.event
          const row = insertEvent.get(...EVENT_COLUMNS.map(key => e[key])) as { seq: number } | null
          if (row === null) continue
          tally.run(e.tok_in ?? 0, e.tok_out ?? 0, e.ts_ms, e.run_id)
          if (queueTraces) {
            const run = getRun.get(e.run_id) as Run | null
            const agent = getAgent.get(e.run_id, e.agent_id) as Agent | null
            const parent = agent?.parent_id ? (getAgent.get(e.run_id, agent.parent_id) as Agent | null) : null
            const payload = tracePayload(e, row.seq, agent, run, parent)
            if (payload !== null) insertOutbox.run('trace', JSON.stringify(payload), e.recv_ms)
          }
          fresh.push({ event: { ...e, seq: row.seq } })
        } else fresh.push(msg)
      }
    })()
    return fresh
  }

  runs(): Run[] {
    return this.db.query('SELECT run_id, harness, label, started_ms FROM runs ORDER BY started_ms').all() as Run[]
  }

  agents(): Agent[] {
    return this.db.query('SELECT run_id, agent_id, parent_id, role, title, family, model, effort, access, first_ms FROM agents').all() as Agent[]
  }

  eventsAfter(seq: number): Event[] {
    return this.db.query('SELECT * FROM events WHERE seq > ? ORDER BY seq').all(seq) as Event[]
  }

  snapshot(seq: number): Snapshot {
    return { runs: this.runs(), agents: this.agents(), events: this.eventsAfter(seq) }
  }

  prune(now: number) {
    const cutoff = now - RETENTION_MS
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM events WHERE ts_ms < ?').run(cutoff)
      this.db.prepare('DELETE FROM runs WHERE COALESCE(ended_ms, started_ms) < ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = runs.run_id)').run(cutoff)
      this.db.prepare('DELETE FROM agents WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = agents.run_id)').run()
      this.db.prepare('DELETE FROM outbox WHERE created_ms < ?').run(now - OUTBOX_RETENTION_MS)
    })()
    this.db.exec('PRAGMA incremental_vacuum')
    if (this.path !== ':memory:') this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  enqueueOutbox(kind: OutboxKind, payload: string, createdMs: number): number {
    const row = this.db.prepare('INSERT INTO outbox (kind, payload, created_ms) VALUES (?, ?, ?) RETURNING id').get(kind, payload, createdMs) as { id: number }
    return row.id
  }

  // Reuses any in-flight batch id for this kind before claiming a fresh batch, so retries keep the same receipt.
  claimBatch(kind: OutboxKind, limit: number): OutboxBatch | null {
    const existing = this.db.prepare('SELECT batch_id FROM outbox WHERE kind = ? AND batch_id IS NOT NULL ORDER BY id LIMIT 1').get(kind) as { batch_id: string } | null
    if (existing !== null) {
      const rows = this.db.prepare('SELECT payload FROM outbox WHERE batch_id = ? ORDER BY id').all(existing.batch_id) as Array<{ payload: string }>
      if (rows.length > 0) return { batchId: existing.batch_id, payloads: rows.map(r => r.payload) }
    }
    const pending = this.db.prepare('SELECT id, payload FROM outbox WHERE kind = ? AND batch_id IS NULL ORDER BY id LIMIT ?').all(kind, limit) as Array<{ id: number; payload: string }>
    if (pending.length === 0) return null
    const batchId = randomUUID().toLowerCase()
    const tag = this.db.prepare('UPDATE outbox SET batch_id = ? WHERE id = ?')
    this.db.transaction(() => {
      for (const row of pending) tag.run(batchId, row.id)
    })()
    return { batchId, payloads: pending.map(r => r.payload) }
  }

  ackBatch(batchId: string): number {
    return this.db.prepare('DELETE FROM outbox WHERE batch_id = ?').run(batchId).changes
  }

  clearOutbox(kind: OutboxKind): number {
    return this.db.prepare('DELETE FROM outbox WHERE kind = ?').run(kind).changes
  }

  outboxCount(kind?: OutboxKind): number {
    const row = kind === undefined
      ? (this.db.query('SELECT COUNT(*) AS n FROM outbox').get() as { n: number })
      : (this.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE kind = ?').get(kind) as { n: number })
    return row.n
  }

  memoryList(): MemorySyncRow[] {
    return this.db.query('SELECT id, rel_path, content_hash, revision, synced_ms FROM memory_sync ORDER BY rel_path').all() as MemorySyncRow[]
  }

  memoryUpsert(row: MemorySyncRow) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM memory_sync WHERE rel_path = ? AND id <> ?').run(row.rel_path, row.id)
      this.db.prepare(
        'INSERT INTO memory_sync (id, rel_path, content_hash, revision, synced_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET rel_path = excluded.rel_path, content_hash = excluded.content_hash, revision = excluded.revision, synced_ms = excluded.synced_ms',
      ).run(row.id, row.rel_path, row.content_hash, row.revision, row.synced_ms)
    })()
  }

  memoryDelete(id: string) {
    this.db.prepare('DELETE FROM memory_sync WHERE id = ?').run(id)
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null
    return row?.value ?? null
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  dbSize(): number {
    if (this.path === ':memory:') {
      const count = (this.db.query('PRAGMA page_count').get() as { page_count: number }).page_count
      const size = (this.db.query('PRAGMA page_size').get() as { page_size: number }).page_size
      return count * size
    }
    let total = 0
    for (const file of [this.path, `${this.path}-wal`, `${this.path}-shm`]) {
      total += statSync(file, { throwIfNoEntry: false })?.size ?? 0
    }
    return total
  }

  close() {
    this.db.close()
  }
}

declare const self: Worker

let db: StoreDb | null = null

function dispatch(op: string, args: unknown[]): unknown {
  if (op === 'open') {
    db = new StoreDb(args[0] as string)
    return null
  }
  if (db === null) throw new Error('store is not open')
  switch (op) {
    case 'write': return db.write(args[0] as Msg[], args[1] as boolean | undefined)
    case 'runs': return db.runs()
    case 'agents': return db.agents()
    case 'eventsAfter': return db.eventsAfter(args[0] as number)
    case 'snapshot': return db.snapshot(args[0] as number)
    case 'prune': return db.prune(args[0] as number)
    case 'enqueueOutbox': return db.enqueueOutbox(args[0] as OutboxKind, args[1] as string, args[2] as number)
    case 'claimBatch': return db.claimBatch(args[0] as OutboxKind, args[1] as number)
    case 'ackBatch': return db.ackBatch(args[0] as string)
    case 'clearOutbox': return db.clearOutbox(args[0] as OutboxKind)
    case 'outboxCount': return db.outboxCount(args[0] as OutboxKind | undefined)
    case 'memoryList': return db.memoryList()
    case 'memoryUpsert': return db.memoryUpsert(args[0] as MemorySyncRow)
    case 'memoryDelete': return db.memoryDelete(args[0] as string)
    case 'getMeta': return db.getMeta(args[0] as string)
    case 'setMeta': return db.setMeta(args[0] as string, args[1] as string)
    case 'dbSize': return db.dbSize()
    case 'close': {
      db.close()
      db = null
      return null
    }
    default: throw new Error(`unknown store op: ${op}`)
  }
}

self.onmessage = (event: MessageEvent<WorkerReq>) => {
  const { id, op, args } = event.data
  try {
    const result = dispatch(op, args)
    self.postMessage({ id, ok: true, result } satisfies WorkerRes)
  } catch (error) {
    self.postMessage({ id, ok: false, error: (error as Error).message } satisfies WorkerRes)
  }
}
