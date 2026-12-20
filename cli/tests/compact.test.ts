import { expect, test } from 'bun:test'
import { COMPACT_CAP, COMPACT_ROWS, Scene, compactLines, compactSize, diffRows, expiryAt, liveOf, wakeDelay } from '../draw/compact'
import type { Compact } from '../draw/compact'
import { EASE_MS, FRAME_MS, GARDEN, heightOf } from '../draw/garden'
import type { Size } from '../draw/garden'
import type { Lines, Segment } from '../draw/pane'
import { CREW, DIM, DONE_MARK, EMBER, SPINNER, STILL_DOT, WILT_MARK, cellsOf, display, paint } from '../draw/tokens'
import type { Card, Plan } from '../draw/types'
import { LINGER_MS, row } from '../view'

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const TASKS = ['Restyle the countdown', 'Review the diff', 'Find the timer API', 'Cover the tick', 'Update the README', 'Check contrast', 'Trim the bundle', 'Profile the tick']

function card(i: number, over: Partial<Card> = {}): Card {
  return {
    id: `a${i}`,
    description: TASKS[i % TASKS.length]!,
    type: 'implementer',
    startTime: T0 + i * SECOND,
    outcome: 'running',
    color: i % CREW.length,
    badge: { family: 'anthropic', model: 'claude-opus-5-5', effort: 'high' },
    ...over,
  }
}

function plan(total: number, reached: number): Plan {
  return { names: Array.from({ length: total }, () => ''), reached: Array.from({ length: total }, (_, i) => i < reached) }
}

function frameOf(over: Partial<Compact> = {}): Compact {
  return { cards: [], plans: {}, cells: 24, rows: 12, now: T0, garden: GARDEN, isStill: false, percent: 64, ...over }
}

