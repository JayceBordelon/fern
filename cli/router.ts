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
export type Failure = { model: string; task: Task; at: number; blame: 'worker' | 'orchestrator' }
export const FAILURE_WINDOW_DAYS = 14
export const HEADROOM = { small: 5, medium: 15, large: 40 } as const

const DAY_MS = 24 * 60 * 60 * 1000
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

export function tokenCost(entry: typeof catalog.routes[number], input: number, output: number) {
  const price = entry.long && input > entry.long.above ? entry.long : entry.usdPerMillion
  return (input * price.input + output * price.output) / 1_000_000
}

export function route(task: Task, size: Size, available: Availability, failures: readonly Failure[], model?: string, now = Date.now()): Route {
  if (!TASKS.includes(task)) throw new Error(`Choose a task type from ${TASKS.join(', ')}.`)
  if (!SIZES.includes(size)) throw new Error(`Choose a size from ${SIZES.join(', ')}.`)
  const target = EFFORT[task][SIZES.indexOf(size)]!
  const headroom = HEADROOM[size] * (task === 'long_horizon' || task === 'implement_hard' ? 2 : 1)
  const cutoff = now - FAILURE_WINDOW_DAYS * DAY_MS
  const latestFailure = new Map<string, number>()
  for (const failure of failures) {
    if (failure.task !== task || failure.blame !== 'worker' || failure.at < cutoff || failure.at > now) continue
    latestFailure.set(failure.model, Math.max(failure.at, latestFailure.get(failure.model) ?? -Infinity))
  }

  const candidates = []
  for (const entry of catalog.routes) {
    if (model !== undefined && entry.id !== model) continue
    if (entry.available === false || (entry.lightOnly && (task !== 'quick' || size === 'large'))) continue
    const windows = available[entry.quota as keyof Availability]
    if (!windows) continue
    const left = 100 - Math.max(0, ...windows.map(w => w.used))
    if (left <= 0) continue

    const effort = LEVELS.findLast(e => OUTPUT[e] <= OUTPUT[target] && entry.efforts.includes(e))
    if (!effort) continue
    const cost = tokenCost(entry, INPUT[size], OUTPUT[effort])
    const quota = windows.length ? `${left}% left` : 'quota unknown'
    candidates.push({ entry, effort, cost, quota, left, failedAt: latestFailure.get(entry.id) })
  }

  const withHeadroom = candidates.filter(candidate => model !== undefined || candidate.left >= headroom)
  const useMostQuota = withHeadroom.length === 0
  const eligible = useMostQuota ? candidates : withHeadroom
  eligible.sort((a, b) => {
    if (useMostQuota && a.left !== b.left) return b.left - a.left
    if (a.failedAt === b.failedAt) return a.cost - b.cost
    return (a.failedAt ?? -Infinity) - (b.failedAt ?? -Infinity)
  })
  const [pick, ...others] = eligible
  if (!pick) throw new Error(`No available route for ${size} ${task}${model === undefined ? '' : ` with model "${model}"`}. Check the catalog, sign-in and quota.`)

  const { entry, effort, cost, quota, failedAt } = pick
  let selection = 'cheapest without a recent failure'
  if (model !== undefined) selection = 'User override'
  else if (useMostQuota) selection = `most quota left, no pool meets the ${headroom}% headroom requirement`
  else if (failedAt !== undefined) selection = 'least recent failure'
  const reason = [entry.id, selection, `~$${cost.toFixed(3)}`]
  for (const other of others) {
    if (useMostQuota && other.left < pick.left) continue
    if (other.failedAt === undefined || (failedAt === undefined && other.cost > cost)) continue
    const daysAgo = Math.floor((now - other.failedAt) / DAY_MS)
    reason.push(`skipped ${other.entry.id} (failed ${task} ${daysAgo}d ago)`)
  }
  reason.push(quota)
  return { harness: entry.harness as Route['harness'], model: entry.id.replace(/^agy:/, ''), effort, reason: reason.join(', ') }
}
