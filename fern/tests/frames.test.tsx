import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { CREW, CROZIER, DIM, EMBER, FROND, MOSS, SPROUT } from '../hooks/tokens'
import { CREW_MS } from '../hooks/crew'
import { THINKING } from '../hooks/thoughts'
import { endText } from '../hooks/register'
import { IDLE_PHRASES } from '../hooks/words'
import type { Card } from '../types'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

// Set to print each frame with a color line under it while reviewing the look.
const SHOW = false

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const COLUMNS = 72
const PANE_COLUMNS = 44
const ROOT = '/work/countdown'
const MILESTONES = 'mcp__fern__milestones'
// Under each frame line, a mark for each cell drawn in a green or ember token, a digit for each friend's own color,
// blank for the neutral greys: `f` frond, `s` sprout, `m` moss, `c` crozier, `e` ember, `d` dim, `1` to `8` the crew.
const COLOR_CELLS: Record<string, string> = { [FROND.hex]: 'f', [SPROUT.hex]: 's', [MOSS.hex]: 'm', [CROZIER.hex]: 'c', [EMBER.hex]: 'e', [DIM.hex]: 'd', ...Object.fromEntries(CREW.map((tone, i) => [tone.hex, String(i + 1)])) }
// Any line with these in it would bring back the brutalist look.
const HEAVY = /[█▀▄░■]/

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }
type Cell = { text: string; color?: string }
type Row = Cell[]

// The terminal's layout of a tree, kept cell by cell with the color each cell is drawn in.
function rows(node: unknown, color?: string): Row[] {
  if (typeof node === 'string') return [Array.from(node, text => ({ text, color }))]
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = typeof el.props?.color === 'string' ? el.props.color : color
  const gap: Row[] = Array.from({ length: Number(el.props?.marginTop ?? 0) }, () => [])
  const pad: Row = Array.from({ length: Number(el.props?.paddingLeft ?? 0) }, () => ({ text: ' ' }))
  if (el.type === 'Markdown') return [...gap, ...String(el.props?.text ?? '').split('\n').map(line => [...pad, ...Array.from(line, text => ({ text }))])]
  const kids = el.children ?? []
  if (el.type !== 'Text' && el.props?.flexDirection === 'column') return [...gap, ...kids.flatMap(kid => rows(kid, own)).map(row => [...pad, ...row])]
  return [...gap, [...pad, ...kids.flatMap(kid => rows(kid, own).flat())]]
}

function hue(color: string | undefined) {
  return color === undefined ? ' ' : (COLOR_CELLS[color] ?? ' ')
}

function show(title: string, frame: Row[]) {
  const out = [`\n${title}`]
  for (const row of frame) {
    out.push(row.map(cell => cell.text).join('').trimEnd())
    const mask = row.map(cell => (cell.text.trim() === '' ? ' ' : hue(cell.color))).join('').trimEnd()
    if (mask !== '') out.push(mask)
  }
  if (SHOW) console.log(out.join('\n'))
  return out
}

function agent(id: string, over: Partial<AgentInfo>): AgentInfo {
  return {
    id,
    description: id,
    label: over.description ?? id,
    type: 'general-purpose',
    status: 'running',
    kind: 'local_agent',
    taskStatus: 'running',
    startTime: T0,
    cwd: '/',
    model: 'claude-opus-5-5',
    tokenCount: 0,
    tokenSamples: [],
    hasRow: true,
    ...over,
  }
}

function setup(on: On, list: AgentInfo[]) {
  const clock = mock.clock(on, { now: T0 })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : undefined }))
  on('agent.list', () => ({ value: list }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5[1m]' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('settings.read', () => ({ value: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: {} }))
  return clock
}

async function draw($: $, component: string, props: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component,
    requestId: 'r1',
    viewport: { columns: COLUMNS, rows: 45, isFullscreen: true },
    props,
    ...extra,
  } as unknown as Parameters<$['ui']['mount']>[0])
  const drawn = await ui.drawn()
  // The band stands in the engine's hint line, so hiding it is meant.
  if (component === 'PromptHint') expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return rows(drawn)
}

