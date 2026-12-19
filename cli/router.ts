// One pass over the shipped catalog. A missing pool means signed out. An empty list means
// signed in with no reported limits. Each window measures the share already used.
import type { QuotaWindow } from './draw/types'
import type { Harness } from './config'
import catalog from './models.json'

export type Availability = Partial<Record<'claude' | 'codex' | 'gemini' | '3p', QuotaWindow[]>>
export type Route = { harness: Harness; model: string; effort: string; reason: string }

export const TASKS = ['explore', 'research', 'implement', 'implement_hard', 'review', 'long_horizon', 'quick'] as const
export const SIZES = ['small', 'medium', 'large'] as const
export type Task = typeof TASKS[number]
export type Size = typeof SIZES[number]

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

export function route(task: Task, size: Size, available: Availability, model?: string): Route {
  if (!TASKS.includes(task)) throw new Error(`Choose a task type from ${TASKS.join(', ')}.`)
  if (!SIZES.includes(size)) throw new Error(`Choose a size from ${SIZES.join(', ')}.`)
  const floor = task === 'implement_hard' || task === 'long_horizon' ? 5 : 4
  const target = EFFORT[task][SIZES.indexOf(size)]!
  const input = INPUT[size]
  let best: Route | undefined
  let lowest = Infinity
  for (const entry of catalog.routes) {
    if (model !== undefined && entry.id !== model) continue
    if (entry.available === false || (entry.lightOnly && (task !== 'quick' || size === 'large'))) continue
    const fit = entry.fit[task]
    const windows = available[entry.quota as keyof Availability]
    if (fit < floor || !windows) continue
    const left = 100 - Math.max(0, ...windows.map(w => w.used))
    if (left <= 0) continue

    const effort = LEVELS.findLast(e => OUTPUT[e] <= OUTPUT[target] && entry.efforts.includes(e))
    if (!effort) continue
    const cost = tokenCost(entry, input, OUTPUT[effort])
    const score = cost / (fit * left)
    if (score >= lowest) continue
    lowest = score
    const quota = windows.length ? `${left}% left` : 'quota unknown'
    const reason = `${model ? 'User override, ' : ''}${size} ${task}, fit ${fit}/5, ~$${cost.toFixed(3)}, ${quota}`
    best = { harness: entry.harness as Route['harness'], model: entry.id.replace(/^agy:/, ''), effort, reason }
  }
  if (!best) throw new Error(`No available route for ${size} ${task}${model === undefined ? '' : ` with model "${model}"`}. Check the catalog, sign-in, quota and required fit (${floor}/5).`)
  return best
}
