// Dedicated Bun Worker owning the SQLite database so every read and write stays off the daemon's event loop.
import { Database } from 'bun:sqlite'
import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { failureTrace, taskInfo } from './outbox'
import type { Evaluation, TaskInfo, TaskUsage, TraceEvent, Verdict } from './outbox'
import type { Agent, Event, Msg, Run } from './types'

export const RETENTION_MS = 24 * 60 * 60 * 1000
const OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, harness TEXT, label TEXT, started_ms INTEGER, ended_ms INTEGER, tok_in INTEGER DEFAULT 0, tok_out INTEGER DEFAULT 0, n_events INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS agents (run_id TEXT, agent_id TEXT, parent_id TEXT, role TEXT, title TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id));
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, dur_ms INTEGER, tok_in INTEGER, tok_out INTEGER, tok_cache_r INTEGER, tok_cache_w INTEGER, tok_reason INTEGER, fill_pm INTEGER, native_ref TEXT);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq);
CREATE INDEX IF NOT EXISTS events_task ON events (run_id, agent_id, ts_ms, seq);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts_ms);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, task_id TEXT NOT NULL, payload TEXT NOT NULL, created_ms INTEGER NOT NULL, UNIQUE (user_id, task_id));
CREATE INDEX IF NOT EXISTS outbox_created ON outbox (created_ms);
CREATE INDEX IF NOT EXISTS outbox_batch ON outbox (user_id, id);
CREATE TABLE IF NOT EXISTS memory_sync (id TEXT PRIMARY KEY, rel_path TEXT NOT NULL UNIQUE, content_hash TEXT NOT NULL, revision INTEGER NOT NULL, synced_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

const EVENT_COLUMNS = ['run_id', 'agent_id', 'session_id', 'harness', 'kind', 'ts_ms', 'recv_ms', 'dkey', 'tool', 'ok', 'dur_ms', 'tok_in', 'tok_out', 'tok_cache_r', 'tok_cache_w', 'tok_reason', 'fill_pm', 'native_ref', 'harness_version', 'error_code'] as const

export type MemorySyncRow = {
  id: string
  rel_path: string
  content_hash: string
  revision: number
  synced_ms: number
}

export type OutboxRow = { id: number; payload: string }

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
    this.db.transaction(() => {
      // The old queue contains raw events and has no owner. It must never be uploaded.
      const { user_version } = this.db.query('PRAGMA user_version').get() as { user_version: number }
      if (user_version < 4) this.db.exec('DROP TABLE IF EXISTS outbox')
      this.db.exec(SCHEMA)
      if (user_version < 5) {
        this.db.exec('ALTER TABLE events ADD COLUMN harness_version TEXT')
        this.db.exec('ALTER TABLE events ADD COLUMN error_code TEXT')
      }
      if (user_version < 6) {
        this.db.exec('DROP INDEX IF EXISTS events_agent')
        this.db.exec('PRAGMA user_version = 6')
      }
    })()
    const cols = this.db.query('PRAGMA table_info(agents)').all() as Array<{ name: string }>
    if (!cols.some(c => c.name === 'title')) this.db.exec('ALTER TABLE agents ADD COLUMN title TEXT')
    const insertEvent = this.db.query(`INSERT OR IGNORE INTO events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(', ')}) RETURNING seq`)
    const upsertRun = this.db.query('INSERT INTO runs (run_id, harness, label, started_ms) VALUES (?, ?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET harness = excluded.harness')
    const upsertAgent = this.db.query(
      'INSERT INTO agents (run_id, agent_id, parent_id, role, title, family, model, effort, access, first_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, agent_id) DO UPDATE SET role = COALESCE(excluded.role, agents.role), title = COALESCE(excluded.title, agents.title), model = COALESCE(excluded.model, agents.model), effort = COALESCE(excluded.effort, agents.effort)',
    )
    const tally = this.db.query('UPDATE runs SET n_events = n_events + 1, tok_in = tok_in + ?, tok_out = tok_out + ?, ended_ms = MAX(COALESCE(ended_ms, 0), ?) WHERE run_id = ?')
    this.write = this.db.transaction((msgs: readonly Msg[]) => {
      const fresh: Msg[] = []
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
          const row = insertEvent.get(e.run_id, e.agent_id, e.session_id, e.harness, e.kind, e.ts_ms, e.recv_ms, e.dkey,
            e.tool, e.ok, e.dur_ms, e.tok_in, e.tok_out, e.tok_cache_r, e.tok_cache_w, e.tok_reason, e.fill_pm, e.native_ref,
            e.harness_version ?? null, e.error_code ?? null) as { seq: number } | null
          if (row === null) continue
          tally.run(e.tok_in ?? 0, e.tok_out ?? 0, e.ts_ms, e.run_id)
          fresh.push({ event: { ...e, seq: row.seq } })
        } else fresh.push(msg)
      }
      return fresh
    })
  }

  readonly write: (msgs: readonly Msg[]) => Msg[]

  runs(): Run[] {
    return this.db.query('SELECT run_id, harness, label, started_ms FROM runs ORDER BY started_ms').all() as Run[]
  }

  agents(): Agent[] {
    return this.db.query('SELECT run_id, agent_id, parent_id, role, title, family, model, effort, access, first_ms FROM agents').all() as Agent[]
  }

  eventsAfter(seq: number): Event[] {
    return this.db.query('SELECT * FROM events WHERE seq > ? ORDER BY seq').all(seq) as Event[]
  }

  replayStart(run: string | null) {
    const runs = run === null ? this.runs() : this.db.query('SELECT run_id, harness, label, started_ms FROM runs WHERE run_id = ?').all(run) as Run[]
    const agents = run === null ? this.agents() : this.db.query('SELECT * FROM agents WHERE run_id = ?').all(run) as Agent[]
    const { last } = this.db.query('SELECT COALESCE(MAX(seq), 0) AS last FROM events').get() as { last: number }
    return { runs, agents, last }
  }

  replayPage(after: number, last: number, run: string | null) {
    return run === null
      ? this.db.query('SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 512').all(after, last)
      : this.db.query('SELECT * FROM events WHERE run_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 512').all(run, after, last)
  }

  snapshot(seq: number): Snapshot {
    return { runs: this.runs(), agents: this.agents(), events: this.eventsAfter(seq) }
  }

  prune(now: number) {
    const cutoff = now - RETENTION_MS
    this.db.transaction(() => {
      this.db.query('DELETE FROM events WHERE ts_ms < ?').run(cutoff)
      this.db.query('DELETE FROM runs WHERE COALESCE(ended_ms, started_ms) < ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = runs.run_id)').run(cutoff)
      this.db.query('DELETE FROM agents WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = agents.run_id)').run()
      this.db.query('DELETE FROM outbox WHERE created_ms < ?').run(now - OUTBOX_RETENTION_MS)
    })()
    this.db.exec('PRAGMA incremental_vacuum')
    if (this.path !== ':memory:') this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  task(run: string, agent: string, verdict: Verdict['verdict']): TaskInfo {
    // Worker starts have an empty native session id. The run itself names the driver's harness.
    const row = this.db.query(`
      SELECT a.model, a.effort, CASE WHEN a.agent_id = 'main' THEN r.started_ms ELSE a.first_ms END AS started_ms,
        CASE WHEN a.agent_id = 'main' THEN r.harness ELSE
        (SELECT e.harness FROM events e WHERE e.run_id = a.run_id AND e.agent_id = a.agent_id
          AND e.kind = 'agent_start' AND e.session_id = '' ORDER BY seq DESC LIMIT 1) END AS harness
      FROM agents a JOIN runs r USING (run_id) WHERE a.run_id = ? AND a.agent_id = ?
    `).get(run, agent) as { model: string | null; effort: string | null; harness: string | null; started_ms: number } | null
    if (!row?.harness || !row.model) throw new Error('No matching task with a known model in this run.')
    const usage = this.db.query<TaskUsage, [string, string]>("SELECT tok_in, tok_out FROM events WHERE run_id = ? AND agent_id = ? AND kind = 'usage'")
      .iterate(run, agent)
    const info = taskInfo(row.harness, row.model, row.effort, usage)
    if (verdict === 'fail') {
      const events = this.db.query<TraceEvent, [string, string]>(`
        SELECT ts_ms, kind, tool, ok, error_code, tok_in, tok_out, harness_version FROM events
        WHERE run_id = ? AND agent_id = ? ORDER BY ts_ms DESC, seq DESC
      `)
      info.failure_trace = failureTrace(row.started_ms, events.iterate(run, agent))
    }
    return info
  }

  enqueueOutbox(user: string, row: Evaluation, createdMs: number): number {
    // A correction gets a new sequence number so an in-flight acknowledgement cannot delete it.
    this.db.query('INSERT OR REPLACE INTO outbox (user_id, task_id, payload, created_ms) VALUES (?, ?, ?, ?)')
      .run(user, row.id, JSON.stringify(row), createdMs)
    return this.outboxCount(user)
  }

  outboxBatch(user: string, limit: number): OutboxRow[] {
    return this.db.query('SELECT id, payload FROM outbox WHERE user_id = ? ORDER BY id LIMIT ?').all(user, limit) as OutboxRow[]
  }

  clearOutbox(user: string, through: number): number {
    return this.db.query('DELETE FROM outbox WHERE user_id = ? AND id <= ?').run(user, through).changes
  }

  outboxCount(user: string): number {
    return (this.db.query('SELECT COUNT(*) AS n FROM outbox WHERE user_id = ?').get(user) as { n: number }).n
  }

  memoryList(): MemorySyncRow[] {
    return this.db.query('SELECT id, rel_path, content_hash, revision, synced_ms FROM memory_sync ORDER BY rel_path').all() as MemorySyncRow[]
  }

  memoryBatch(rows: (MemorySyncRow | string)[]) {
    this.db.transaction(() => {
      for (const row of rows) {
        if (typeof row === 'string') this.memoryDelete(row)
        else this.memoryUpsert(row)
      }
    })()
  }

  memoryUpsert(row: MemorySyncRow) {
    this.db.query('DELETE FROM memory_sync WHERE rel_path = ? AND id <> ?').run(row.rel_path, row.id)
    this.db.query(
      'INSERT INTO memory_sync (id, rel_path, content_hash, revision, synced_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET rel_path = excluded.rel_path, content_hash = excluded.content_hash, revision = excluded.revision, synced_ms = excluded.synced_ms',
    ).run(row.id, row.rel_path, row.content_hash, row.revision, row.synced_ms)
  }

  memoryDelete(id: string) {
    this.db.query('DELETE FROM memory_sync WHERE id = ?').run(id)
  }

  getMeta(key: string): string | null {
    const row = this.db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null
    return row?.value ?? null
  }

  setMeta(key: string, value: string) {
    this.db.query('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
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
    case 'write': return db.write(args[0] as Msg[])
    case 'runs': return db.runs()
    case 'agents': return db.agents()
    case 'eventsAfter': return db.eventsAfter(args[0] as number)
    case 'replayStart': return db.replayStart(args[0] as string | null)
    case 'replayPage': return db.replayPage(args[0] as number, args[1] as number, args[2] as string | null)
    case 'snapshot': return db.snapshot(args[0] as number)
    case 'prune': return db.prune(args[0] as number)
    case 'task': return db.task(args[0] as string, args[1] as string, args[2] as Verdict['verdict'])
    case 'enqueueOutbox': return db.enqueueOutbox(args[0] as string, args[1] as Evaluation, args[2] as number)
    case 'outboxBatch': return db.outboxBatch(args[0] as string, args[1] as number)
    case 'clearOutbox': return db.clearOutbox(args[0] as string, args[1] as number)
    case 'outboxCount': return db.outboxCount(args[0] as string)
    case 'memoryList': return db.memoryList()
    case 'memoryBatch': return db.memoryBatch(args[0] as (MemorySyncRow | string)[])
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
