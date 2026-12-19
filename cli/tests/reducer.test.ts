import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cellsOf, clip, fit } from '../draw/tokens'
import type { Lines } from '../draw/pane'
import { MAIN } from '../ingest'
import { apply, empty, shown } from '../reducer'
import type { Agent, Event, Msg } from '../types'
import { ansi, board, note } from '../view'

const fixture = () => readFileSync(join(import.meta.dir, 'fixtures', 'run.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Msg)

function event(over: Partial<Event>): Msg {
  return { event: { run_id: 'r', agent_id: MAIN, session_id: 's', harness: 'codex', kind: 'usage', ts_ms: 0, recv_ms: 0, dkey: Math.random().toString(), tool: null, ok: null, dur_ms: null, tok_in: null, tok_out: null, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: null, native_ref: null, ...over } }
}

const driverAgent: Agent = { run_id: 'r', agent_id: MAIN, parent_id: null, role: null, title: null, family: 'openai', model: 'gpt-6-luna', effort: 'low', access: null, first_ms: 0 }
const driver: Msg = { agent: driverAgent }

test('a replay of an exported run: the driver filled, was compacted, and its crew came and went', () => {
  const state = empty()
  for (const msg of fixture()) apply(state, msg)
  const run = shown(state)!
  expect(run.run.run_id).toBe('rfixture')
  expect(run.fill_pm).toBe(120)
  expect(run.prunes).toBe(1)
  expect(run.members.get('a1')).toMatchObject({ status: 'done', role: 'Explore', model: 'claude-sonnet-5-5' })
  expect(run.members.get('w1')).toMatchObject({ status: 'done', family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh' })
  expect(state.seq).toBe(11)
})

test('the crew on the board carries badges, the driver does not ride along', () => {
  const state = empty()
  for (const msg of fixture()) apply(state, msg)
  const { cards } = board(shown(state)!, new Map(), 1_800_000_015_000)
  expect(cards.map(c => c.id)).toEqual(['a1', 'w1'])
  expect(cards[1]!.badge).toEqual({ family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh', role: 'reviewer' })
  expect(new Set(cards.map(c => c.color)).size).toBe(2)
})

test('Codex: a fill that drops by more than 40% is a pruning, a smaller drop is not', () => {
  const state = empty()
  apply(state, driver)
  apply(state, event({ fill_pm: 500 }))
  apply(state, event({ fill_pm: 400 }))
  expect(shown(state)!.prunes).toBe(0)
  apply(state, event({ fill_pm: 100 }))
  expect(shown(state)).toMatchObject({ prunes: 1, pruned_to: 100, fill_pm: 100 })
})

test('Claude Code prunes only on its compaction event or a clear, never on a drop', () => {
  const state = empty()
  apply(state, driver)
  apply(state, event({ harness: 'claude-code', fill_pm: 800 }))
  apply(state, event({ harness: 'claude-code', fill_pm: 100 }))
  expect(shown(state)!.prunes).toBe(0)
  apply(state, event({ harness: 'claude-code', kind: 'clear' }))
  expect(shown(state)).toMatchObject({ prunes: 1, fill_pm: 0 })
})

test('a milestone fills its friend\'s track, can refine the title, and a worker that failed wilts', () => {
  const state = empty()
  apply(state, driver)
  apply(state, { agent: { ...driverAgent, agent_id: 'w1', parent_id: MAIN, role: 'implementer', title: 'CLI picker and fern pref' } })
  apply(state, event({ agent_id: 'w1', kind: 'agent_start', ts_ms: 10 }))
  apply(state, { milestone: { run_id: 'r', agent_id: 'w1', done: 2, total: 4, label: 'Run the tests' } })
  const first = board(shown(state)!, new Map(), 20)
  expect(first.plans.w1).toEqual({ names: ['', '', 'Run the tests', ''], reached: [true, true, false, false] })
  expect(first.cards[0]!.badge).toMatchObject({ title: 'CLI picker and fern pref', role: 'implementer' })
  expect(first.cards[0]!.description).toBe('CLI picker and fern pref')
  apply(state, { milestone: { run_id: 'r', agent_id: 'w1', done: 3, total: 4, label: 'Polish copy', title: 'CLI picker defaults' } })
  expect(shown(state)!.members.get('w1')!.title).toBe('CLI picker defaults')
  expect(board(shown(state)!, new Map(), 25).cards[0]!.badge!.title).toBe('CLI picker defaults')
  apply(state, { agent: { ...driverAgent, agent_id: 'w1', parent_id: MAIN, role: null, title: null } })
  expect(shown(state)!.members.get('w1')!.title).toBe('CLI picker defaults')
  apply(state, event({ agent_id: 'w1', kind: 'agent_end', ok: 0, ts_ms: 30 }))
  expect(shown(state)!.members.get('w1')!.status).toBe('failed')
})

test('with no window reported the footer says so plainly', () => {
  const state = empty()
  apply(state, driver)
  expect(note(shown(state))).toContain('has not reported a context window for gpt-6-luna')
  expect(note(undefined)).toContain('start one with fern')
})

test('ansi clips and pads rows by terminal cells, keeping wide glyphs inside the row width', () => {
  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '')
  expect(strip(ansi([[{ text: '🌿ab' }]], 4, 1))).toBe('🌿ab')
  expect(strip(ansi([[{ text: '🌿a' }]], 4, 1))).toBe('🌿a ')
  expect(strip(ansi([[{ text: '🌿abc' }]], 4, 1))).toBe('🌿ab')
  expect(strip(ansi([[{ text: 'a🌿' }, { text: 'z' }]], 2, 1))).toBe('a ')
  expect(strip(ansi([[{ text: '⠶⠶' }, { text: '' }, { text: ' 100%' }]], 8, 1))).toBe('⠶⠶ 100% ')
  const cases: Array<[Lines[number], number]> = [
    [[{ text: '🌿ab' }], 4],
    [[{ text: '🌿a' }], 4],
    [[{ text: '🌿abc' }], 4],
    [[{ text: 'a🌿' }, { text: 'z' }], 2],
    [[{ text: '🌿' }], 1],
  ]
  for (const [line, width] of cases) expect(cellsOf(strip(ansi([line], width, 1)))).toBe(width)
  expect(clip('🌿ab', 3)).toEqual({ text: '🌿a', cells: 3 })
  expect(fit('🌿ab', 3)).toBe('🌿…')
})
