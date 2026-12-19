// Strict parsing for every request body. Unknown fields, wrong types and out of range values are refused, and
// only the fields below exist, so prompts, responses, file contents, paths, arguments and secrets have nowhere to go.

export class HttpError extends Error {
  constructor(readonly status: number, readonly error: string, message = error) {
    super(message)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:\[\]-]{0,127}$/
const TIMESTAMP = /^(?!0000)\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,6})?(Z|[+-](0\d|1[0-5]):\d{2})$/
const INT_MAX = 2_147_483_647
const DAY_MS = 86_400_000

export const MAX_SESSIONS = 500
export const MAX_EVENTS = 5000
export const MAX_EVALUATIONS = 100
export const EVENT_WINDOW_DAYS = 30

type Check = (value: unknown, path: string) => unknown
type Row = Record<string, unknown>

const invalid = (path: string, why: string) => new HttpError(400, 'invalid', `${path}: ${why}`)

const uuid: Check = (v, path) => {
  if (typeof v !== 'string' || !UUID.test(v)) throw invalid(path, 'expected a lowercase uuid')
  return v
}

const ident: Check = (v, path) => {
  if (typeof v !== 'string' || !IDENT.test(v)) throw invalid(path, 'expected a short name without spaces or slashes')
  return v
}

const text = (max: number): Check => (v, path) => {
  if (typeof v !== 'string' || v.length < 1 || v.length > max) throw invalid(path, `expected text of 1 to ${max} characters`)
  return v
}

const int = (min: number, max = INT_MAX): Check => (v, path) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw invalid(path, `expected an integer from ${min} to ${max}`)
  return v
}

const cost: Check = (v, path) => {
  if (typeof v !== 'number' || v < 0 || v >= 1_000_000 || Number(v.toFixed(4)) !== v) throw invalid(path, 'expected 0 to 999999.9999 with at most four decimal places')
  return v
}

const oneOf = (...values: string[]): Check => (v, path) => {
  if (typeof v !== 'string' || !values.includes(v)) throw invalid(path, `expected one of ${values.join(', ')}`)
  return v
}

const bool: Check = (v, path) => {
  if (typeof v !== 'boolean') throw invalid(path, 'expected true or false')
  return v
}

const timestamp: Check = (v, path) => {
  if (typeof v !== 'string' || !TIMESTAMP.test(v) || Number.isNaN(Date.parse(v))) throw invalid(path, 'expected an RFC 3339 timestamp')
  // Date.parse rolls dates like February 30 into the next month.
  if (new Date(v.slice(0, 10)).getUTCDate() !== Number(v.slice(8, 10))) throw invalid(path, 'invalid calendar date')
  return v
}

// Each field is [check, required]. A field that is not required may be absent or null and is stored as null.
const shape = (fields: Record<string, [Check, boolean]>) => (v: unknown, path: string): Row => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(path, 'expected an object')
  const row = v as Row
  for (const key of Object.keys(row)) if (!Object.hasOwn(fields, key)) throw invalid(`${path}.${key}`, 'unknown field')
  const out: Row = {}
  for (const [key, [check, required]] of Object.entries(fields)) {
    const value = row[key]
    if (value === undefined || value === null) {
      if (required) throw invalid(`${path}.${key}`, 'required')
      out[key] = null
    } else out[key] = check(value, `${path}.${key}`)
  }
  return out
}

const list = (item: (v: unknown, path: string) => Row, max: number) => (v: unknown, path: string): Row[] => {
  if (!Array.isArray(v) || v.length > max) throw invalid(path, `expected a list of at most ${max}`)
  return v.map((one, i) => item(one, `${path}[${i}]`))
}

const session = shape({
  id: [uuid, true],
  run_id: [uuid, true],
  parent_id: [uuid, false],
  harness: [oneOf('claude', 'codex', 'antigravity'), true],
  harness_version: [ident, false],
  role: [ident, true],
  started_at: [timestamp, true],
})

const event = shape({
  session_id: [uuid, true],
  seq: [int(0), true],
  occurred_at: [timestamp, true],
  turn: [int(0), false],
  kind: [oneOf('usage', 'tool', 'compaction', 'clear', 'agent_start', 'agent_end'), true],
  operation_id: [uuid, false],
  attempt: [int(1), false],
  model: [ident, false],
  effort: [ident, false],
  tool: [ident, false],
  outcome: [oneOf('ok', 'failed', 'cancelled'), false],
  error_code: [oneOf('permission_denied', 'missing_dependency', 'invalid_arguments', 'test_failed', 'rate_limited', 'context_exhausted', 'timeout', 'provider_error', 'unknown'), false],
  input_tokens: [int(0), false],
  output_tokens: [int(0), false],
  duration_ms: [int(0), false],
})

