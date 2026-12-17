import { expect, test } from 'bun:test'
import { FAMILY_MARKS, FULL_MARK, NO_MODEL, badgeRuns } from '../../fern/hooks/badge'
import { paneLines } from '../../fern/hooks/pane'
import { CHICORY, DIM, EMBER, cellsOf } from '../../fern/hooks/tokens'
import type { Badge, Card } from '../../fern/types'

const text = (runs: ReadonlyArray<readonly [string, unknown]>) => runs.map(([t]) => t).join('')
const BADGE: Badge = { family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh', profile: 'work', role: 'reviewer' }

test('a badge reads mark, role, model, effort and profile when there is room', () => {
  expect(text(badgeRuns(BADGE, CHICORY, 60))).toBe(`${FAMILY_MARKS.openai} reviewer gpt-6.3-astra · xhigh · work`)
})

test('short of room the profile goes first, then the effort, then the role, and the model is cut last', () => {
  const at = (cells: number) => text(badgeRuns(BADGE, CHICORY, cells))
  expect(at(36)).toBe(`${FAMILY_MARKS.openai} reviewer gpt-6.3-astra · xhigh`)
  expect(at(28)).toBe(`${FAMILY_MARKS.openai} reviewer gpt-6.3-astra`)
  expect(at(18)).toBe(`${FAMILY_MARKS.openai} gpt-6.3-astra`)
  expect(at(10)).toBe(`${FAMILY_MARKS.openai} gpt-6.…`)
  for (let cells = 1; cells < 70; cells++) expect(cellsOf(at(cells))).toBeLessThanOrEqual(cells)
})

test('full access always shows, in ember, and an unknown model says so', () => {
  const runs = badgeRuns({ ...BADGE, full: true }, CHICORY, 16)
  expect(text(runs)).toContain(FULL_MARK)
  expect(runs.find(([t]) => t === FULL_MARK)![1]).toBe(EMBER)
  expect(text(badgeRuns({ family: 'anthropic' }, CHICORY, 40))).toBe(`${FAMILY_MARKS.anthropic} ${NO_MODEL}`)
  expect(badgeRuns(BADGE, CHICORY, 40).find(([t]) => t.startsWith('gpt'))![1]).toBe(DIM)
})

test('every family mark is two braille cells in the scene\'s own style', () => {
  for (const mark of Object.values(FAMILY_MARKS)) {
    expect(cellsOf(mark)).toBe(2)
    for (const char of mark) expect(char.codePointAt(0)!).toBeGreaterThanOrEqual(0x2800)
  }
})

test('badged friends take two rows a track and every row stays inside the pane, at any width', () => {
  const now = 1_800_000_100_000
  const cards: Card[] = Array.from({ length: 10 }, (_, i) => ({ id: `w${i}`, description: 'Task', type: 'implementer', startTime: now - 9000 + i, outcome: 'running', color: i % 8, badge: { ...BADGE, family: i % 2 === 0 ? 'openai' : 'anthropic' } }))
  for (const cells of [24, 32, 44, 60, 100]) {
    for (const height of [8, 16, 30, 50]) {
      const lines = paneLines(cards, {}, cells, now, height, undefined, true, { family: 'anthropic', model: 'claude-opus-5-5', profile: 'work' })
      for (const line of lines) expect(line.reduce((sum, seg) => sum + cellsOf(seg.text), 0)).toBeLessThanOrEqual(cells)
    }
  }
  const lines = paneLines(cards.slice(0, 1), {}, 60, now, 30, undefined, true)
  const rows = lines.map(line => line.map(seg => seg.text).join(''))
  expect(rows[2]).toContain('reviewer gpt-6.3-astra')
  expect(rows[3]).toContain('Task')
})

test('without badges the Agents pane is drawn as before: one row a track', () => {
  const now = 1_800_000_100_000
  const card: Card = { id: 'a', description: 'Task', type: 'implementer', startTime: now - 9000, outcome: 'running', color: 0 }
  const rows = paneLines([card], {}, 44, now, 30, undefined, true).map(line => line.map(seg => seg.text).join(''))
  expect(rows[2]).toContain('Task')
  expect(rows[3]!.trim()).not.toContain('Task')
})
