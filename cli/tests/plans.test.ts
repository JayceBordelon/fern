import { expect, test } from 'bun:test'
import { planLines } from '../view'
import { quotaRows, readQuotas } from '../../fern/hooks/plans'
import { CROZIER, DIM, EMBER, FROND, SECONDARY, cellsOf } from '../../fern/hooks/tokens'
import type { QuotaWindow } from '../../fern/types'

const now = new Date(2026, 11, 18, 12).getTime()
const after = (mins: number) => new Date(now + mins * 60_000).toISOString()
const rows: QuotaWindow[] = [
  { plan: 'Claude Max 20x', window: 'week', used: 75, resets_at: after(3000) },
  { plan: 'ChatGPT', window: 'week', used: 90, resets_at: after(3 * 1440) },
  { plan: 'Claude Max 20x', window: '5h', used: 59, resets_at: after(65) },
  { plan: 'Antigravity', window: '5h', used: 60, resets_at: after(15) },
  { plan: 'Antigravity Claude/GPT', window: '5h', used: 100, resets_at: null },
]

const table = (width: number) => quotaRows({ rows }, width, now).map(line => line.map(run => run.text).join(''))

test('one line per plan, soonest reset, missing windows and usage tones', () => {
  expect(table(60)).toEqual([
    'Plan                          5h      Week  Resets',
    'Claude Max 20x          ⠶⠶⠒  59%  ⠶⠶⠖  75%  1h 05m',
    'ChatGPT                      n/a  ⠶⠶⠖  90%  Mon',
    'Antigravity             ⠶⠶⠒  60%       n/a  15m',
    'Antigravity Claude/GPT  ⠶⠶⠶ 100%       n/a  n/a',
  ])
  const runs = quotaRows({ rows }, 60, now).flat()
  const tone = (text: string) => runs.find(run => run.text.trim() === text)?.tone
  expect(tone('59%')).toBe(FROND)
  expect(tone('60%')).toBe(SECONDARY)
  expect(tone('75%')).toBe(CROZIER)
  expect(tone('90%')).toBe(EMBER)
  expect(tone('n/a')).toBe(DIM)
})

test('a narrow table drops resets, bars, then long names without losing percentages', () => {
  expect(table(42)[1]).toBe('Claude Max 20x          ⠶⠶⠒  59%  ⠶⠶⠖  75%')
  expect(table(34)[1]).toBe('Claude Max 20x           59%   75%')
  expect(table(24)).toEqual([
    'Plan            5h  Week',
    'Claude         59%   75%',
    'ChatGPT        n/a   90%',
    'Antigravity    60%   n/a',
    'AG 3p         100%   n/a',
  ])
  for (let width = 16; width < 65; width++) {
    const lines = table(width)
    expect(lines).toHaveLength(5)
    for (const line of lines) expect(cellsOf(line)).toBeLessThanOrEqual(width)
  }
})

test('unsupported responses show an update hint, a valid empty report has no rows', () => {
  for (const data of [{ codex: [] }, { version: 2, rows }, { version: 1, rows: [null] }, { version: 1, rows: [{ ...rows[0], resets_at: 'bad' }] }]) {
    expect(quotaRows(readQuotas(data), 24, now)[0]?.[0]?.text).toBe('update Fern')
  }
  expect(quotaRows(readQuotas({ version: 1, rows: [] }), 24, now)).toEqual([])
})

test('the viewer reserves space for the full scene before adding Plans', () => {
  const lines = planLines({ rows }, 26, 23, now)
  expect(lines.map(line => line.map(run => run.text).join(''))).toEqual([' Plans', ...table(24).map(line => ' ' + line)])
  expect(planLines({ rows }, 26, 12, now)).toEqual([])
})