// What a terminal shows of each row: the colors taken out, the cells kept.
function screen(lines: Lines, cells: number) {
  return lines.map(line => row(line, cells).replace(/\x1b\[[0-9;]*m/g, ''))
}

function width(line: readonly Segment[]) {
  return line.reduce((sum, one) => sum + cellsOf(one.text), 0)
}

// The first segment whose text is `text`, so its color can be checked.
function segmentOf(lines: Lines, text: string) {
  return lines.flat().find(one => one.text === text)
}

function motion(still: boolean, fn: () => void) {
  const before = display.isStill
  display.isStill = still
  try {
    fn()
  } finally {
    display.isStill = before
  }
}

test('the header is the name, and the context fill at the right edge', () => {
  // The fill sits to the right with one cell of gutter, so the gap is what is left between the two.
  const [head24] = screen(compactLines(frameOf({ cells: 24, percent: 64 })), 24)
  expect(head24!.trimEnd()).toBe(' fern' + ' '.repeat(7) + '64% context')
  const [head20] = screen(compactLines(frameOf({ cells: 20, percent: 64 })), 20)
  expect(head20!.trimEnd()).toBe(' fern' + ' '.repeat(3) + '64% context')
  const [head28] = screen(compactLines(frameOf({ cells: 28, percent: 100 })), 28)
  expect(head28!.trimEnd()).toBe(' fern' + ' '.repeat(10) + '100% context')
  for (const cells of [20, 24, 28]) {
    const [head] = screen(compactLines(frameOf({ cells, percent: 64 })), cells)
    expect(cellsOf(head!)).toBe(cells)
  }
})

test('the header says -- while the harness reports no context window', () => {
  const [head] = screen(compactLines(frameOf({ cells: 24, percent: undefined })), 24)
  expect(head!.trimEnd()).toBe(' fern' + ' '.repeat(8) + '-- context')
})

test('the scene is 22 by 8 at 24 columns, 18 by 8 at 20, and capped at 26 by 8', () => {
  expect(compactSize(20, 12, 0)).toEqual({ cells: 18, rows: 8 })
  expect(compactSize(24, 12, 0)).toEqual({ cells: 22, rows: 8 })
  expect(compactSize(28, 12, 0)).toEqual({ cells: 26, rows: 8 })
  expect(compactSize(60, 30, 0)).toEqual({ cells: COMPACT_CAP, rows: COMPACT_ROWS })
  expect(COMPACT_CAP).toBe(26)
  expect(COMPACT_ROWS).toBe(8)
})

test('the scene gives way when the columns or rows cannot hold it', () => {
  expect(compactSize(17, 12, 0)).toBeUndefined()
  expect(compactSize(28, 8, 0)).toBeUndefined()
  // A friend needs a line under the scene, and two friends need two.
  expect(compactSize(24, 9, 1)).toBeUndefined()
  expect(compactSize(24, 10, 2)).toBeUndefined()
  expect(compactSize(24, 10, 1)).toEqual({ cells: 22, rows: 8 })
})

test('the scene is centered under the header, eight rows down, with the idle word on its bottom row', () => {
  for (const cells of [20, 24, 28, 40]) {
    const size = compactSize(cells, 14, 0) as Size
    const lines = compactLines(frameOf({ cells, rows: 14 }))
    expect(lines).toHaveLength(14)
    const pad = Math.floor((cells - size.cells) / 2)
    for (let r = 1; r <= COMPACT_ROWS; r++) {
      expect(lines[r]![0]!.text).toBe(' '.repeat(pad))
      expect(width(lines[r]!)).toBe(pad + size.cells)
    }
    expect(screen(lines, cells)[COMPACT_ROWS]).toContain('dormant')
  }
})

test('every frame is exactly as many rows as the pane, however small', () => {
  for (const cells of [1, 8, 12, 16, 20, 24, 28, 40]) {
    for (const rows of [0, 1, 2, 3, 5, 9, 12, 20]) {
      const cards = [card(0), card(1, { outcome: 'done', finishedAt: T0 }), card(2, { outcome: 'failed', finishedAt: T0 })]
      const lines = compactLines(frameOf({ cells, rows, cards, percent: undefined, diag: 'daemon note' }))
      expect(lines).toHaveLength(rows)
      for (const line of screen(lines, cells)) expect(cellsOf(line)).toBe(cells)
    }
  }
})

test('a friend is one line: its mark, its title in its color, and its count at the right', () => {
  const cards = [card(0, { description: 'Review the diff' }), card(1, { outcome: 'done', description: 'Docs', finishedAt: T0 })]
  const lines = compactLines(frameOf({ cards, plans: { a0: plan(5, 3) } }))
  const text = screen(lines, 24)
  expect(text[9]!.trimEnd()).toBe(`${SPINNER[2]} Review the diff    3/5`)
  expect(text[10]!.trimEnd()).toBe(`${DONE_MARK} Docs`)
  expect(segmentOf(lines, 'Review the diff')!.color).toBe(paint(CREW[0]!))
  expect(segmentOf(lines, `${SPINNER[2]}`)!.color).toBe(paint(CREW[0]!))
  expect(segmentOf(lines, DONE_MARK)!.color).toBe(paint(CREW[1]!))
})

test('a failed friend says wilted in ember, and full access says ! full in ember at the very end', () => {
  const cards = [
    card(0, { outcome: 'failed', description: 'Trim the bundle', finishedAt: T0 }),
    card(1, { description: 'Parse', badge: { family: 'openai', model: 'gpt-6.3-astra', full: true } }),
  ]
  const lines = compactLines(frameOf({ cards, plans: { a1: plan(4, 1) } }))
  const text = screen(lines, 24)
  expect(text[9]!.trimEnd()).toBe(`${WILT_MARK} Trim the bundle wilted`)
  expect(segmentOf(lines, WILT_MARK)!.color).toBe(paint(DIM))
  expect(segmentOf(lines, 'wilted')!.color).toBe(paint(EMBER))
  expect(text[10]!.trimEnd().endsWith('1/4 ! full')).toBe(true)
  expect(segmentOf(lines, '! full')!.color).toBe(paint(EMBER))
  expect(cellsOf(text[10]!)).toBe(24)
})

test('drop the count before clipping a title and keep the full access mark', () => {
  const cards = [card(0, { description: 'Review parser bounds and every other edge in the module', badge: { family: 'openai', full: true } })]
  const [line] = screen(compactLines(frameOf({ cards, plans: { a0: plan(12, 10) }, cells: 20, rows: 10 })), 20).slice(9)
  expect(line!.endsWith('! full')).toBe(true)
  expect(line!).not.toContain('10/12')
  expect(line!).toContain('…')
})

test('stable worker colors: each friend keeps the color it was given', () => {
  const cards = [card(0, { color: 5, description: 'Cover the tick' })]
  const lines = compactLines(frameOf({ cards }))
  expect(segmentOf(lines, 'Cover the tick')!.color).toBe(paint(CREW[5]!))
})

test('overflow keeps failures and full access first, and counts the rest as +n more', () => {
  const cards = [
    ...Array.from({ length: 6 }, (_, i) => card(i)),
    card(6, { outcome: 'failed', description: 'Trim the bundle', finishedAt: T0 }),
    card(7, { description: 'Profile the tick', badge: { family: 'anthropic', full: true } }),
  ]
  // A header, the scene and four rows for friends: the failure and full access, then the oldest running one.
  const text = screen(compactLines(frameOf({ cards, rows: 13 })), 24)
  expect(text).toHaveLength(13)
  expect(text[9]!).toContain('Restyle the countdown')
  expect(text[10]!).toContain('wilted')
  expect(text[11]!).toContain('! full')
  expect(text[12]!.trimEnd()).toBe('+5 more')
})

test('with a single row left, the most important friend is the one shown', () => {
  const cards = [card(0), card(1), card(2, { outcome: 'failed', description: 'Trim the bundle', finishedAt: T0 })]
  const text = screen(compactLines(frameOf({ cards, rows: 2 })), 24)
  expect(text[1]!).toContain('wilted')
  expect(text.join('\n')).not.toContain('+')
})

test('a finished friend leaves the sidebar at its linger time, and expiryAt says when', () => {
  const cards = [card(0, { outcome: 'done', description: 'Docs', finishedAt: T0 })]
  const before = screen(compactLines(frameOf({ cards, now: T0 + LINGER_MS - 1 })), 24)
  expect(before[9]!.trimEnd()).toBe(`${DONE_MARK} Docs`)
  const after = screen(compactLines(frameOf({ cards, now: T0 + LINGER_MS })), 24)
  expect(after[9]!.trim()).toBe('')
  expect(expiryAt(cards)).toBe(T0 + LINGER_MS)
  expect(expiryAt([card(1)])).toBeUndefined()
})

test('only the running friends and the lingering finished ones are live, in start order', () => {
  const cards = [
    card(2, { outcome: 'done', finishedAt: T0 }),
    card(0),
    card(1, { outcome: 'done', finishedAt: T0 - 10 * MINUTE }),
  ]
  expect(liveOf(cards, T0 + SECOND).map(one => one.id)).toEqual(['a0', 'a2'])
})

test('an update redraws only the row that changed, and an unchanged frame draws nothing', () => {
  const cards = [card(0, { description: 'Review the diff' })]
  const before = compactLines(frameOf({ cards, plans: { a0: plan(5, 1) } })).map(line => row(line, 24))
  const after = compactLines(frameOf({ cards, plans: { a0: plan(5, 2) } })).map(line => row(line, 24))
  const moves = diffRows(before, after).match(/\x1b\[\d+;1H/g)
  expect(moves).toEqual(['\x1b[10;1H'])
  expect(diffRows(after, after)).toBe('')
})

test('a header that changes redraws the first row alone', () => {
  const cards = [card(0)]
  const before = compactLines(frameOf({ cards, percent: 64 })).map(line => row(line, 24))
  const after = compactLines(frameOf({ cards, percent: 65 })).map(line => row(line, 24))
  expect(diffRows(before, after).match(/\x1b\[\d+;1H/g)).toEqual(['\x1b[1;1H'])
})

test('rows the new frame no longer has are cleared, not left stale', () => {
  expect(diffRows(['a', 'b', 'c'], ['a'])).toBe('\x1b[2;1H\x1b[2K\x1b[3;1H\x1b[2K')
  expect(diffRows([], ['a', 'b'])).toBe('\x1b[1;1Ha\x1b[2;1Hb')
})

test('under reduced motion the scene holds still and nothing is due for it', () => {
  motion(true, () => {
    const scene = new Scene()
    const size = { cells: 22, rows: 8 }
    scene.step(T0, size, 'r1', 0, 0, 40)
    const settled = scene.garden
    expect(scene.wakeAt(40)).toBeUndefined()
    scene.step(T0 + MINUTE, size, 'r1', 0, 0, 40)
    expect(scene.garden).toBe(settled)
    // A fern moving to a new fill jumps there, nothing eases.
    scene.step(T0 + MINUTE + SECOND, size, 'r1', 0, 0, 80)
    expect(scene.garden.fern.tall).toBe(heightOf(80))
    expect(scene.wakeAt(80)).toBeUndefined()
  })
})

test('under reduced motion a frame does not change over time, with a friend running', () => {
  motion(true, () => {
    const scene = new Scene()
    const cards = [card(0, { description: 'Review the diff' })]
    scene.step(T0, { cells: 22, rows: 8 }, 'r1', 0, 0, 40)
    const now = compactLines(frameOf({ cards, now: T0, garden: scene.garden, isStill: true }))
    const later = compactLines(frameOf({ cards, now: T0 + MINUTE, garden: scene.garden, isStill: true }))
    expect(later).toEqual(now)
    expect(segmentOf(now, STILL_DOT)).toBeDefined()
  })
})

test('a moving scene asks for its next frame in its own time, not a 125 ms poll', () => {
  motion(false, () => {
    const scene = new Scene()
    const size = { cells: 22, rows: 8 }
    scene.step(T0, size, 'r1', 0, 0, 40)
    let wakes = 0
    let at = scene.wakeAt(40)
    while (at !== undefined && at <= T0 + MINUTE && wakes < 1000) {
      expect(at).toBeGreaterThan(T0)
      scene.step(at, size, 'r1', 0, 0, 40)
      wakes++
      at = scene.wakeAt(40)
    }
    expect(wakes).toBeGreaterThan(0)
    expect(wakes).toBeLessThan(MINUTE / FRAME_MS)
  })
})

test('a fern still easing toward its fill asks to be woken for its next step', () => {
  motion(false, () => {
    const scene = new Scene()
    const size = { cells: 22, rows: 8 }
    scene.step(T0, size, 'r1', 0, 0, 40)
    scene.step(T0 + 1, size, 'r1', 0, 0, 80)
    expect(scene.wakeAt(80)).toBeLessThanOrEqual(T0 + EASE_MS)
  })
})

test('future-dated replays never overflow the terminal timer', () => {
  expect(wakeDelay(0, T0)).toBe(2147483647)
  expect(wakeDelay(T0, T0 + 100)).toBe(100)
  expect(wakeDelay(T0, T0 - 100)).toBe(0)
})

test('tiny panes still show the gardener, hidden failures and full access', () => {
  expect(screen(compactLines(frameOf({ cells: 12, rows: 6 })), 12).join('')).toContain('⢞⡳')
  const cards = [0, 1, 2].map(i => card(i, { outcome: 'failed', badge: { family: 'openai', full: true } }))
  const text = screen(compactLines(frameOf({ cards, rows: 3 })), 24)
  expect(text[2]).toContain('✗ ! full +2 more')
})
