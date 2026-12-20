import { expect, test } from 'bun:test'
import { planLines } from '../view'
import { quotaRows, readQuotas } from '../draw/plans'
import { CROZIER, DIM, EMBER, FROND, MOSS, SECONDARY, cellsOf } from '../draw/tokens'
import type { QuotaWindow } from '../draw/types'

const now = new Date(2026, 11, 18, 12).getTime()
const after = (mins: number) => new Date(now + mins * 60_000).toISOString()
const DAY = 1440
const rows: QuotaWindow[] = [
  { plan: 'ChatGPT Pro Lite', window: 'week', used: 21, resets_at: after(6 * DAY) },
  { plan: 'Antigravity Gemini', window: '5h', used: 23, resets_at: after(215) },
  { plan: 'Antigravity Gemini', window: 'week', used: 27, resets_at: after(4 * DAY) },
  { plan: 'Antigravity Claude/GPT', window: '5h', used: 6, resets_at: after(21) },
  { plan: 'Antigravity Claude/GPT', window: 'week', used: 3, resets_at: after(3 * DAY) },
]

const lines = (data: QuotaWindow[], width: number) => quotaRows({ rows: data }, width, now).map(line => line.map(run => run.text).join(''))
const table = (width: number) => lines(rows, width)

test('one row each for Claude, GPT and AGY, whatever plan tier or pool they report', () => {
  const data: QuotaWindow[] = [{ plan: 'Claude Max 20x', window: 'week', used: 82, resets_at: after(3 * DAY) }, ...rows]
  expect(lines(data, 80).map(line => line.split(' ')[0])).toEqual(['Plan', 'Claude', 'GPT', 'AGY'])
})

test('AGY shows the pool closest to its limit, with that pool\'s reset', () => {
  const [, , agy] = table(62)
  expect(agy).toContain('23% · 3h35m')
  expect(agy).toContain('27% · Tue')
  expect(agy).not.toContain('6%')
})

test('AGY shows one pool whole, never the best window of each', () => {
  const data: QuotaWindow[] = [
    { plan: 'Antigravity Gemini', window: '5h', used: 95, resets_at: after(30) },
    { plan: 'Antigravity Gemini', window: 'week', used: 10, resets_at: after(2 * DAY) },
    { plan: 'Antigravity Claude/GPT', window: '5h', used: 5, resets_at: after(200) },
    { plan: 'Antigravity Claude/GPT', window: 'week', used: 80, resets_at: after(4 * DAY) },
  ]
  const [, agy] = lines(data, 62)
  expect(agy).toContain('95% · 30m')
  expect(agy).toContain('10% · Sun')
  expect(agy).not.toContain('80%')
})

test('wide rows fill every cell, odd widths included', () => {
  for (let width = 49; width <= 100; width++) expect(cellsOf(table(width)[2]!)).toBe(width)
})

test('wide: bars stretch so the table spans every cell, -- for a missing window', () => {
  for (const width of [50, 62, 100]) {
    const [header, gpt, agy] = table(width) as [string, string, string]
    expect(header.startsWith('Plan   5h used')).toBe(true)
    expect(gpt.startsWith('GPT    --')).toBe(true)
    expect(cellsOf(agy)).toBe(width)
  }
  expect(table(100)[2]!.match(/[⠶⠖⠒]+/)![0]!.length).toBeGreaterThan(table(62)[2]!.match(/[⠶⠖⠒]+/)![0]!.length)
})

test('every column starts at the same x on every row', () => {
  const [header, ...body] = table(70) as [string, ...string[]]
  const starts = [header.indexOf('5h used'), header.indexOf('Week used')]
  expect(starts[0]).toBeGreaterThan(0)
  for (const line of body) {
    for (const start of starts) {
      expect(line[start]).not.toBe(' ')
      expect(line[start - 1]).toBe(' ')
    }
  }
})

test('each window keeps its own reset and formats it by how far away it is', () => {
  const data: QuotaWindow[] = [
    { plan: 'A', window: '5h', used: 10, resets_at: after(65) },
    { plan: 'A', window: 'week', used: 10, resets_at: after(DAY) },
    { plan: 'B', window: '5h', used: 10, resets_at: after(1439.5) },
    { plan: 'B', window: 'week', used: 10, resets_at: after(30 * DAY) },
    { plan: 'C', window: '5h', used: 10, resets_at: after(0.5) },
  ]
  const [, a, b, c] = lines(data, 80)
  expect(a).toContain('1h05m')
  expect(a).toContain('· Sat')
  expect(b).toContain('23h59m')
  expect(b).toContain('· ' + ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(now + 30 * DAY * 60_000).getDay()])
  expect(c).toContain('· 1m')
})

