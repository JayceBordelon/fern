// The one Fern log: a SQLite file the garden daemon alone writes and reads. Metadata only: ids, names, models,
// token counts, durations and outcomes. Events older than 30 days are dropped, runs keep their totals.
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Agent, Event, Msg, Run } from './types'

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, harness TEXT, label TEXT, started_ms INTEGER, ended_ms INTEGER, tok_in INTEGER DEFAULT 0, tok_out INTEGER DEFAULT 0, n_events INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS agents (run_id TEXT, agent_id TEXT, parent_id TEXT, role TEXT, title TEXT, family TEXT, model TEXT, effort TEXT, access TEXT, first_ms INTEGER, PRIMARY KEY (run_id, agent_id));
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, agent_id TEXT, session_id TEXT, harness TEXT, kind TEXT, ts_ms INTEGER, recv_ms INTEGER, dkey TEXT UNIQUE, tool TEXT, ok INTEGER, dur_ms INTEGER, tok_in INTEGER, tok_out INTEGER, tok_cache_r INTEGER, tok_cache_w INTEGER, tok_reason INTEGER, fill_pm INTEGER, native_ref TEXT);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq);
CREATE INDEX IF NOT EXISTS events_agent ON events (agent_id, seq);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts_ms);
`

const EVENT_COLUMNS = ['run_id', 'agent_id', 'session_id', 'harness', 'kind', 'ts_ms', 'recv_ms', 'dkey', 'tool', 'ok', 'dur_ms', 'tok_in', 'tok_out', 'tok_cache_r', 'tok_cache_w', 'tok_reason', 'fill_pm', 'native_ref'] as const

export class Store {
  private db: Database

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec(SCHEMA)
    const cols = this.db.query('PRAGMA table_info(agents)').all() as Array<{ name: string }>
    if (!cols.some(c => c.name === 'title')) this.db.exec('ALTER TABLE agents ADD COLUMN title TEXT')
    this.db.exec('PRAGMA user_version = 2')
  }

  // One transaction for one batch. Returns the messages that are new, events numbered with their seq.
  write(msgs: readonly Msg[]): Msg[] {
    const insertEvent = this.db.prepare(`INSERT OR IGNORE INTO events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(', ')}) RETURNING seq`)
    const upsertRun = this.db.prepare('INSERT INTO runs (run_id, harness, label, started_ms) VALUES (?, ?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET harness = excluded.harness')
    const upsertAgent = this.db.prepare(
      'INSERT INTO agents (run_id, agent_id, parent_id, role, title, family, model, effort, access, first_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, agent_id) DO UPDATE SET role = COALESCE(excluded.role, agents.role), title = COALESCE(excluded.title, agents.title), model = COALESCE(excluded.model, agents.model), effort = COALESCE(excluded.effort, agents.effort)',
    )
    const tally = this.db.prepare('UPDATE runs SET n_events = n_events + 1, tok_in = tok_in + ?, tok_out = tok_out + ?, ended_ms = ? WHERE run_id = ?')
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

  eventsAfter(seq: number, run?: string): Event[] {
    if (run === undefined) return this.db.query('SELECT * FROM events WHERE seq > ? ORDER BY seq').all(seq) as Event[]
    return this.db.query('SELECT * FROM events WHERE seq > ? AND run_id = ? ORDER BY seq').all(seq, run) as Event[]
  }

  // Everything one run left, oldest first, as the messages that made it: what `fern log export` writes.
  export(run: string): Msg[] {
    const runs = this.runs().filter(one => one.run_id === run)
    if (runs.length === 0) throw new Error(`no run ${run} in the log`)
    return [...runs.map(one => ({ run: one })), ...this.agents().filter(one => one.run_id === run).map(one => ({ agent: one })), ...this.eventsAfter(0, run).map(one => ({ event: one }))]
  }

  prune(now: number) {
    this.db.prepare('DELETE FROM events WHERE ts_ms < ?').run(now - RETENTION_MS)
    this.db.exec('PRAGMA incremental_vacuum')
  }

  close() {
    this.db.close()
  }
}
