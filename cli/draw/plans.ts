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
type Tier = { bar: number; resets: boolean; gap: string; heads: [string, string]; right: boolean; names: 'full' | 'short' | 'min' }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const FIGURE = 4
const DAY = 86_400_000
const WIDE: [string, string] = ['5h used', 'Week used']
// From the widest layout to the narrowest. The first one that fits wins.
const TIERS: Tier[] = [
  { bar: 5, resets: true, gap: '   ', heads: WIDE, right: false, names: 'full' },
  { bar: 3, resets: true, gap: '  ', heads: WIDE, right: false, names: 'short' },
  { bar: 0, resets: true, gap: '  ', heads: WIDE, right: false, names: 'short' },
  { bar: 0, resets: false, gap: '  ', heads: ['5h', 'Week'], right: true, names: 'min' },
]

function resetLabel(reset: number, now: number) {
  if (reset - now >= DAY) return DAYS[new Date(reset).getDay()]!
  const minutes = Math.min(1439, Math.ceil((reset - now) / 60_000))
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0') + 'm'
}

const isGemini = (plan: string) => plan === 'Antigravity' || plan === 'Antigravity Gemini'

function nameOf(plan: string, cells: number) {
  if (plan.length <= cells) return plan
  if (isGemini(plan)) {
    if (cells >= 9) return 'AG Gemini'
    return cells >= 6 ? 'AG Gem' : fit('Gem', cells)
  }
  if (plan.startsWith('Antigravity ')) {
    if (cells >= 13) return 'AG Claude/GPT'
    return cells >= 5 ? 'AG 3p' : fit('3p', cells)
  }
  return fit(plan.split(' ')[0]!, cells)
}

// The narrowest name that still reads as itself.
function floorOf(plan: string) {
  if (isGemini(plan)) return 6
  return plan.startsWith('Antigravity ') ? 5 : plan.split(' ')[0]!.length
}

function toneOf(used: number) {
  return used >= 90 ? EMBER : used >= 75 ? CROZIER : used >= 60 ? SECONDARY : FROND
}

function widthOf(window: Window | undefined, tier: Tier, now: number) {
  if (!window) return 0
  const figure = tier.bar ? tier.bar + 1 + FIGURE : FIGURE
  return tier.resets && Number.isFinite(window.reset) ? figure + SEPARATOR.length + resetLabel(window.reset, now).length : figure
}

function cell(window: Window | undefined, tier: Tier, width: number, now: number, last: boolean): Run[] {
  const runs: Run[] = []
  let used = 0
  if (!window) {
    used = tier.right ? width : 2
    runs.push({ text: tier.right ? '--'.padStart(width) : '--', tone: DIM })
  } else {
    const tone = toneOf(window.used)
    const percent = (window.used + '%').padStart(FIGURE)
    used = widthOf(window, tier, now)
    if (tier.bar) {
      const { fill, track } = contextBar(window.used, tier.bar)
      runs.push({ text: fill, tone }, { text: track, tone: MOSS }, { text: ' ' + percent, tone })
    } else {
      runs.push({ text: percent, tone })
    }
    if (tier.resets && Number.isFinite(window.reset)) runs.push({ text: SEPARATOR + resetLabel(window.reset, now), tone: DIM })
  }
  if (!last && width > used) runs.push({ text: ' '.repeat(width - used), tone: DIM })
  return runs
}

export function quotaRows({ rows, mismatch }: Quotas, cells: number, now: number): Run[][] {
  const lines: Run[][] = []
  if (mismatch) lines.push([{ text: fit('update Fern', cells), tone: EMBER }])
  if (!rows.length || cells < 16) return lines

  const plans = new Map<string, Plan>()
  for (const row of rows) {
    const plan: Plan = plans.get(row.plan) ?? {}
    const reset = row.resets_at ? Date.parse(row.resets_at) : Infinity
    plan[row.window] = { used: row.used, reset: reset > now ? reset : Infinity }
    plans.set(row.plan, plan)
  }

  const longest = Math.max(4, ...Array.from(plans.keys(), name => name.length))
  const shortest = Math.max(4, ...Array.from(plans.keys(), floorOf))
  let layout = TIERS[TIERS.length - 1]!
  let columns: [number, number] = [FIGURE, FIGURE]
  let names = 4
  for (const tier of TIERS) {
    const sizes = WINDOWS.map((window, index) =>
      Math.max(tier.heads[index]!.length, ...Array.from(plans.values(), plan => widthOf(plan[window], tier, now)))) as [number, number]
    const room = cells - 2 * tier.gap.length - sizes[0] - sizes[1]
    const need = tier.names === 'full' ? longest : tier.names === 'short' ? Math.min(longest, shortest) : 4
    if (room >= need || tier === TIERS[TIERS.length - 1]) {
      layout = tier
      columns = sizes
      names = Math.min(longest, room)
      break
    }
  }

  const { gap, heads, right } = layout
  const align = (text: string, width: number) => right ? text.padStart(width) : text.padEnd(width)
  const header = ['Plan'.padEnd(names), align(heads[0], columns[0]), align(heads[1], columns[1])].join(gap).trimEnd()
  lines.push([{ text: header, tone: DIM }])
  for (const [name, plan] of plans) {
    lines.push([
      { text: nameOf(name, names).padEnd(names), tone: SECONDARY },
      { text: gap, tone: DIM },
      ...cell(plan['5h'], layout, columns[0], now, false),
      { text: gap, tone: DIM },
      ...cell(plan.week, layout, columns[1], now, true),
    ])
  }
  return lines
}