test('a missing or past reset leaves the suffix out instead of printing n/a', () => {
  const data: QuotaWindow[] = [
    { plan: 'Claude', window: '5h', used: 12, resets_at: null },
    { plan: 'Claude', window: 'week', used: 40, resets_at: after(-5) },
  ]
  for (const width of [40, 62, 100]) {
    const [, row] = lines(data, width)
    expect(row).not.toContain('n/a')
    expect(row).not.toContain('·')
    expect(row!.trimEnd().endsWith('40%')).toBe(true)
  }
})

test('colors come from the tokens at 59, 60, 75 and 90', () => {
  const data: QuotaWindow[] = [
    { plan: 'Claude', window: '5h', used: 59, resets_at: after(30) },
    { plan: 'Claude', window: 'week', used: 75, resets_at: after(2 * DAY) },
    { plan: 'ChatGPT Pro', window: '5h', used: 60, resets_at: after(30) },
  ]
  const runs = quotaRows({ rows: [...data, { plan: 'ChatGPT Pro', window: 'week', used: 90, resets_at: null }] }, 80, now).flat()
  const tone = (text: string) => runs.find(run => run.text.trim() === text)?.tone
  expect(tone('59%')).toBe(FROND)
  expect(tone('60%')).toBe(SECONDARY)
  expect(tone('75%')).toBe(CROZIER)
  expect(tone('90%')).toBe(EMBER)
  expect(runs[0]!.tone).toBe(DIM)
  expect(runs[0]!.text).toContain('5h used')
  expect(tone('Claude')).toBe(SECONDARY)
  expect(tone('GPT')).toBe(SECONDARY)
  expect(runs.find(run => run.text.startsWith(' · '))?.tone).toBe(DIM)
  expect(runs.find(run => run.text.includes('⠶'))?.tone).toBe(FROND)
  expect(runs.find(run => run.tone === MOSS)).toBeDefined()
  const missing = quotaRows({ rows }, 80, now).flat().find(run => run.text.startsWith('--'))
  expect(missing?.tone).toBe(DIM)
})

test('medium: no bars, resets kept', () => {
  expect(table(34)).toEqual([
    'Plan  5h used       Week used',
    'GPT   --             21% · Thu',
    'AGY    23% · 3h35m   27% · Tue',
  ])
})

test('narrow: bare percentages under 5h and Week, no resets', () => {
  expect(table(24)).toEqual([
    'Plan    5h  Week',
    'GPT     --   21%',
    'AGY    23%   27%',
  ])
})

test('no row is ever wider than the cells it is given', () => {
  for (let width = 16; width <= 100; width++) {
    const out = table(width)
    expect(out).toHaveLength(3)
    for (const line of out) expect(cellsOf(line)).toBeLessThanOrEqual(width)
    // Every figure stays readable.
    for (const percent of ['21%', '23%', '27%']) expect(out.join('\n')).toContain(percent)
  }
  expect(quotaRows({ rows }, 15, now)).toEqual([])
})

test('a plan from an unknown provider keeps its first word', () => {
  const data: QuotaWindow[] = [{ plan: 'Mistral Pro', window: '5h', used: 60, resets_at: after(15) }]
  expect(lines(data, 24)[1]).toBe('Mistral   60%    --')
})

test('unsupported responses show an update hint, a valid empty report has no rows', () => {
  for (const data of [{ codex: [] }, { version: 2, rows }, { version: 1, rows: [null] }, { version: 1, rows: [{ ...rows[0], resets_at: 'bad' }] }]) {
    expect(quotaRows(readQuotas(data), 24, now)[0]?.[0]?.text).toBe('update Fern')
    expect(quotaRows(readQuotas(data), 24, now)[0]?.[0]?.tone).toBe(EMBER)
  }
  expect(quotaRows(readQuotas({ version: 1, rows: [] }), 24, now)).toEqual([])
})

test('the viewer reserves space for the full scene before adding Plans', () => {
  const out = planLines({ rows }, 26, 23, now)
  expect(out.map(line => line.map(run => run.text).join(''))).toEqual([' Plans', ...table(24).map(line => ' ' + line)])
  expect(planLines({ rows }, 26, 12, now)).toEqual([])
})