const CALL = { isRunning: false, isErrored: false, isInterrupted: false, isExpanded: false }

test('sample frames: a turn in the transcript, the band, and the Agents pane with two running agents', async ($, on) => {
  const list = [
    agent('a1', { type: 'implementer', description: 'Restyle the countdown', startTime: T0 - 2 * MINUTE }),
    agent('a2', { type: 'reviewer', description: 'Review the diff', startTime: T0 - 40 * SECOND, model: 'claude-sonnet-4-5' }),
  ]
  const clock = setup(on, list)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await clock.settle()
  await $.turn.start({ text: 'go', turnId: 'main' })
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 's1', agentId: 'a1', action: 'set', milestones: ['Read the timer', 'Fade the digits', 'Ease the last ten', 'Run the tests'] })
  for (const n of [1, 2]) await $.tool.call({ tool: MILESTONES, tool_use_id: `d${n}`, agentId: 'a1', action: 'done', milestone: n })
  await $.tool.call({ tool: 'Read', tool_use_id: 'r2', agentId: 'a2', file_path: `${ROOT}/src/Countdown.tsx` })
  await clock.advance(83 * SECOND)

  const transcript = [
    ...(await draw($, 'UserMessage', { text: 'Make the countdown feel dramatic, then run the tests', origin: { kind: 'composer' }, isExpanded: false })),
    ...(await draw($, 'AssistantMessage', { text: 'On it. Reading the countdown first.', isFirstOfReply: true })),
    ...(await draw($, 'ToolUse', { ...CALL, tool_use_id: 'u1', tool: 'Read', input: { file_path: `${ROOT}/src/Countdown.tsx` } })),
    ...(await draw($, 'ToolUse', { ...CALL, tool_use_id: 'u2', tool: 'Grep', input: { pattern: 'tick' } })),
    ...(await draw($, 'ToolUse', { ...CALL, tool_use_id: 'u3', tool: 'Edit', input: { file_path: `${ROOT}/src/Countdown.tsx` } })),
    ...(await draw($, 'ToolUse', { ...CALL, tool_use_id: 'u4', tool: 'Bash', input: { command: 'npm test -- countdown' }, isErrored: true })),
    ...(await draw($, 'ToolUse', { ...CALL, tool_use_id: 'u5', tool: 'Agent', input: { subagent_type: 'implementer', model: 'opus', description: 'Restyle the countdown', prompt: 'x' }, isRunning: true })),
    ...(await draw($, 'AssistantMessage', { text: 'The test wilted on a stale snapshot. An agent is on the fix.', isFirstOfReply: false })),
    [],
    ...(await draw($, 'TurnDuration', { word: 'Baked', durationMs: 83 * SECOND })),
  ]
  const band = await draw($, 'PromptHint', { isDraft: false, isWorking: true, hint: '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt' })
  const spinner = await draw($, 'Spinner', { word: 'Sauteing', message: null, suffix: '…', mode: 'responding' })
  const pane = await draw($, 'Pane', { title: 'Agents', isFocused: false, bodyColumns: PANE_COLUMNS, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} }, { requestId: 'agents-pane' })

  const frames = [
    show('transcript (72 columns)', transcript),
    show('spinner, then the band under the prompt', [...spinner, [], ...band]),
    show(`agents pane (${PANE_COLUMNS} columns)`, pane),
  ]
  for (const frame of frames) for (const line of frame) expect(HEAVY.test(line)).toBe(false)
  // Two friends, each thinking in its own color: the first of the milestone it is on, a word short to make room for
  // its neighbour's bubble, the second calmly, its last call long done. No track rows over the scene.
  expect(frames[2]?.join('\n')).toContain('Ease the last')
  expect(frames[2]?.join('\n')).toContain(THINKING)
  expect(frames[2]?.join('\n')).not.toMatch(/\d\/\d/)
  expect(frames[2]?.join('\n')).toMatch(/1{4,}/)
  expect(frames[2]?.join('\n')).toMatch(/2{4,}/)
})

