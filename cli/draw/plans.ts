import { CROZIER, DIM, EMBER, FROND, MOSS, SECONDARY, SEPARATOR, contextBar, fit } from './tokens'
import type { Tone } from './tokens'
import type { Quotas, QuotaWindow } from './types'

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
type Window = { used: number; reset: number }
type Plan = Partial<Record<QuotaWindow['window'], Window>>
type Tier = { bars: boolean; resets: boolean; gap: string; heads: [string, string]; right: boolean }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const FIGURE = 4
const MIN_BAR = 3
const DAY = 86_400_000
const WIDE: [string, string] = ['5h used', 'Week used']
// From the widest layout to the narrowest. The first one that fits wins.
const TIERS: Tier[] = [
  { bars: true, resets: true, gap: '   ', heads: WIDE, right: false },
  { bars: false, resets: true, gap: '  ', heads: WIDE, right: false },
  { bars: false, resets: false, gap: '  ', heads: ['5h', 'Week'], right: true },
]
// Each provider is one row, whatever plan tier it reports.
const FAMILIES: [string, string][] = [['Claude', 'Claude'], ['ChatGPT', 'GPT'], ['Antigravity', 'AGY']]

function resetLabel(reset: number, now: number) {
  if (reset - now >= DAY) return DAYS[new Date(reset).getDay()]!
  const minutes = Math.min(1439, Math.ceil((reset - now) / 60_000))
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0') + 'm'
}

const familyOf = (plan: string) => FAMILIES.find(([prefix]) => plan === prefix || plan.startsWith(prefix + ' '))?.[1] ?? plan.split(' ')[0]!

function toneOf(used: number) {
  return used >= 90 ? EMBER : used >= 75 ? CROZIER : used >= 60 ? SECONDARY : FROND
}

function closest(pools: Plan[]) {
  const peak = (pool: Plan) => Math.max(0, ...WINDOWS.map(window => pool[window]?.used ?? 0))
  return pools.reduce((best, pool) => peak(pool) > peak(best) ? pool : best)
}

function cell(window: Window | undefined, reset: string, tier: Tier, bar: number, resets: number, width: number, last: boolean): Run[] {
  const runs: Run[] = []
  if (!window) {
    runs.push({ text: tier.right ? '--'.padStart(width) : '--', tone: DIM })
  } else {
    const tone = toneOf(window.used)
    if (tier.bars) {
      const { fill, track } = contextBar(window.used, bar)
      runs.push({ text: fill, tone }, { text: track, tone: MOSS }, { text: ' ', tone })
    }
    runs.push({ text: (window.used + '%').padStart(FIGURE), tone })
    if (reset) runs.push({ text: last ? reset : reset.padEnd(resets), tone: DIM })
    else if (!last && resets) runs.push({ text: ' '.repeat(resets), tone: DIM })
  }
  const used = runs.reduce((sum, run) => sum + run.text.length, 0)
  if (!last && width > used) runs.push({ text: ' '.repeat(width - used), tone: DIM })
  return runs
}

export function quotaRows({ rows, mismatch }: Quotas, cells: number, now: number): Run[][] {
  const lines: Run[][] = []
  if (mismatch) lines.push([{ text: fit('update Fern', cells), tone: EMBER }])
  if (!rows.length || cells < 16) return lines

  // A provider with several pools shows the whole pool closest to its limit.
  const families = new Map<string, Map<string, Plan>>()
  for (const row of rows) {
    const name = familyOf(row.plan)
    const pools = families.get(name) ?? new Map<string, Plan>()
    const pool = pools.get(row.plan) ?? {}
    const reset = row.resets_at ? Date.parse(row.resets_at) : Infinity
    const before = pool[row.window]
    if (!before || row.used > before.used) pool[row.window] = { used: row.used, reset: reset > now ? reset : Infinity }
    pools.set(row.plan, pool)
    families.set(name, pools)
  }
  const plans = new Map(Array.from(families, ([name, pools]) => [name, closest(Array.from(pools.values()))]))

  const names = Math.min(Math.max(4, ...Array.from(plans.keys(), name => name.length)), cells - 2 * FIGURE - 4)
  const all = Array.from(plans.values())
  const labels = new Map(all.map(plan => [plan, WINDOWS.map(window => {
    const entry = plan[window]
    return entry && Number.isFinite(entry.reset) ? SEPARATOR + resetLabel(entry.reset, now) : ''
  })]))
  for (const tier of TIERS) {
    const resets = (tier.resets
      ? WINDOWS.map((_, i) => Math.max(0, ...all.map(plan => labels.get(plan)![i]!.length)))
      : [0, 0]) as [number, number]
    const room = cells - names - 2 * tier.gap.length
    let bars: [number, number] = [0, 0]
    let columns = WINDOWS.map((_, i) => Math.max(tier.heads[i]!.length, FIGURE + resets[i]!)) as [number, number]
    if (tier.bars) {
      // Both bars share what is left of the width, so the table spans the pane.
      const bar = Math.floor((room - 2 * (FIGURE + 1) - resets[0] - resets[1]) / 2)
      columns = [bar + 1 + FIGURE + resets[0], room - (bar + 1 + FIGURE + resets[0])]
      bars = [columns[0] - 1 - FIGURE - resets[0], columns[1] - 1 - FIGURE - resets[1]]
      if (bars[0] < MIN_BAR || bars[1] < MIN_BAR || columns[0] < tier.heads[0].length || columns[1] < tier.heads[1].length) continue
    } else if (room < columns[0] + columns[1] && tier !== TIERS[TIERS.length - 1]) continue
    const { gap, heads, right } = tier
    const align = (text: string, width: number) => right ? text.padStart(width) : text.padEnd(width)
    lines.push([{ text: ['Plan'.padEnd(names), align(heads[0], columns[0]), align(heads[1], columns[1])].join(gap).trimEnd(), tone: DIM }])
    for (const [name, plan] of plans) {
      const reset = tier.resets ? labels.get(plan)! : ['', '']
      lines.push([
        { text: fit(name, names).padEnd(names), tone: SECONDARY },
        { text: gap, tone: DIM },
        ...cell(plan['5h'], reset[0]!, tier, bars[0], resets[0], columns[0], false),
        { text: gap, tone: DIM },
        ...cell(plan.week, reset[1]!, tier, bars[1], resets[1], columns[1], true),
      ])
    }
    return lines
  }
  return lines
}
