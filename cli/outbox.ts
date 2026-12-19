// Deterministic sync IDs and the routing fields allowed in an evaluation.
import { createHash } from 'node:crypto'
import catalog from './models.json'
import { tokenCost } from './router'
import type { Event, Kind } from './types'

const NS_MEMORY = '9f3a6d10-4b2c-4e8f-9a1b-2c3d4e5f6a03'
const NS_TASK = '9f3a6d10-4b2c-4e8f-9a1b-2c3d4e5f6a04'
export const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:\[\]-]{0,127}$/
export const FAILURES = ['wrong_result', 'incomplete', 'broke_something', 'too_slow', 'too_costly', 'other'] as const
const ERROR_CODES = new Set(['permission_denied', 'missing_dependency', 'invalid_arguments', 'test_failed', 'rate_limited', 'context_exhausted', 'timeout', 'provider_error', 'unknown'])
export const errorCode = (value: unknown) => typeof value === 'string' && ERROR_CODES.has(value) ? value : null

export type Verdict = {
  worker?: string
  category: string
  verdict: 'pass' | 'fail'
  failure: typeof FAILURES[number] | null
}

export type TaskInfo = {
  harness: 'claude' | 'codex' | 'antigravity'
  model: string
  effort: string | null
  cost_usd: number | null
  failure_trace?: { harness_version: string | null; steps: Step[] }
}

export type Evaluation = TaskInfo & Omit<Verdict, 'worker'> & { id: string; occurred_at: string }

// RFC 4122 UUID v5 (SHA-1) in lowercase hex.
function uuid5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex')
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export const memoryUuid = (relPath: string) => uuid5(NS_MEMORY, relPath)
export const taskUuid = (run: string, worker?: string) => uuid5(NS_TASK, `${run}/${worker ?? 'main'}`)

export type TaskUsage = { tok_in: number | null; tok_out: number | null }
export type TraceEvent = Pick<Event, 'ts_ms' | 'kind' | 'tool' | 'ok' | 'error_code' | 'tok_in' | 'tok_out' | 'harness_version'>
type Step = [number, Kind, string | null, 'ok' | 'failed' | null, string | null, number, number]

const count = (n: number | null) => n !== null && Number.isInteger(n) && n >= 0 && n <= 2_147_483_647 ? n : 0

// Read newest first so the last steps survive the size limit. Only ASCII identifiers reach the wire.
export function failureTrace(start: number, events: Iterable<TraceEvent>) {
  const steps: Step[] = []
  let harness_version = null
  let bytes = 2
  for (const e of events) {
    if (!harness_version && e.harness_version && IDENT.test(e.harness_version)) harness_version = e.harness_version
    const tool = e.kind === 'tool' && e.tool && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(e.tool) ? e.tool : null
    const outcome = e.ok === 1 ? 'ok' : e.ok === 0 ? 'failed' : null
    const ms = Math.max(0, Math.min(2_147_483_647, e.ts_ms - start))
    const step: Step = [ms, e.kind, tool, outcome, outcome === 'failed' ? errorCode(e.error_code) : null, count(e.tok_in), count(e.tok_out)]
    bytes += JSON.stringify(step).length + (steps.length ? 1 : 0)
    if (bytes > 4096) break
    steps.push(step)
  }
  return { harness_version, steps: steps.reverse() }
}

// Price each request separately so a long task made of short requests keeps the short rate.
function taskCost(harness: TaskInfo['harness'], model: string, usage: Iterable<TaskUsage>) {
  const source = harness === 'antigravity' ? 'agy' : harness
  const entry = catalog.routes.find(r => r.harness === source && r.id.replace(/^agy:/, '') === model)
  if (!entry) return null
  let seen = false
  let total = 0
  for (const { tok_in, tok_out } of usage) {
    if (tok_in === null || tok_out === null || tok_in < 0 || tok_out < 0) return null
    seen = true
    total += tokenCost(entry, tok_in, tok_out)
  }
  const rounded = Number(total.toFixed(4))
  return seen && rounded < 1_000_000 ? rounded : null
}

export function taskInfo(source: string, model: string, effort: string | null, usage: Iterable<TaskUsage>): TaskInfo {
  const harness = source === 'claude-code' ? 'claude' : source === 'agy' ? 'antigravity' : source
  if (harness !== 'claude' && harness !== 'codex' && harness !== 'antigravity') throw new Error('Unknown task harness.')
  if (!IDENT.test(model)) throw new Error('Invalid task model.')
  return { harness, model, effort: effort && IDENT.test(effort) ? effort : null, cost_usd: taskCost(harness, model, usage) }
}
