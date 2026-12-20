// Transport validation only. Domain and shape checks live once in Postgres constraints.

export class HttpError extends Error {
  constructor(readonly status: number, readonly error: string, message = error) {
    super(message)
  }
}

const TIMESTAMP = /^(?!0000)\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,6})?(Z|[+-](0\d|1[0-5]):\d{2})$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
export const MAX_FAILURES = 100

const TEXT_FIELDS = new Set([
  'harness', 'harness_version', 'model', 'effort', 'role', 'size', 'task', 'task_type',
  'blame', 'detected_by', 'kind', 'explanation', 'repo', 'base_sha', 'head_sha',
])
const BYTEA_FIELDS = new Set(['prompt', 'output'])
const FAILURE_FIELDS = new Set(['id', 'occurred_at', 'quota_reset_at', 'doing', ...TEXT_FIELDS, ...BYTEA_FIELDS])

type Row = Record<string, unknown>

const invalid = (path: string, why: string) => new HttpError(400, 'invalid', `${path}: ${why}`)

function timestamp(v: unknown, path: string): string {
  if (typeof v !== 'string' || !TIMESTAMP.test(v) || Number.isNaN(Date.parse(v))) {
    throw invalid(path, 'expected an RFC 3339 timestamp')
  }
  // Date.parse rolls dates like February 30 into the next month.
  if (new Date(v.slice(0, 10)).getUTCDate() !== Number(v.slice(8, 10))) {
    throw invalid(path, 'invalid calendar date')
  }
  return v
}

function text(v: unknown, path: string): string {
  if (typeof v !== 'string' || !v.isWellFormed() || v.includes('\0')) {
    throw invalid(path, 'expected a UTF-8 string')
  }
  return v
}

function base64(v: unknown, path: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length % 4 !== 0 || !BASE64.test(v)) {
    throw invalid(path, 'expected base64 text')
  }
  return v
}

function parseFailure(v: unknown, path: string): Row {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(path, 'expected an object')
  const row = v as Row
  for (const key of Object.keys(row)) {
    if (!FAILURE_FIELDS.has(key)) throw invalid(`${path}.${key}`, 'unknown field')
  }
  const out: Row = {
    id: Object.hasOwn(row, 'id') ? text(row.id, `${path}.id`) : null,
    occurred_at: timestamp(row.occurred_at, `${path}.occurred_at`),
    quota_reset_at: row.quota_reset_at == null ? null : timestamp(row.quota_reset_at, `${path}.quota_reset_at`),
    doing: row.doing === undefined ? null : row.doing,
  }
  for (const key of TEXT_FIELDS) {
    const value = row[key]
    out[key] = value === undefined || value === null ? null : text(value, `${path}.${key}`)
  }
  for (const key of BYTEA_FIELDS) {
    const value = row[key]
    out[key] = value === undefined || value === null ? null : base64(value, `${path}.${key}`)
  }
  return out
}

export function parseFailures(body: unknown): Row[] {
  if (Array.isArray(body)) {
    if (!body.length || body.length > MAX_FAILURES) {
      throw invalid('failures', `expected 1 to ${MAX_FAILURES} failures`)
    }
    return body.map((value, i) => parseFailure(value, `failures[${i}]`))
  }
  return [parseFailure(body, 'failure')]
}

export function parseSince(params: URLSearchParams): string | null {
  for (const key of params.keys()) if (key !== 'since') throw invalid(key, 'unknown parameter')
  const since = params.get('since')
  if (since === null) return null
  if (params.size !== 1) throw invalid('since', 'expected one timestamp')
  return timestamp(since, 'since')
}

export function parsePage(params: URLSearchParams): number | null {
  for (const key of params.keys()) if (key !== 'page') throw invalid(key, 'unknown parameter')
  const page = params.get('page')
  if (page === null) return null
  if (params.size !== 1 || !/^[1-9]\d{0,7}$/.test(page)) throw invalid('page', 'expected a positive page number')
  return Number(page)
}

export function rejectParams(params: URLSearchParams): void {
  for (const key of params.keys()) throw invalid(key, 'unknown parameter')
}