const PANE_PROPS = { title: 'Agents', isFocused: false, bodyColumns: PANE_COLUMNS, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} }
// A finished agent, for the toast it raises.
const CARD: Card = { id: 'a1', description: 'Restyle the countdown', type: 'implementer', model: 'opus', startTime: T0, outcome: 'done' }

test('sample frames: a friend appearing at one crew frame and the next, then friends with and without milestones, done and failed', async ($, on) => {
  const list: AgentInfo[] = []
  const clock = setup(on, list)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await clock.settle()
  const paneAt = async () => draw($, 'Pane', PANE_PROPS, { requestId: 'agents-pane' })
  const empty = show(`empty pane (${PANE_COLUMNS} columns)`, await paneAt())
  // The idle phrase sits on the garden's bottom row, amid the soil.
  expect(empty.some(line => IDLE_PHRASES.includes(line.replace(/[⠀-⣿]/gu, ' ').trim()))).toBe(true)

  list.push(agent('a1', { type: 'implementer', description: 'Restyle the countdown', startTime: clock.now() }))
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.settle()
  const tick0 = show('a friend appears, crew frame 0', await paneAt())
  await clock.advance(CREW_MS)
  const tick1 = show('the same friend, the next crew frame', await paneAt())
  expect(tick0.length).toBe(tick1.length)

  list.push(agent('a2', { type: 'reviewer', description: 'Review the diff', startTime: clock.now(), model: 'claude-sonnet-4-5' }))
  list.push(agent('a3', { type: 'researcher', description: 'Check the API', startTime: clock.now() - 9 * SECOND, model: 'claude-haiku-4-5' }))
  list.push(agent('a4', { type: 'explorer', description: 'Flaky lint run', startTime: clock.now() - 12 * SECOND }))
  await $.turn.start({ text: '', turnId: 't2', agentId: 'a2' })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 's1', agentId: 'a1', action: 'set', milestones: ['Read the timer', 'Fade the digits', 'Ease the last ten', 'Run the tests', 'Ship'] })
  for (const n of [1, 2, 3]) await $.tool.call({ tool: MILESTONES, tool_use_id: `d${n}`, agentId: 'a1', action: 'done', milestone: n })
  await $.tool.call({ tool: 'Read', tool_use_id: 'r2', agentId: 'a2', file_path: `${ROOT}/src/Countdown.tsx` })
  await clock.advance(83 * SECOND)
  list.splice(2, 2, { ...(list[2] as AgentInfo), status: 'completed' }, { ...(list[3] as AgentInfo), status: 'failed' })
  await $.turn.start({ text: '', turnId: 't3', agentId: 'a2' })
  await clock.settle()
  // A moment after the two finish, the second running agent starts its tests: the newest thing in the garden.
  await clock.advance(SECOND)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'g1', agentId: 'a2', command: 'npm test -- countdown' })
  const board = show(`two running (with and without milestones), one done, one failed (${PANE_COLUMNS} columns)`, await paneAt())
  await clock.advance(CREW_MS)
  const next = show('the same pane at the next crew frame', await paneAt())
  expect(next.length).toBe(board.length)
  show('toasts', [[{ text: endText({ ...CARD, outcome: 'done', finishedAt: CARD.startTime + 64 * SECOND }) }], [{ text: endText({ ...CARD, type: 'explorer', outcome: 'failed', finishedAt: CARD.startTime + 12 * SECOND }) }]])
  for (const line of [...tick0, ...board]) expect(HEAVY.test(line)).toBe(false)
  // Four friends in a narrow pane: the most recently busy get the bubbles, the second thinking of its call and the
  // wilted one its word, in ember.
  expect(board.join('\n')).toContain('Run tests')
  expect(board.join('\n')).toMatch(/e{5,}/)
})

