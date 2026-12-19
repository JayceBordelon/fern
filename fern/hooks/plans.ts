import { CROZIER, DIM, EMBER, FROND, MOSS, SECONDARY, contextBar, fit } from './tokens'
import type { Tone } from './tokens'
import type { Quotas, QuotaWindow } from '../types'

export const POLL_MS = 60_000
export const WINDOWS = ['5h', 'week'] as const
const VERSION = 1

export function report(rows: QuotaWindow[]) {
  return { version: VERSION, rows }
}

export function readQuotas(value: unknown): Quotas {
  const data = value as ReturnType<typeof report> | null
  if (data?.version !== VERSION || !Array.isArray(data.rows) || !data.rows.every(row =>
    typeof row?.plan === 'string' && /^[ -~]+$/.test(row.plan) && row.plan.trim() &&
    WINDOWS.includes(row.window) && Number.isInteger(row.used) && row.used >= 0 && row.used <= 100 &&
    (row.resets_at === null || (typeof row.resets_at === 'string' && Number.isFinite(Date.parse(row.resets_at))))
  )) return { rows: [], mismatch: true }
  return { rows: data.rows }
}

type Run = { text: string; tone: Tone }
type Plan = Partial<Record<QuotaWindow['window'], number>> & { reset: number }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const BAR = 3
const GAP = '  '
const FIGURE = 4
const RESET = 7
const WITH_BAR = BAR + 1 + FIGURE

function resetLabel(reset: number, now: number) {
  if (!Number.isFinite(reset)) return 'n/a'
  if (reset - now >= 86_400_000) return DAYS[new Date(reset).getDay()]!
  const minutes = Math.ceil((reset - now) / 60_000)
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h ' + String(minutes % 60).padStart(2, '0') + 'm'
}

function nameOf(plan: string, cells: number) {
  if (plan.length <= cells) return plan
  if (plan.startsWith('Antigravity ')) {
    if (cells >= 13) return 'AG Claude/GPT'
    return cells >= 5 ? 'AG 3p' : '3p'
  }
  if (plan === 'Antigravity') return fit('AG Gemini', cells)
  return fit(plan.split(' ')[0]!, cells)
}

function figure(used: number | undefined, column: number): Run[] {
  if (used === undefined) return [{ text: GAP + 'n/a'.padStart(column), tone: DIM }]
  const tone = used >= 90 ? EMBER : used >= 75 ? CROZIER : used >= 60 ? SECONDARY : FROND
  const percent = (used + '%').padStart(FIGURE)
  if (column === FIGURE) return [{ text: GAP + percent, tone }]
  const { fill, track } = contextBar(used, BAR)
  return [{ text: GAP + fill, tone }, { text: track, tone: MOSS }, { text: ' ' + percent, tone }]
}

export function quotaRows({ rows, mismatch }: Quotas, cells: number, now: number): Run[][] {
  const lines: Run[][] = []
  if (mismatch) lines.push([{ text: fit('update Fern', cells), tone: EMBER }])
  if (!rows.length || cells < 16) return lines

  const plans = new Map<string, Plan>()
  for (const row of rows) {
    const plan: Plan = plans.get(row.plan) ?? { reset: Infinity }
    plan[row.window] = row.used
    if (row.resets_at) {
      const reset = Date.parse(row.resets_at)
      if (reset > now) plan.reset = Math.min(plan.reset, reset)
    }
    plans.set(row.plan, plan)
  }

  const longest = Math.max(4, ...Array.from(plans.keys(), name => name.length))
  const column = cells >= longest + 2 * (GAP.length + WITH_BAR) ? WITH_BAR : FIGURE
  const room = cells - 2 * (GAP.length + column)
  const names = Math.min(longest, room)
  const resets = room >= names + GAP.length + RESET
  const header = ['Plan'.padEnd(names), '5h'.padStart(column), 'Week'.padStart(column)]
  if (resets) header.push('Resets')
  lines.push([{ text: header.join(GAP), tone: DIM }])
  for (const [name, plan] of plans) {
    const row = [
      { text: nameOf(name, names).padEnd(names), tone: SECONDARY },
      ...figure(plan['5h'], column),
      ...figure(plan.week, column),
    ]
    if (resets) row.push({ text: GAP + resetLabel(plan.reset, now), tone: DIM })
    lines.push(row)
  }
  return lines
}
