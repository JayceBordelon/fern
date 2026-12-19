// Dedicated Bun Worker owning the SQLite database so every read and write stays off the daemon's event loop.
import { Database } from 'bun:sqlite'
import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { buildDoing } from './failures'
import type { DoingStep, TraceEvent } from './failures'
import type { Agent, Event, Msg, ReplayEvent, Run } from './types'

export const RETENTION_MS = 24 * 60 * 60 * 1000
const OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, harness TEXT, started_ms INTEGER);
CREATE TABLE IF NOT EXISTS agents (run_id TEXT, agent_id TEXT, role TEXT, title TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id));
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, tok_in INTEGER, tok_out INTEGER, fill_pm INTEGER, harness_version TEXT, error_code TEXT);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq);
CREATE INDEX IF NOT EXISTS events_task ON events (run_id, agent_id, ts_ms, seq);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts_ms);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, task_id TEXT NOT NULL, payload TEXT NOT NULL, created_ms INTEGER NOT NULL, UNIQUE (user_id, task_id));
CREATE INDEX IF NOT EXISTS outbox_created ON outbox (created_ms);
CREATE INDEX IF NOT EXISTS outbox_batch ON outbox (user_id, id);
`

const EVENT_COLUMNS = ['run_id', 'agent_id', 'session_id', 'harness', 'kind', 'ts_ms', 'recv_ms', 'dkey', 'tool', 'ok', 'tok_in', 'tok_out', 'fill_pm', 'harness_version', 'error_code'] as const
const REPLAY_COLUMNS = 'seq, run_id, agent_id, harness, kind, ts_ms, recv_ms, ok, fill_pm'

export type OutboxRow = { id: number; payload: string }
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
    this.migrate()

    const insertEvent = this.db.query(`INSERT OR IGNORE INTO events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(', ')}) RETURNING seq`)
    const upsertRun = this.db.query('INSERT INTO runs (run_id, harness, started_ms) VALUES (?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET harness = excluded.harness')
    const upsertAgent = this.db.query(
      'INSERT INTO agents (run_id, agent_id, role, title, family, model, effort, access, first_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, agent_id) DO UPDATE SET role = COALESCE(excluded.role, agents.role), title = COALESCE(excluded.title, agents.title), model = COALESCE(excluded.model, agents.model), effort = COALESCE(excluded.effort, agents.effort)',
    )
    this.write = this.db.transaction((msgs: readonly Msg[]) => {
      const fresh: Msg[] = []
      for (const msg of msgs) {
        if ('run' in msg) {
          const r = msg.run
          upsertRun.run(r.run_id, r.harness, r.started_ms)
          fresh.push(msg)
        } else if ('agent' in msg) {
          const a = msg.agent
          upsertAgent.run(a.run_id, a.agent_id, a.role, a.title ?? null, a.family, a.model, a.effort, a.access, a.first_ms)
          fresh.push(msg)
        } else if ('event' in msg) {
          const e = msg.event
          const row = insertEvent.get(e.run_id, e.agent_id, e.session_id, e.harness, e.kind, e.ts_ms, e.recv_ms, e.dkey,
            e.tool, e.ok, e.tok_in, e.tok_out, e.fill_pm, e.harness_version ?? null, e.error_code ?? null) as { seq: number } | null
          if (row === null) continue
          fresh.push({ event: { ...e, seq: row.seq } })
        } else fresh.push(msg)
      }
      return fresh
    })
  }

  private migrate() {
    this.db.transaction(() => {
      const { user_version } = this.db.query('PRAGMA user_version').get() as { user_version: number }
      if (user_version === 0) {
        this.db.exec(SCHEMA)
        this.db.exec('PRAGMA user_version = 7')
        return
      }
      if (user_version >= 7) return
      const hasTable = (name: string) =>
        this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
      const colsOf = (name: string) =>
        new Set((this.db.query(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map(c => c.name))

      // Drop removed tables and old evaluation outbox rows so they can never be posted to /v1/failures.
      this.db.exec('DROP TABLE IF EXISTS memory_sync')
      this.db.exec('DROP TABLE IF EXISTS meta')
      this.db.exec('DROP TABLE IF EXISTS outbox')
      this.db.exec('DROP INDEX IF EXISTS events_agent')

      if (hasTable('runs')) {
        this.db.exec('CREATE TABLE runs_new (run_id TEXT PRIMARY KEY, harness TEXT, started_ms INTEGER)')
        this.db.exec('INSERT INTO runs_new (run_id, harness, started_ms) SELECT run_id, harness, started_ms FROM runs')
        this.db.exec('DROP TABLE runs')
        this.db.exec('ALTER TABLE runs_new RENAME TO runs')
      }
      if (hasTable('agents')) {
        const cols = colsOf('agents')
        const title = cols.has('title') ? 'title' : 'NULL'
        this.db.exec('CREATE TABLE agents_new (run_id TEXT, agent_id TEXT, role TEXT, title TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id))')
        this.db.exec(`INSERT INTO agents_new (run_id, agent_id, role, title, family, model, effort, access, first_ms) SELECT run_id, agent_id, role, ${title}, family, model, effort, access, first_ms FROM agents`)
        this.db.exec('DROP TABLE agents')
        this.db.exec('ALTER TABLE agents_new RENAME TO agents')
      }
      if (hasTable('events')) {
        const cols = colsOf('events')
        const hv = cols.has('harness_version') ? 'harness_version' : 'NULL'
        const ec = cols.has('error_code') ? 'error_code' : 'NULL'
        this.db.exec('CREATE TABLE events_new (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, tok_in INTEGER, tok_out INTEGER, fill_pm INTEGER, harness_version TEXT, error_code TEXT)')
        this.db.exec(`INSERT INTO events_new (seq, run_id, agent_id, session_id, harness, kind, ts_ms, recv_ms, dkey, tool, ok, tok_in, tok_out, fill_pm, harness_version, error_code) SELECT seq, run_id, agent_id, session_id, harness, kind, ts_ms, recv_ms, dkey, tool, ok, tok_in, tok_out, fill_pm, ${hv}, ${ec} FROM events`)
        this.db.exec('DROP TABLE events')
        this.db.exec('ALTER TABLE events_new RENAME TO events')
      }
      this.db.exec(SCHEMA)
      this.db.exec('PRAGMA user_version = 7')
    })()
  }

  readonly write: (msgs: readonly Msg[]) => Msg[]

  runs(): Run[] {
    return this.db.query('SELECT run_id, harness, started_ms FROM runs ORDER BY started_ms').all() as Run[]
  }

  agents(): Agent[] {
    return this.db.query('SELECT run_id, agent_id, role, title, family, model, effort, access, first_ms FROM agents').all() as Agent[]
  }

  eventsAfter(seq: number): Event[] {
    return this.db.query('SELECT * FROM events WHERE seq > ? ORDER BY seq').all(seq) as Event[]
  }

  replayStart(run: string | null) {
    const runs = run === null ? this.runs() : this.db.query('SELECT run_id, harness, started_ms FROM runs WHERE run_id = ?').all(run) as Run[]
    const agents = run === null ? this.agents() : this.db.query('SELECT run_id, agent_id, role, title, family, model, effort, access, first_ms FROM agents WHERE run_id = ?').all(run) as Agent[]
    const { last } = this.db.query('SELECT COALESCE(MAX(seq), 0) AS last FROM events').get() as { last: number }
    return { runs, agents, last }
  }

  replayPage(after: number, last: number, run: string | null): ReplayEvent[] {
    return (run === null
      ? this.db.query(`SELECT ${REPLAY_COLUMNS} FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 512`).all(after, last)
      : this.db.query(`SELECT ${REPLAY_COLUMNS} FROM events WHERE run_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 512`).all(run, after, last)) as ReplayEvent[]
  }

  prune(now: number, keep: readonly string[] = []) {
    const cutoff = now - RETENTION_MS
    this.db.transaction(() => {
      this.db.query('DELETE FROM events WHERE ts_ms < ?').run(cutoff)
      if (keep.length === 0) {
        this.db.query('DELETE FROM runs WHERE started_ms < ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = runs.run_id)').run(cutoff)
      } else {
        const placeholders = keep.map(() => '?').join(', ')
        this.db.query(`DELETE FROM runs WHERE started_ms < ? AND run_id NOT IN (${placeholders}) AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = runs.run_id)`).run(cutoff, ...keep)
      }
      this.db.query('DELETE FROM agents WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = agents.run_id)').run()
      this.db.query('DELETE FROM outbox WHERE created_ms < ?').run(now - OUTBOX_RETENTION_MS)
    })()
    this.db.exec('PRAGMA incremental_vacuum')
    if (this.path !== ':memory:') this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  agentTrace(run: string, agent: string, startMs: number): { harness_version: string | null; doing: DoingStep[] } {
    const events = this.db.query<TraceEvent, [string, string]>(`
      SELECT ts_ms, kind, tool, ok, error_code, harness_version FROM events
      WHERE run_id = ? AND agent_id = ? ORDER BY ts_ms DESC, seq DESC
    `)
    return buildDoing(startMs, events.iterate(run, agent))
  }

  enqueueOutbox(user: string, id: string, payload: string, createdMs: number): number {
    this.db.query('INSERT OR REPLACE INTO outbox (user_id, task_id, payload, created_ms) VALUES (?, ?, ?, ?)')
      .run(user, id, payload, createdMs)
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
    case 'prune': return db.prune(args[0] as number, args[1] as readonly string[])
    case 'agentTrace': return db.agentTrace(args[0] as string, args[1] as string, args[2] as number)
    case 'enqueueOutbox': return db.enqueueOutbox(args[0] as string, args[1] as string, args[2] as string, args[3] as number)
    case 'outboxBatch': return db.outboxBatch(args[0] as string, args[1] as number)
    case 'clearOutbox': return db.clearOutbox(args[0] as string, args[1] as number)
    case 'outboxCount': return db.outboxCount(args[0] as string)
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