export type Batch = { batch_id: string; sessions: Row[]; events: Row[] }

export function parseBatch(body: unknown, now: number): Batch {
  const top = shape({ batch_id: [uuid, true], sessions: [list(session, MAX_SESSIONS), true], events: [list(event, MAX_EVENTS), true] })(body, 'batch')
  const batch = top as Batch
  if (batch.sessions.length + batch.events.length === 0) throw invalid('batch', 'expected at least one session or event')
  batch.events.forEach((one, i) => {
    const at = Date.parse(one.occurred_at as string)
    if (at < now - EVENT_WINDOW_DAYS * DAY_MS || at > now + DAY_MS) throw invalid(`batch.events[${i}].occurred_at`, `expected within the last ${EVENT_WINDOW_DAYS} days`)
    if (one.error_code !== null && one.outcome !== 'failed') throw invalid(`batch.events[${i}].error_code`, 'only for a failed outcome')
  })
  return batch
}

// The UTC days a batch's events fall on, first and last, for their partitions.
export function eventDays(events: Row[]): [string, string] | null {
  if (events.length === 0) return null
  const days = events.map(one => new Date(one.occurred_at as string).toISOString().slice(0, 10)).sort()
  return [days[0]!, days[days.length - 1]!]
}

const evaluation = shape({
  id: [uuid, true],
  session_id: [uuid, false],
  occurred_at: [timestamp, true],
  category: [ident, true],
  subcategory: [ident, false],
  harness: [oneOf('claude', 'codex', 'antigravity'), true],
  model: [ident, true],
  effort: [ident, false],
  input_tokens: [int(0), false],
  output_tokens: [int(0), false],
  cost_usd: [cost, false],
  verdict: [oneOf('pass', 'fail'), true],
  failure: [oneOf('wrong_result', 'incomplete', 'broke_something', 'too_slow', 'too_costly', 'other'), false],
})

export function parseEvaluations(body: unknown): Row[] {
  const rows = list(evaluation, MAX_EVALUATIONS)(body, 'evaluations')
  if (rows.length === 0) throw invalid('evaluations', 'expected at least one evaluation')
  const ids = new Set()
  rows.forEach((row, i) => {
    if (ids.has(row.id)) throw invalid(`evaluations[${i}].id`, 'duplicate task id')
    ids.add(row.id)
    if (row.verdict === 'fail' && row.failure === null) throw invalid(`evaluations[${i}].failure`, 'required for a failed task')
    if (row.verdict === 'pass' && row.failure !== null) throw invalid(`evaluations[${i}].failure`, 'only for a failed task')
  })
  return rows
}

export function parseDays(params: URLSearchParams): number {
  for (const key of params.keys()) if (key !== 'days') throw invalid(key, 'unknown parameter')
  const days = params.get('days')
  if (days === null) return 90
  if (params.size !== 1 || !/^\d+$/.test(days) || Number(days) < 1 || Number(days) > INT_MAX) throw invalid('days', 'expected one positive integer')
  return Number(days)
}

export type Memory = Row & { base_revision: number | null; deleted: boolean }

export function parseMemory(body: unknown): Memory {
  const memory = shape({
    base_revision: [int(1, Number.MAX_SAFE_INTEGER), false],
    kind: [oneOf('lesson', 'preference'), true],
    scope: [ident, true],
    trigger: [text(500), true],
    instruction: [text(2000), true],
    support_count: [int(1), true],
    source_session_id: [uuid, false],
    deleted: [bool, true],
  })(body, 'memory') as Memory
  if (memory.base_revision === null && memory.deleted) throw invalid('memory.deleted', 'a new memory cannot start deleted')
  return memory
}

export function parseConsent(body: unknown): { notice_version: number } {
  return shape({ notice_version: [int(1), true] })(body, 'consent') as { notice_version: number }
}

export function parseAfter(params: URLSearchParams): number {
  for (const key of params.keys()) if (key !== 'after') throw invalid(key, 'unknown parameter')
  const after = params.get('after')
  if (after === null) return 0
  if (!/^\d{1,15}$/.test(after)) throw invalid('after', 'expected a revision number')
  return Number(after)
}

export function isUuid(v: string): boolean {
  return UUID.test(v)
}
