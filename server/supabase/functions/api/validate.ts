// Only the fields listed here can reach the database.

export class HttpError extends Error {
  constructor(readonly status: number, readonly error: string, message = error) {
    super(message)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:\[\]-]{0,127}$/
const TIMESTAMP = /^(?!0000)\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,6})?(Z|[+-](0\d|1[0-5]):\d{2})$/
const INT_MAX = 2_147_483_647
export const MAX_EVALUATIONS = 100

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

function tooLong(value: string, max: number) {
  if (value.length <= max) return false
  let count = 0
  for (const _ of value) if (++count > max) return true
  return false
}

const text = (max: number): Check => (v, path) => {
  if (typeof v !== 'string' || !v.isWellFormed() || v.includes('\0') || v.length < 1 || tooLong(v, max)) throw invalid(path, `expected text of 1 to ${max} characters`)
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

const stepKind = oneOf('session', 'usage', 'tool', 'compaction', 'clear', 'agent_start', 'agent_end')
const outcome = oneOf('ok', 'failed', 'cancelled')
const errorCode = oneOf('permission_denied', 'missing_dependency', 'invalid_arguments', 'test_failed', 'rate_limited', 'context_exhausted', 'timeout', 'provider_error', 'unknown')
const count = int(0)

const steps: Check = (v, path) => {
  if (!Array.isArray(v)) throw invalid(path, 'expected an array')
  let last = 0
  for (const [i, step] of v.entries()) {
    const at = `${path}[${i}]`
    if (!Array.isArray(step) || step.length !== 7) throw invalid(at, 'expected a seven-field step')
    const [ms, kind, tool, result, error, input, output] = step
    count(ms, at)
    if (ms < last) throw invalid(at, 'steps must be chronological')
    last = ms
    stepKind(kind, at)
    if (tool !== null && (kind !== 'tool' || typeof tool !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(tool))) throw invalid(at, 'invalid tool')
    if (result !== null) outcome(result, at)
    if (error !== null) {
      if (result !== 'failed') throw invalid(at, 'only a failed step can have an error code')
      errorCode(error, at)
    }
    count(input, at)
    count(output, at)
  }
  // All allowed fields are ASCII, so the compact JSON length is its byte count.
  if (JSON.stringify(v).length > 4096) throw invalid(path, 'steps exceed 4096 bytes')
  return v
}

const failureTrace = shape({ harness_version: [ident, false], steps: [steps, true] })

const evaluation = shape({
  id: [uuid, true],
  occurred_at: [timestamp, true],
  category: [ident, true],
  harness: [oneOf('claude', 'codex', 'antigravity'), true],
  model: [ident, true],
  effort: [ident, false],
  cost_usd: [cost, false],
  verdict: [oneOf('pass', 'fail'), true],
  failure: [oneOf('wrong_result', 'incomplete', 'broke_something', 'too_slow', 'too_costly', 'other'), false],
  failure_trace: [failureTrace, false],
})

export function parseEvaluations(body: unknown): Row[] {
  if (!Array.isArray(body) || !body.length || body.length > MAX_EVALUATIONS) throw invalid('evaluations', `expected 1 to ${MAX_EVALUATIONS} evaluations`)
  const ids = new Set()
  return body.map((value, i) => {
    const row = evaluation(value, `evaluations[${i}]`)
    if (ids.has(row.id)) throw invalid(`evaluations[${i}].id`, 'duplicate task id')
    ids.add(row.id)
    if (row.verdict === 'fail' && row.failure === null) throw invalid(`evaluations[${i}].failure`, 'required for a failed task')
    if (row.verdict === 'pass' && row.failure !== null) throw invalid(`evaluations[${i}].failure`, 'only for a failed task')
    if (Object.hasOwn(value, 'failure_trace') && (row.verdict !== 'fail' || row.failure_trace === null)) {
      throw invalid(`evaluations[${i}].failure_trace`, 'expected a trace on a failed task')
    }
    return row
  })
}

export function parseDays(params: URLSearchParams): number {
  for (const key of params.keys()) if (key !== 'days') throw invalid(key, 'unknown parameter')
  const days = params.get('days')
  if (days === null) return 90
  if (params.size !== 1 || !/^\d+$/.test(days) || Number(days) < 1 || Number(days) > INT_MAX) throw invalid('days', 'expected one positive integer')
  return Number(days)
}

export type Memory = { base_revision: number | null; name: string; kind: 'lesson' | 'preference'; instruction: string; deleted: boolean }

export function parseMemory(body: unknown): Memory {
  const memory = shape({
    base_revision: [int(1, Number.MAX_SAFE_INTEGER), false],
    kind: [oneOf('lesson', 'preference'), true],
    name: [text(200), true],
    instruction: [text(2000), true],
    deleted: [bool, true],
  })(body, 'memory') as Memory
  if (memory.name === '.' || memory.name === '..' || /[/\\\p{Cc}]/u.test(memory.name)) throw invalid('memory.name', 'expected a file name')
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
  if (params.size !== 1 || !/^\d{1,15}$/.test(after)) throw invalid('after', 'expected a revision number')
  return Number(after)
}

export function isUuid(v: string): boolean {
  return UUID.test(v)
}
