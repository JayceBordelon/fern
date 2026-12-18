import { expect, test } from 'bun:test'
import { FAMILY_MARKS, FULL_MARK, NO_MODEL, badgeRuns } from '../../fern/hooks/badge'
import { paneLines } from '../../fern/hooks/pane'
import { CHICORY, DIM, EMBER, SECONDARY, cellsOf } from '../../fern/hooks/tokens'
import type { Badge, Card, Plan } from '../../fern/types'

const text = (runs: ReadonlyArray<readonly [string, unknown]>) => runs.map(([t]) => t).join('')
const TITLED: Badge = { family: 'openai', title: 'CLI picker and fern pref', role: 'implementer', model: 'gpt-6.3-astra', effort: 'xhigh' }
const ROLE_ONLY: Badge = { family: 'openai', role: 'reviewer', model: 'gpt-6.3-astra', effort: 'xhigh' }
const DRIVER: Badge = { family: 'anthropic', model: 'claude-opus-5-5', effort: 'high' }

test('a titled badge leads with the title, drops role, and keeps model and effort dim', () => {
  const runs = badgeRuns(TITLED, CHICORY, 60)
  expect(text(runs)).toBe(`${FAMILY_MARKS.openai} CLI picker and fern pref · gpt-6.3-astra · xhigh`)
  expect(text(runs)).not.toContain('implementer')
  expect(runs.find(([t]) => t === 'CLI picker and fern pref')![1]).toBe(CHICORY)
  expect(runs.find(([t]) => t.includes('gpt-6.3-astra'))![1]).toBe(DIM)
})

test('short of room the effort goes first, then model drops so title stays whole, then title truncates', () => {
  const at = (cells: number) => text(badgeRuns(TITLED, CHICORY, cells))
  expect(at(54)).toBe(`${FAMILY_MARKS.openai} CLI picker and fern pref · gpt-6.3-astra · xhigh`)
  expect(at(44)).toBe(`${FAMILY_MARKS.openai} CLI picker and fern pref · gpt-6.3-astra`)
  expect(at(34)).toBe(`${FAMILY_MARKS.openai} CLI picker and fern pref`)
  expect(at(20)).toBe(`${FAMILY_MARKS.openai} CLI picker and f…`)
  for (let cells = 1; cells < 70; cells++) expect(cellsOf(at(cells))).toBeLessThanOrEqual(cells)
})

test('untitled badges fall back to role, and driver badges cut effort then model', () => {
  expect(text(badgeRuns(ROLE_ONLY, CHICORY, 60))).toBe(`${FAMILY_MARKS.openai} reviewer · gpt-6.3-astra · xhigh`)
  expect(text(badgeRuns(ROLE_ONLY, CHICORY, 28))).toBe(`${FAMILY_MARKS.openai} reviewer · gpt-6.3-astra`)
  expect(text(badgeRuns(ROLE_ONLY, CHICORY, 16))).toBe(`${FAMILY_MARKS.openai} reviewer`)
  expect(text(badgeRuns(DRIVER, CHICORY, 30))).toBe(`${FAMILY_MARKS.anthropic} claude-opus-5-5 · high`)
  expect(text(badgeRuns(DRIVER, CHICORY, 20))).toBe(`${FAMILY_MARKS.anthropic} claude-opus-5-5`)
  expect(text(badgeRuns(DRIVER, CHICORY, 12))).toBe(`${FAMILY_MARKS.anthropic} claude-o…`)
})

test('full access always shows, in ember, and an unknown model says so', () => {
  const runs = badgeRuns({ ...TITLED, full: true }, CHICORY, 20)
  expect(text(runs)).toContain(FULL_MARK)
  expect(text(runs)).toBe(`${FAMILY_MARKS.openai} CLI picke… ! full`)
  expect(runs.find(([t]) => t === FULL_MARK)![1]).toBe(EMBER)
  expect(text(badgeRuns({ family: 'anthropic' }, CHICORY, 40))).toBe(`${FAMILY_MARKS.anthropic} ${NO_MODEL}`)
})

test('every family mark is two braille cells in the scene\'s own style', () => {
  for (const mark of Object.values(FAMILY_MARKS)) {
    expect(cellsOf(mark)).toBe(2)
    for (const char of mark) expect(char.codePointAt(0)!).toBeGreaterThanOrEqual(0x2800)
  }
})

test('badged friends lead with title on row 1 and progress with milestone on row 2, staying inside any width', () => {
  const now = 1_800_000_100_000
  const cards: Card[] = Array.from({ length: 10 }, (_, i) => ({
    id: `w${i}`,
    description: 'CLI picker and fern pref',
    type: 'implementer',
    startTime: now - 9000 + i,
    outcome: 'running',
    color: i % 8,
    badge: { ...TITLED, family: i % 2 === 0 ? 'openai' : 'anthropic' },
  }))
  const plans: Record<string, Plan> = { w0: { names: ['Inspect', 'Plan', 'Write CLI tests', 'Docs', 'Verify'], reached: [true, true, false, false, false] } }
  for (const cells of [24, 32, 44, 60, 100]) {
    for (const height of [8, 16, 30, 50]) {
      const lines = paneLines(cards, plans, cells, now, height, undefined, true, DRIVER)
      for (const line of lines) expect(line.reduce((sum, seg) => sum + cellsOf(seg.text), 0)).toBeLessThanOrEqual(cells)
    }
  }
  const wide = paneLines(cards.slice(0, 1), plans, 60, now, 30, undefined, true).map(line => line.map(seg => seg.text).join(''))
  expect(wide[2]).toContain('CLI picker and fern pref · gpt-6.3-astra · xhigh')
  expect(wide[3]).toContain('2/5 ⠶⠶⠒⠒⠒ Write CLI tests')
  const narrow = paneLines(cards.slice(0, 1), plans, 24, now, 30, undefined, true).map(line => line.map(seg => seg.text).join(''))
  expect(narrow[2]).toContain('CLI picker and…')
  expect(narrow[3]).toContain('2/5 ⠶⠶⠒⠒⠒ Write CL…')
})

test('without badges the Agents pane leads with title, truncates milestone first then title, and keeps model dim', () => {
  const now = 1_800_000_100_000
  const card: Card = { id: 'a', description: 'CLI picker and fern pref', type: 'implementer', model: 'opus', startTime: now - 9000, outcome: 'running', color: 0 }
  const plan: Record<string, Plan> = { a: { names: ['Inspect', 'Plan', 'Write CLI tests', 'Docs', 'Verify'], reached: [true, true, false, false, false] } }
  const wide = paneLines([card], plan, 68, now, 30, undefined, true)
  const wideRow = wide[2]!.map(seg => seg.text).join('')
  expect(wideRow).toContain('CLI picker and fern pref · 2/5 ⠶⠶⠒⠒⠒ Write CLI tests · opus')
  expect(wide[2]!.find(seg => seg.text === 'Write CLI tests')?.color).toBeDefined()
  expect(wide[2]!.find(seg => seg.text === ' · opus')?.color).toBeDefined()
  const mid = paneLines([card], plan, 44, now, 30, undefined, true)[2]!.map(seg => seg.text).join('')
  expect(mid).toContain('CLI picker and fern pref · 2/5 Write C…')
  const tight = paneLines([card], plan, 26, now, 30, undefined, true)[2]!.map(seg => seg.text).join('')
  expect(tight).toContain('CLI picker and… · 2/5')
  expect(SECONDARY).toBeDefined()
})
