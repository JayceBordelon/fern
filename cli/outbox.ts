// Strict allowlist codecs and deterministic UUID v5 ids for cloud sync. Never carries prompts, replies,
// code, files, paths or agent titles.
import { createHash } from 'node:crypto'
import type { Agent, Event, Run } from './types'

export type OutboxKind = 'trace' | 'routing_eval'

export const NS_RUN = '9f3a6d10-4b2c-4e8f-9a1b-2c3d4e5f6a01'
export const NS_SESSION = '9f3a6d10-4b2c-4e8f-9a1b-2c3d4e5f6a02'
export const NS_MEMORY = '9f3a6d10-4b2c-4e8f-9a1b-2c3d4e5f6a03'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:\[\]-]{0,127}$/
const INT_MAX = 2_147_483_647
const TRACE_KINDS = new Set(['usage', 'tool', 'compaction', 'clear', 'agent_start', 'agent_end'])

export type CloudHarness = 'claude' | 'codex' | 'antigravity'

export type TraceSession = {
  id: string
  run_id: string
  parent_id: string | null
  harness: CloudHarness
  harness_version: string | null
  role: string
  started_at: string
}

export type TraceEvent = {
  session_id: string
  seq: number
  occurred_at: string
  kind: 'usage' | 'tool' | 'compaction' | 'clear' | 'agent_start' | 'agent_end'
  model: string | null
  effort: string | null
  tool: string | null
  outcome: 'ok' | 'failed' | 'cancelled' | null
  input_tokens: number | null
  output_tokens: number | null
  duration_ms: number | null
}

export type TracePayload = {
  session: TraceSession
  parent?: TraceSession
  event: TraceEvent
}

// Seam for a future per-task routing evaluation upload route. Metadata only.
export type RoutingEvalPayload = {
  id: string
  run_id: string
  task: string
  size: string
  harness: CloudHarness
  model: string
  effort: string
  outcome: 'ok' | 'failed' | 'cancelled'
  duration_ms: number | null
  input_tokens: number | null
  output_tokens: number | null
  occurred_at: string
}

export const isUuid = (value: string) => UUID.test(value)

// RFC 4122 UUID v5 (SHA-1) in lowercase hex.
export function uuid5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex')
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export const runUuid = (runId: string) => (isUuid(runId) ? runId : uuid5(NS_RUN, runId))
export const sessionUuid = (runId: string, agentId: string) => uuid5(NS_SESSION, `${runId}/${agentId}`)
export const memoryUuid = (relPath: string) => uuid5(NS_MEMORY, relPath)

const cleanIdent = (v: string | null | undefined) => (typeof v === 'string' && IDENT.test(v) ? v : null)

function nonNegInt(v: number | null | undefined): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const n = Math.round(v)
  return n >= 0 && n <= INT_MAX ? n : null
}

export function cloudHarness(harness: string | null | undefined, family?: string | null): CloudHarness {
  if (harness === 'codex') return 'codex'
  if (harness === 'agy' || harness === 'antigravity') return 'antigravity'
  if (harness === 'claude-code' || harness === 'claude') return 'claude'
  if (family === 'openai') return 'codex'
  if (family === 'neutral') return 'antigravity'
  return 'claude'
}

const iso = (ms: number) => new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now()).toISOString()

function sessionOf(runId: string, agentId: string, agent: Agent | null, run: Run | null, fallbackHarness: string, fallbackMs: number): TraceSession {
  const parentAgentId = agent?.parent_id && agent.parent_id !== agentId ? agent.parent_id : null
  const role = agentId === 'main' ? 'driver' : (cleanIdent(agent?.role) ?? 'worker')
  return {
    id: sessionUuid(runId, agentId),
    run_id: runUuid(runId),
    parent_id: parentAgentId === null ? null : sessionUuid(runId, parentAgentId),
    harness: cloudHarness(fallbackHarness === 'unknown' ? run?.harness : fallbackHarness, agent?.family),
    harness_version: null,
    role,
    started_at: iso(agent?.first_ms ?? run?.started_ms ?? fallbackMs),
  }
}

// Projects one stored event onto the server's strict allowlist. Returns null for event kinds the API does not take.
export function tracePayload(event: Event, seq: number, agent: Agent | null, run: Run | null, parent: Agent | null): TracePayload | null {
  if (!TRACE_KINDS.has(event.kind)) return null
  const session = sessionOf(event.run_id, event.agent_id, agent, run, event.harness, event.ts_ms)
  let parentSession: TraceSession | undefined
  if (agent?.parent_id && agent.parent_id !== event.agent_id) {
    const parentHarness = run?.harness && run.harness !== 'unknown' ? run.harness : event.harness
    parentSession = sessionOf(event.run_id, agent.parent_id, parent, run, parentHarness, run?.started_ms ?? event.ts_ms)
    parentSession.parent_id = null
  }
  const traceEvent: TraceEvent = {
    session_id: session.id,
    seq,
    occurred_at: iso(event.ts_ms),
    kind: event.kind as TraceEvent['kind'],
    model: cleanIdent(agent?.model),
    effort: cleanIdent(agent?.effort),
    tool: cleanIdent(event.tool),
    outcome: event.ok === 1 ? 'ok' : event.ok === 0 ? 'failed' : null,
    input_tokens: nonNegInt(event.tok_in),
    output_tokens: nonNegInt(event.tok_out),
    duration_ms: nonNegInt(event.dur_ms),
  }
  return parentSession === undefined ? { session, event: traceEvent } : { session, parent: parentSession, event: traceEvent }
}

export type TraceBatchBody = {
  batch_id: string
  sessions: TraceSession[]
  events: TraceEvent[]
}

// Deduplicates sessions with parents ordered before children so foreign keys hold in one batch.
export function assembleTraceBatch(batchId: string, rows: readonly TracePayload[]): TraceBatchBody {
  const byId = new Map<string, TraceSession>()
  const events: TraceEvent[] = []
  for (const row of rows) {
    if (row.parent !== undefined && !byId.has(row.parent.id)) byId.set(row.parent.id, row.parent)
    if (!byId.has(row.session.id)) byId.set(row.session.id, row.session)
    events.push(row.event)
  }
  const roots: TraceSession[] = []
  const children: TraceSession[] = []
  for (const s of byId.values()) {
    if (s.parent_id === null) roots.push(s)
    else children.push(s)
  }
  return { batch_id: batchId, sessions: [...roots, ...children], events }
}
