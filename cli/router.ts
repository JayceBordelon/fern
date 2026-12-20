import type { QuotaWindow } from './draw/types'
import type { Harness } from './config'
import catalog from './models.json'

// A missing pool means signed out. An empty list means signed in with no reported limits.
export type Availability = Partial<Record<'claude' | 'codex' | 'gemini' | '3p', QuotaWindow[]>>
export type Route = { harness: Harness; model: string; effort: string; reason: string }

export const TASKS = ['explore', 'research', 'implement', 'implement_hard', 'review', 'long_horizon', 'quick'] as const
export const SIZES = ['small', 'medium', 'large'] as const
export type Task = typeof TASKS[number]
export type Size = typeof SIZES[number]
export type Failure = {
  model: string
  task: Task
  at: number
  blame: 'worker' | 'orchestrator'
  quotaUntil?: number | null
}
export const FAILURE_WINDOW_DAYS = Number(process.env.FERN_FAILURE_WINDOW_DAYS ?? 14)
if (!Number.isFinite(FAILURE_WINDOW_DAYS) || FAILURE_WINDOW_DAYS <= 0) throw new Error('FERN_FAILURE_WINDOW_DAYS must be positive.')
export const HEADROOM = { small: 5, medium: 15, large: 40 } as const

const DAY_MS = 24 * 60 * 60 * 1000
export const failureCutoff = (now: number) => now - FAILURE_WINDOW_DAYS * DAY_MS

// Representative input and billed output tokens for comparing prices, including reasoning.
// Effort changes the number of output tokens we budget, not their unit price.
const INPUT = { small: 8_000, medium: 64_000, large: 300_000 }
const OUTPUT = { low: 1_000, medium: 2_000, high: 4_000, xhigh: 8_000, max: 16_000 }
const LEVELS = Object.keys(OUTPUT) as (keyof typeof OUTPUT)[]
const EFFORT = {
  quick: ['low', 'low', 'medium'],
  explore: ['low', 'medium', 'high'],
  research: ['medium', 'high', 'xhigh'],
  implement: ['medium', 'high', 'xhigh'],
  implement_hard: ['high', 'xhigh', 'max'],
  review: ['medium', 'high', 'xhigh'],
  long_horizon: ['high', 'xhigh', 'max'],
} as const

const pools = new Map(catalog.routes.map(entry => [entry.id, entry.quota as keyof Availability]))

export function quotaReset(model: string, available: Availability, message: string, now: number) {
  const timestamp = /(?:reset(?:s|ting)?|try again|retry)(?: at| after| on|:)?\s+(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(message)
  if (timestamp && Number.isFinite(Date.parse(timestamp[1]!))) return Date.parse(timestamp[1]!)
  const delay = /(?:resets?|retry|try again) (?:in|after) (\d+)\s*(seconds?|minutes?|hours?|[smh])\b/i.exec(message)
  if (delay) {
    const unit = delay[2]![0]!.toLowerCase()
    return now + Number(delay[1]) * (unit === 'h' ? 3600_000 : unit === 'm' ? 60_000 : 1000)
  }
  const pool = pools.get(model)
  const windows = pool && available[pool]
  const tightest = windows?.filter(w => w.resets_at && Date.parse(w.resets_at) > now)
    .sort((a, b) => b.used - a.used || Date.parse(b.resets_at!) - Date.parse(a.resets_at!))[0]
  return tightest ? Date.parse(tightest.resets_at!) : null
}

export function tokenCost(entry: typeof catalog.routes[number], input: number, output: number) {
  const price = entry.long && input > entry.long.above ? entry.long : entry.usdPerMillion
  return (input * price.input + output * price.output) / 1_000_000
}

export function route(task: Task, size: Size, available: Availability, failures: readonly Failure[], model?: string, now = Date.now()): Route {
  if (!TASKS.includes(task)) throw new Error(`Choose a task type from ${TASKS.join(', ')}.`)
  if (!SIZES.includes(size)) throw new Error(`Choose a size from ${SIZES.join(', ')}.`)
  const target = EFFORT[task][SIZES.indexOf(size)]!
  const headroom = task === 'quick' && size === 'small' ? 1 : HEADROOM[size] * (task === 'long_horizon' || task === 'implement_hard' ? 2 : 1)
  const cutoff = failureCutoff(now)
  const latestFailure = new Map<string, number>()
  const exhausted = new Set<keyof Availability>()
  for (const failure of failures) {
    if (failure.blame !== 'worker' || failure.at > now) continue
    if (failure.quotaUntil !== undefined) {
      // A provider limit affects every task in this pool, never the model's failure window.
      const pool = pools.get(failure.model)
      if (!pool) continue
      if (failure.quotaUntil === null) {
        // The first limits after an unreported reset can already describe the next window.
        const reset = available[pool]?.some(w => {
          if (!w.resets_at) return false
          const end = Date.parse(w.resets_at)
          const start = end - (w.window === 'week' ? 7 * DAY_MS : 5 * 3600_000)
          return (end > failure.at && end <= now) || (start > failure.at && start <= now)
        })
        if (!reset && failure.at >= cutoff) exhausted.add(pool)
      } else if (failure.quotaUntil > now) exhausted.add(pool)
      continue
    }
    if (failure.task !== task || failure.at < cutoff) continue
    latestFailure.set(failure.model, Math.max(failure.at, latestFailure.get(failure.model) ?? -Infinity))
  }

  const candidates = []
  for (const entry of catalog.routes) {
    if (model !== undefined && entry.id !== model) continue
    if (entry.available === false) continue
    const pool = entry.quota as keyof Availability
    if (exhausted.has(pool)) continue
    const windows = available[pool]?.filter(w => w.resets_at === null || Date.parse(w.resets_at) > now)
    if (!windows) continue
    const left = 100 - Math.max(0, ...windows.map(w => w.used))
    if (left <= 0 || (model === undefined && left < headroom)) continue

    const effort = LEVELS.findLast(e => OUTPUT[e] <= OUTPUT[target] && entry.efforts.includes(e))
    if (!effort) continue
    const cost = tokenCost(entry, INPUT[size], OUTPUT[effort])
    const quota = windows.length ? `${left}% left` : 'quota unknown'
    candidates.push({ entry, effort, cost, quota, failedAt: latestFailure.get(entry.id) })
  }

  candidates.sort((a, b) => a.cost - b.cost)
  const pick = candidates.find(candidate => model !== undefined || candidate.failedAt === undefined)
  if (!pick) {
    const reason = model !== undefined ? 'Check availability, sign-in and quota.'
      : candidates.length ? 'Every eligible model failed this task recently.' : `Check sign-in and the ${headroom}% quota requirement.`
    throw new Error(`No available route for ${size} ${task}${model === undefined ? '' : ` with model "${model}"`}. ${reason}`)
  }

  const { entry, effort, cost, quota } = pick
  const reason = [entry.id, model === undefined ? 'cheapest without a recent failure' : 'User override', `~$${cost.toFixed(3)}`]
  for (const other of candidates) {
    if (other === pick) break
    const daysAgo = Math.floor((now - other.failedAt!) / DAY_MS)
    reason.push(`skipped ${other.entry.id} (failed ${task} ${daysAgo}d ago)`)
  }
  reason.push(quota)
  return { harness: entry.harness as Route['harness'], model: entry.id.replace(/^agy:/, ''), effort, reason: reason.join(', ') }
}
