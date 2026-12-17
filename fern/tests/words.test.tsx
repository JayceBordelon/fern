import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { SPINNER, cellsOf } from '../hooks/tokens'
import { Bag, CAPS, VOICE, WORD_MS, seeded, workingWord } from '../hooks/words'
import type { VoiceSet } from '../hooks/words'

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
// The fewest words each set must hold, so a long session rarely sees a word come back.
const SIZES: Record<VoiceSet, number> = { working: 200, agent: 80, done: 60, failed: 40, idle: 40, turnEnd: 40 }
// Spinner words must hold this long at least and change this often at most.
const SLOWEST_MS = 6000
const FASTEST_MS = 4000
// Glyphs the voice may never use: dashes and semicolons Fern's prose avoids, the heavy blocks, and glyphs that
// spill out of their cell.
const BANNED = /[\u2014\u2013;█▀▄░■⁂※⁘∴⁖⁙⋮⌇⟲⟳∿‿⁕⅄꩜൭ᘓꓷ୧⸙⸝⸜⸸⸰☘]/u
const SETS = Object.keys(VOICE) as VoiceSet[]

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Node).children ?? []).map(flat).join('')
}

test('every set is large enough, has no duplicates, and every word is lowercase, tidy and within its cap', () => {
  for (const set of SETS) {
    const words = VOICE[set]
    expect(words.length).toBeGreaterThanOrEqual(SIZES[set])
    expect(new Set(words).size).toBe(words.length)
    for (const word of words) {
      expect(word).toBe(word.toLowerCase())
      expect(word).toBe(word.trim())
      expect(word.includes('  ')).toBe(false)
      expect(BANNED.test(word) ? `banned glyph in ${word}` : word).toBe(word)
      expect(cellsOf(word) <= CAPS[set] ? word : `${word} is past the ${set} cap`).toBe(word)
    }
  }
})

test('the shuffle bag gives every word once before any comes back, and never the same word twice in a row', () => {
  for (const seed of [1, 7, 42, 2026, 99_999]) {
    for (const set of SETS) {
      const words = VOICE[set]
      const bag = new Bag(words, seeded(seed))
      let last = ''
      for (let round = 0; round < 4; round++) {
        const seen = new Set<string>()
        for (let i = 0; i < words.length; i++) {
          const word = bag.next()
          expect(word).not.toBe(last)
          expect(seen.has(word)).toBe(false)
          seen.add(word)
          last = word
        }
        expect(seen.size).toBe(words.length)
      }
    }
  }
})

test('two seeds deal two different orders, so sessions differ', () => {
  const deal = (seed: number) => Array.from({ length: 10 }, ((bag: Bag) => () => bag.next())(new Bag(VOICE.working, seeded(seed))))
  expect(deal(1)).not.toEqual(deal(2))
  expect(deal(3)).toEqual(deal(3))
})

test('a turn\'s spinner word holds for its slot and changes no faster than every four seconds and no slower than every six', () => {
  expect(WORD_MS).toBeGreaterThanOrEqual(FASTEST_MS)
  expect(WORD_MS).toBeLessThanOrEqual(SLOWEST_MS)
  const start = T0
  const changes: number[] = []
  let last = workingWord(start, start, false)
  for (let at = start; at <= start + MINUTE; at += 100) {
    const word = workingWord(start, at, false)
    if (word !== last) changes.push(at)
    last = word
  }
  const gaps = changes.map((at, i) => at - (changes[i - 1] ?? start))
  for (const gap of gaps) {
    expect(gap).toBeGreaterThanOrEqual(FASTEST_MS)
    expect(gap).toBeLessThanOrEqual(SLOWEST_MS)
  }
  expect(changes.length).toBe(MINUTE / WORD_MS)
  // Asked again for a moment already passed, the turn says the same word.
  expect(workingWord(start, start + 7 * SECOND, false)).toBe(workingWord(start, start + 7 * SECOND, false))
})

test('under reduced motion a turn keeps one word from start to end', () => {
  const start = T0 + MINUTE
  const first = workingWord(start, start, true)
  for (let at = start; at <= start + MINUTE; at += SECOND) expect(workingWord(start, at, true)).toBe(first)
})

function setup(on: On) {
  const clock = mock.clock(on, { now: T0 })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : undefined }))
  on('agent.list', () => ({ value: [] }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: '/work/countdown' }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  return clock
}

async function draw($: $, component: string, props: Record<string, unknown>) {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component,
    requestId: 'r1',
    viewport: { columns: 100, rows: 45, isFullscreen: true },
    props,
  } as unknown as Parameters<$['ui']['mount']>[0])
  const text = flat(await ui.drawn())
  // The band stands in the engine's hint line, so hiding it is meant.
  if (component === 'PromptHint') expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return text
}

test('a new spinner word moves nothing: the band keeps the coil and the clock in the same columns', async ($, on) => {
  const clock = setup(on)
  await $.session.start({ cwd: '/work/countdown', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 'main' })
  const HINT = { isDraft: false, isWorking: true, hint: 'esc to interrupt' }
  const words = new Set<string>()
  const columns = new Set<string>()
  for (let slot = 0; slot < 8; slot++) {
    await clock.advance(WORD_MS)
    const band = await draw($, 'PromptHint', HINT)
    const clockAt = band.search(/\d\d:\d\d$/)
    const coilAt = Array.from(band).findIndex(char => SPINNER.includes(char))
    words.add(Array.from(band).slice(coilAt + 2, coilAt + 2 + CAPS.working).join('').trim())
    columns.add(`${cellsOf(band)} ${coilAt} ${clockAt}`)
  }
  // Eight five second slots, eight different words, one layout.
  expect(words.size).toBe(8)
  expect(columns.size).toBe(1)
})
