import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { AGENT_DOT, BAR_CELLS, BAR_FULL, BAR_HALF, BAR_MIN, BAR_TRACK, BRANCH, CLAUDE_MARK, END_MARK, INDENT, LABEL_CELLS, LEAFLETS, YOU_GUTTER, argOf, rowWidth, wrapText, bandLeft, bandParts, barTone, contextBar, countLine, hintWidth, labelCell, noteRoot, withTheme } from '../hooks/surfaces'
import { CLEARING, CROZIER, DIM, EMBER, FROND, FROND_EMOJI, MOSS, SECONDARY, SPINNER, SPROUT, TEXT, TIP, cellsOf, modelName, themed } from '../hooks/tokens'
import { CAPS, IDLE_PHRASES, TURN_ENDS, WORKING } from '../hooks/words'

const T0 = 1_800_000_000_000
const SECOND = 1000
const COLUMNS = 60
const WIDTHS = [12, 24, 40, 80] as const
// The token colors the transcript draws in, read from the token module so no test spells a color.
const FROND_HEX = FROND.hex
const TEXT_HEX = TEXT.hex
const SECONDARY_HEX = SECONDARY.hex
const DIM_HEX = DIM.hex
const EMBER_HEX = EMBER.hex
const SPROUT_HEX = SPROUT.hex
const ROOT = '/work/countdown'
const THEME = 'custom:fern:fern'
const PAD = ' '.repeat(INDENT)
// A tool row hangs off the reply's stem as a leaflet. Which side it grows on alternates by draw order, so rows
// are compared with every leaflet read as the first.
const ROW = `${PAD}${BRANCH}${LEAFLETS[0]} `
const LEAFLET = new RegExp(`${BRANCH}[${LEAFLETS.join('')}]`, 'g')
const leafed = (rows: string[]) => rows.map(row => row.replace(LEAFLET, `${BRANCH}${LEAFLETS[0]}`))
// Every coil frame reads as the first, so a row compares whatever step it was drawn on.
const still = (rows: string[]) => rows.map(row => SPINNER.reduce((out, glyph) => out.replaceAll(glyph, SPINNER[0] ?? ''), row))
// Block characters and heavy rules the old brutalist look drew, none of which may come back.
const HEAVY = /[█▀▄░■━]/

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Node).children ?? []).map(flat).join('')
}

function lines(node: unknown): string[] {
  if (typeof node === 'string') return [node]
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const gap = Array.from({ length: Number(el.props?.marginTop ?? 0) }, () => '')
  const pad = ' '.repeat(Number(el.props?.paddingLeft ?? 0))
  if (el.type === 'Text') return [...gap, pad + flat(el)]
  if (el.type === 'Markdown') return [...gap, pad + String(el.props?.text ?? '')]
  const kids = el.children ?? []
  if (el.props?.flexDirection === 'column') return [...gap, ...kids.flatMap(lines).map(line => pad + line)]
  return [...gap, pad + kids.map(kid => lines(kid).join('')).join('')]
}

// Every Text node drawn with this exact text, with the look it was given.
function marks(node: unknown, text: string): Array<Record<string, unknown>> {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = el.type === 'Text' && flat(el) === text ? [el.props ?? {}] : []
  return [...own, ...(el.children ?? []).flatMap(kid => marks(kid, text))]
}

function find(node: unknown, type: string): Node[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  return [...(el.type === type ? [el] : []), ...(el.children ?? []).flatMap(kid => find(kid, type))]
}

function setup(on: On, agents: unknown[] = []) {
  const clock = mock.clock(on, { now: T0 })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : undefined }))
  on('agent.list', () => ({ value: agents }) as never)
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
  return { clock }
}

async function start($: $, clock: MockClock) {
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await clock.settle()
}

async function draw($: $, component: string, props: Record<string, unknown>, columns = COLUMNS) {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component,
    requestId: 'r1',
    viewport: { columns, rows: 45, isFullscreen: true },
    props,
  } as unknown as Parameters<$['ui']['mount']>[0])
  const drawn = await ui.drawn()
  // The band stands in the engine's hint line, so hiding it is meant.
  if (component === 'PromptHint') expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return drawn
}

const CALL = { tool_use_id: 'u1', isRunning: false, isErrored: false, isInterrupted: false, isExpanded: false }
const PROMPT = { origin: { kind: 'composer' }, isExpanded: false }

test('the engine draws in the Fern theme unless the person picked a custom theme of their own', () => {
  expect(withTheme({ value: { theme: 'dark-daltonized', model: 'fable' } }, undefined)).toEqual({ value: { theme: THEME, model: 'fable' } })
  expect(withTheme({ value: {} }, undefined)).toEqual({ value: { theme: THEME } })
  expect(withTheme({ value: { theme: 'custom:my-own' } }, undefined)).toEqual({ value: { theme: 'custom:my-own' } })
  // A read of the person's own file is left as it is on disk.
  expect(withTheme({ value: { theme: 'dark' } }, 'user')).toEqual({ value: { theme: 'dark' } })
  expect(withTheme({ deny: 'no' }, undefined)).toEqual({ deny: 'no' })
  expect(themed('dark')).toBe(THEME)
})

// Every Text in the tree, with its own props.
function texts(node: unknown): Array<Record<string, unknown>> {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  return [...(el.type === 'Text' ? [el.props ?? {}] : []), ...(el.children ?? []).flatMap(texts)]
}

test('the person\'s prompt sits in a clearing: a sprout gutter on every line, `you` in bold sprout, the moss tint out to the row\'s edge, their own case', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const typed = 'Make the countdown in src/Countdown.tsx DRAMATIC'
  const drawn = await draw($, 'UserMessage', { ...PROMPT, text: typed })
  const row = rowWidth(COLUMNS)
  const pad = (text: string) => text + ' '.repeat(row - cellsOf(text))
  expect(lines(drawn)).toEqual(['', pad(`${YOU_GUTTER} you`), pad(`${YOU_GUTTER} ${typed}`)])
  expect(marks(drawn, 'you')[0]).toMatchObject({ color: SPROUT_HEX, bold: true })
  expect(marks(drawn, `${YOU_GUTTER} `)[0]?.color).toBe(SPROUT_HEX)
  expect(marks(drawn, typed)[0]?.color).toBe(TEXT_HEX)
  // Every row of the message carries the clearing behind it.
  const grounds = texts(drawn).filter(one => one.backgroundColor !== undefined).map(one => one.backgroundColor)
  expect(grounds).toEqual([CLEARING.hex, CLEARING.hex])
})

test('a long prompt wraps inside the clearing, every line behind the gutter, the same width, and nothing lost', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const typed = 'Restyle the countdown so the last ten seconds feel dramatic\nthen run the tests, and keep https://example.com/a/very/long/path/that/does/not/fit/on/one/row/at/all intact'
  for (const columns of [24, 40, 80]) {
    const out = lines(await draw($, 'UserMessage', { ...PROMPT, text: typed }, columns)).slice(1)
    const row = rowWidth(columns)
    for (const line of out) {
      expect(line.startsWith(`${YOU_GUTTER} `)).toBe(true)
      expect(cellsOf(line)).toBe(row)
    }
    expect(out.slice(1).map(line => line.slice(2).trimEnd()).join(' ').replace(/\s+/g, ' ')).toContain('Restyle the countdown')
  }
  expect(wrapText('one two three', 7)).toEqual(['one two', 'three'])
  expect(wrapText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij'])
  expect(wrapText('Keep CASE\nand breaks', 40)).toEqual(['Keep CASE', 'and breaks'])
})

test('a message from anyone else, and the expanded view, keep the engine\'s row', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const task = await draw($, 'UserMessage', { text: 'Agent done', origin: { kind: 'task-notification' }, isExpanded: false })
  expect(flat(task)).not.toContain(`${YOU_GUTTER} you`)
  const expanded = await draw($, 'UserMessage', { ...PROMPT, text: 'hi', isExpanded: true })
  expect(flat(expanded)).not.toContain(`${YOU_GUTTER} you`)
})

test('a reply opens under the small gardener and claude in bold, the model dim and no clearing, later blocks draw in the body column, and summaries keep the engine\'s row', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const first = await draw($, 'AssistantMessage', { text: 'On it.', isFirstOfReply: true })
  expect(lines(first)).toEqual(['', `${CLAUDE_MARK} claude · Opus 5.5`, `${PAD}On it.`])
  expect(CLAUDE_MARK).toBe(TIP)
  expect(marks(first, `${CLAUDE_MARK} `)[0]).toMatchObject({ color: FROND_HEX, bold: true })
  expect(marks(first, 'claude')[0]).toMatchObject({ color: FROND_HEX, bold: true })
  expect(texts(first).some(one => one.backgroundColor !== undefined)).toBe(false)
  expect(marks(first, ' · Opus 5.5')[0]?.color).toBe(DIM_HEX)
  const later = await draw($, 'AssistantMessage', { text: 'Done.', isFirstOfReply: false })
  expect(lines(later)).toEqual(['', `${PAD}Done.`])
  const summary = await draw($, 'AssistantMessage', { text: 'Read files', isFirstOfReply: false, isSummary: true })
  expect(find(summary, 'Markdown').length).toBe(0)
})

test('a tool call is one leaflet off the stem: a lowercase frond word, then its argument relative to the session folder', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const read = await draw($, 'ToolUse', { ...CALL, tool: 'Read', input: { file_path: `${ROOT}/AGENTS.md` } })
  expect(leafed(lines(read))).toEqual([`${ROW}read      AGENTS.md`])
  expect(marks(read, 'read      ')[0]?.color).toBe(FROND_HEX)
  expect(marks(read, 'AGENTS.md')[0]?.color).toBe(SECONDARY_HEX)
  // Rows drawn one after another grow their leaflets on alternating sides.
  const grown = []
  for (const id of ['x1', 'x2', 'x3']) grown.push((lines(await draw($, 'ToolUse', { ...CALL, tool_use_id: id, tool: 'Read', input: { file_path: '/a' } }))[0] ?? '').charAt(INDENT + 1))
  expect(grown[0]).not.toBe(grown[1])
  expect(grown[2]).toBe(grown[0])
  for (const leaf of grown) expect(LEAFLETS).toContain(leaf)
  const bash = await draw($, 'ToolUse', { ...CALL, tool: 'Bash', input: { command: 'claude plugin test .\necho done', description: 'Run the tests' } })
  expect(leafed(lines(bash))).toEqual([`${ROW}bash      claude plugin test . …`])
  const mcp = await draw($, 'ToolUse', { ...CALL, tool: 'mcp__fern__milestones', input: { action: 'set' } })
  expect(leafed(lines(mcp))).toEqual([`${ROW}mileston… set`])
})

test('the word carries the call\'s state: a still frond word with a dim ellipsis while it runs, ember with `wilted`, dim with `interrupted`', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  await $.turn.start({ text: 'go', turnId: 'main' })
  const seen = new Set<string>()
  for (let i = 0; i < 4; i++) {
    const running = await draw($, 'ToolUse', { ...CALL, tool: 'Grep', input: { pattern: 'slab' }, isRunning: true })
    expect(leafed(lines(running))).toEqual([`${ROW}grep      slab …`])
    seen.add(String(marks(running, 'grep      ')[0]?.color))
    await clock.advance(400)
  }
  // No row of the transcript moves: a running call is told apart by its ellipsis alone.
  expect(seen).toEqual(new Set([FROND_HEX]))
  const failed = await draw($, 'ToolUse', { ...CALL, tool: 'Bash', input: { command: 'false' }, isErrored: true })
  expect(leafed(lines(failed))).toEqual([`${ROW}bash      false  ✗ wilted`])
  expect(marks(failed, 'bash      ')[0]?.color).toBe(EMBER_HEX)
  expect(marks(failed, '  ✗ wilted')[0]?.color).toBe(EMBER_HEX)
  const cut = await draw($, 'ToolUse', { ...CALL, tool: 'Bash', input: { command: 'sleep 9' }, isInterrupted: true })
  expect(leafed(lines(cut))).toEqual([`${ROW}bash      sleep 9  – interrupted`])
  expect(marks(cut, 'bash      ')[0]?.color).toBe(DIM_HEX)
})

test('an Agent call grows from the small gardener, leads with its task title, keeps type and model dim, and coils while it runs', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const tip = `${PAD}${BRANCH}${CLAUDE_MARK} `
  const drawn = await draw($, 'ToolUse', { ...CALL, tool: 'Agent', input: { subagent_type: 'implementer', model: 'opus', description: 'Minimal restyle', prompt: 'x' } })
  // The gardener is two cells wide, so the label gives up one and the argument starts in the usual column.
  expect(lines(drawn)).toEqual([`${tip}agent    Minimal restyle  implementer · opus`])
  expect(cellsOf(`${tip}agent    `)).toBe(cellsOf(`${PAD}${BRANCH}${LEAFLETS[0]} ${'read'.padEnd(LABEL_CELLS)}`))
  expect(marks(drawn, `${CLAUDE_MARK} `)[0]?.color).toBe(FROND_HEX)
  const plain = await draw($, 'ToolUse', { ...CALL, tool: 'Agent', input: { description: 'Look around', prompt: 'x' } })
  expect(lines(plain)).toEqual([`${tip}agent    Look around  general-purpose`])
  const running = await draw($, 'ToolUse', { ...CALL, tool: 'Agent', input: { description: 'Look around', prompt: 'x' }, isRunning: true })
  expect(still(lines(running))).toEqual([`${tip}agent    Look around  general-purpose ${SPINNER[0]}`])
  const worker = await draw($, 'ToolUse', { ...CALL, tool: 'mcp__garden__worker_start', input: { task: 'implement', title: 'CLI picker and fern pref', prompt: 'Long worker prompt' } })
  expect(leafed(lines(worker))).toEqual([`${ROW}worker_s… CLI picker and fern pref`])
})

test('the expanded view gets the engine\'s own tool row', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const drawn = await draw($, 'ToolUse', { ...CALL, tool: 'Read', input: { file_path: '/x' }, isExpanded: true })
  expect(flat(drawn)).not.toContain('read      ')
})

test('a folded run of calls is one row counting each tool', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const call = (tool: string, isRunning = false) => ({ tool, input: {}, isRunning, isErrored: false, isInterrupted: false })
  const drawn = await draw($, 'ToolGroup', { calls: [call('Read'), call('Read'), call('Grep')], isActive: false, isExpanded: false, isCallsOnly: true })
  expect(leafed(lines(drawn))).toEqual([`${ROW}3 calls   read 2 · grep 1`])
  expect(marks(drawn, '3 calls   ')[0]?.color).toBe(FROND_HEX)
  const mixed = await draw($, 'ToolGroup', { calls: [call('Read')], isActive: false, isExpanded: false, isCallsOnly: false })
  expect(flat(mixed)).not.toContain('1 calls')
})

test('a turn closes on the herb, a closing line of its own and a fixed width clock, and stays curled while it waits on agents', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const done = await draw($, 'TurnDuration', { word: 'Baked', durationMs: 64 * SECOND })
  const line = lines(done)[0] ?? ''
  const end = line.match(new RegExp(`^${PAD}${END_MARK} (.+) · 01:04$`))?.[1] ?? ''
  expect(END_MARK).toBe(`╰─${FROND_EMOJI}`)
  expect(TURN_ENDS).toContain(end)
  expect(marks(done, `${FROND_EMOJI} `)[0]?.color).toBeUndefined()
  expect(marks(done, `${end} · 01:04`)[0]?.color).toBe(DIM_HEX)
  // The same row drawn again keeps its line.
  expect(lines(await draw($, 'TurnDuration', { word: 'Baked', durationMs: 64 * SECOND }))[0]).toBe(line)
  const waiting = await draw($, 'TurnDuration', { word: 'Baked', durationMs: 1000, waitingFor: { agents: [{ id: 'a', agentType: 'x' }, { id: 'b', agentType: 'y' }], workflows: 0 } })
  expect(lines(waiting)).toEqual([`${PAD}╰─${TIP} curled · waiting on 2 agents`])
  expect(marks(waiting, `${TIP} `)[0]?.color).toBe(FROND_HEX)
})

// The hint line as the engine reads it in bypass mode: its label, then the band, in a row of HINT_COLUMNS.
const HINT = { isDraft: false, isWorking: false, hint: '⏵⏵ bypass permissions on (shift+tab to cycle) · ? for shortcuts' }
const HINT_COLUMNS = 100
const BAND_CELLS = HINT_COLUMNS - 4 - cellsOf('⏵⏵ bypass permissions on') - cellsOf(' · ')

test('the band sits under the prompt after the mode label: folder and model, then an idle phrase, or the coil, a silly word and the turn clock, all at fixed columns', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  expect(hintWidth(HINT_COLUMNS, HINT.hint)).toBe(BAND_CELLS)
  expect(hintWidth(COLUMNS, '? for shortcuts')).toBe(COLUMNS - 7)
  const idle = lines(await draw($, 'PromptHint', HINT, HINT_COLUMNS))
  const resting = idle[0] ?? ''
  expect(resting.startsWith('countdown · Opus 5.5 ')).toBe(true)
  expect(IDLE_PHRASES).toContain(resting.trim().slice('countdown · Opus 5.5'.length).trim())
  expect(cellsOf(resting)).toBe(BAND_CELLS)
  await $.turn.start({ text: 'go', turnId: 'main' })
  await clock.advance(75 * SECOND)
  const busy = await draw($, 'PromptHint', { ...HINT, isWorking: true }, HINT_COLUMNS)
  const working = still(lines(busy))[0] ?? ''
  const parts = working.match(/^countdown · Opus 5\.5 +(\S) (.+?) +(\d\d:\d\d)$/)
  expect(parts?.[1]).toBe(SPINNER[0])
  expect(WORKING).toContain(parts?.[2])
  expect(parts?.[3]).toBe('01:15')
  // The coil sits where a cap's worth of word, the clock and their spaces leave room, whatever the word.
  expect(working.indexOf(SPINNER[0] ?? '')).toBe(BAND_CELLS - (CAPS.working + 8))
  const coil = SPINNER.find(glyph => marks(busy, glyph).length > 0) ?? ''
  expect(marks(busy, coil)[0]?.color).toBe(FROND_HEX)
})

test('fern draws nothing above the prompt, so the engine shows no [-] to collapse it', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: 'r1',
    viewport: { columns: COLUMNS, rows: 45, isFullscreen: true },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 60, scroll: { offset: 0, bodyRows: 4 }, view: {} },
  } as unknown as Parameters<$['ui']['mount']>[0])
  expect(await ui.keepsBeneath()).toBe(true)
  await ui.unmount()
})

test('the band shows the running agents as frond dots, which the engine would otherwise draw as a yellow status warning', async ($, on) => {
  const running = (id: string) => ({ id, description: id, label: id, type: 'implementer', status: 'running', kind: 'local_agent', taskStatus: 'running', startTime: T0, cwd: '/', model: 'claude-opus-5-5', tokenCount: 0, tokenSamples: [], hasRow: true })
  const { clock } = setup(on, [running('a1'), running('a2')])
  await start($, clock)
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.settle()
  const drawn = await draw($, 'PromptHint', HINT, 80)
  const line = lines(drawn)[0] ?? ''
  expect(line.startsWith(`countdown · Opus 5.5 · ${AGENT_DOT.repeat(2)} `)).toBe(true)
  expect(marks(drawn, AGENT_DOT.repeat(2))[0]?.color).toBe(FROND_HEX)
  expect(IDLE_PHRASES).toContain(line.slice(hintWidth(80, HINT.hint) - CAPS.idle).trim())
  const many = bandLeft({ place: 'x', model: null, percent: null, running: 9 }, 40)
  expect(many.map(run => run.text).join('')).toBe(`x · ${AGENT_DOT.repeat(6)}+3`)
})
test('the model is named as people name it, from the session\'s own model id, never a fixed name', () => {
  expect(modelName('claude-opus-5-5[1m]')).toBe('Opus 5.5')
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5')
  expect(modelName('claude-opus-4-20250514')).toBe('Opus 4')
  expect(modelName('claude-3-5-haiku-20241022')).toBe('Haiku 3.5')
  expect(modelName('us.anthropic.claude-opus-4-1-20250805-v1:0')).toBe('Opus 4.1')
  expect(modelName('claude-haiku-4-5@20251001')).toBe('Haiku 4.5')
  expect(modelName('opus')).toBe('Opus')
  expect(modelName('gpt-5')).toBeUndefined()
  expect(modelName(undefined)).toBeUndefined()
})

test('the context bar fills a braille frond on a moss rachis, frond green, crozier near full, ember when nearly out', () => {
  expect(contextBar(0, BAR_CELLS)).toEqual({ fill: '', track: BAR_TRACK.repeat(BAR_CELLS) })
  expect(contextBar(50, BAR_CELLS)).toEqual({ fill: BAR_FULL.repeat(6), track: BAR_TRACK.repeat(6) })
  expect(contextBar(30, BAR_CELLS)).toEqual({ fill: BAR_FULL.repeat(3) + BAR_HALF, track: BAR_TRACK.repeat(8) })
  expect(contextBar(90, BAR_CELLS)).toEqual({ fill: BAR_FULL.repeat(11), track: BAR_TRACK })
  expect(contextBar(100, BAR_CELLS)).toEqual({ fill: BAR_FULL.repeat(BAR_CELLS), track: '' })
  // Any fill shows a dot, and only a full window fills the last one.
  expect(contextBar(1, BAR_CELLS).fill).toBe(BAR_HALF)
  expect(contextBar(99, BAR_CELLS).track).toBe('')
  expect(contextBar(99, BAR_CELLS).fill.endsWith(BAR_HALF)).toBe(true)
  for (const percent of [0, 1, 34, 50, 90, 99, 100]) expect(cellsOf(Object.values(contextBar(percent, BAR_MIN)).join(''))).toBe(BAR_MIN)
  expect(barTone(0)).toBe(FROND)
  expect(barTone(50)).toBe(FROND)
  expect(barTone(69)).toBe(FROND)
  expect(barTone(70)).toBe(CROZIER)
  expect(barTone(90)).toBe(CROZIER)
  expect(barTone(91)).toBe(EMBER)
  expect(barTone(100)).toBe(EMBER)
})

test('the band measures the context against the window the session really has, not the model\'s larger limit the engine\'s percent is of', async ($, on) => {
  const { clock } = setup(on)
  const usage = { tokens: 200_000, window: 1_000_000, percent: 20, breakdown: { rawMaxTokens: 400_000 } as never }
  on('session.usage', () => ({ value: { startedAt: T0, context: usage, rateLimits: [] } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await start($, clock)
  const bar = (percent: number) => Object.values(contextBar(percent, BAR_CELLS)).join('')
  expect((lines(await draw($, 'PromptHint', HINT, HINT_COLUMNS))[0] ?? '').startsWith(`countdown · Opus 5.5 · ${bar(50)} 50% `)).toBe(true)
  await $.session.measure({ context: { ...usage, tokens: 360_000, percent: 36 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  expect((lines(await draw($, 'PromptHint', HINT, HINT_COLUMNS))[0] ?? '').startsWith(`countdown · Opus 5.5 · ${bar(90)} 90% `)).toBe(true)
})

test('the band draws the context window as a bar beside the model, and follows each measurement', async ($, on) => {
  const { clock } = setup(on)
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: 68_000, window: 200_000, percent: 34, breakdown: { rawMaxTokens: 200_000 } as never }, rateLimits: [] } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await start($, clock)
  const bar = (percent: number) => Object.values(contextBar(percent, BAR_CELLS)).join('')
  const first = await draw($, 'PromptHint', HINT, HINT_COLUMNS)
  const line = lines(first)[0] ?? ''
  expect(line.startsWith(`countdown · Opus 5.5 · ${bar(34)} 34% `)).toBe(true)
  expect(cellsOf(line)).toBe(BAND_CELLS)
  expect(marks(first, contextBar(34, BAR_CELLS).fill)[0]?.color).toBe(FROND_HEX)
  expect(marks(first, contextBar(34, BAR_CELLS).track)[0]?.color).toBe(MOSS.hex)
  expect(marks(first, ' 34%')[0]?.color).toBe(DIM_HEX)
  await $.session.measure({ context: { tokens: 190_000, window: 200_000, percent: 95.2 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  const full = await draw($, 'PromptHint', HINT, HINT_COLUMNS)
  expect((lines(full)[0] ?? '').startsWith(`countdown · Opus 5.5 · ${bar(95)} 95% `)).toBe(true)
  expect(marks(full, contextBar(95, BAR_CELLS).fill)[0]?.color).toBe(EMBER_HEX)
  // A window just compacted has no reading until its next response, and the band draws no bar meanwhile.
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], changed: ['context'] })
  await clock.settle()
  const none = lines(await draw($, 'PromptHint', HINT, HINT_COLUMNS))[0] ?? ''
  expect(none.startsWith('countdown · Opus 5.5 ')).toBe(true)
  expect(none).not.toContain(BAR_TRACK)
})

test('a narrow band drops the agent dots first, then shrinks the bar, then its figure, then the bar, then cuts the words', () => {
  const facts = { place: 'countdown', model: 'Opus 5.5', percent: 34, running: 2 }
  const text = (room: number) => bandLeft(facts, room).map(run => run.text).join('')
  const words = 'countdown · Opus 5.5'
  const full = `${words} · ${Object.values(contextBar(34, BAR_CELLS)).join('')} 34% · ${AGENT_DOT.repeat(2)}`
  expect(text(80)).toBe(full)
  expect(text(cellsOf(full) - 1)).toBe(`${words} · ${Object.values(contextBar(34, BAR_CELLS)).join('')} 34%`)
  const least = `${words} · ${Object.values(contextBar(34, BAR_MIN)).join('')} 34%`
  expect(text(cellsOf(least))).toBe(least)
  expect(text(cellsOf(least) - 1)).toBe(`${words} · ${Object.values(contextBar(34, BAR_MIN)).join('')}`)
  expect(text(cellsOf(words) + 3 + BAR_MIN - 1)).toBe(words)
  expect(text(10)).toBe('countdown…')
  for (const room of [1, 5, 10, 20, 30, 40, 50, 60]) expect(cellsOf(text(room))).toBeLessThanOrEqual(room)
})

test('the hint line keeps the band on the terminal, and the mode labels stay hidden', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const ui = await $.ui.mount({ plugin: 'fern', surface: 'terminal', component: 'SessionMode', requestId: 'r1', viewport: { columns: COLUMNS, rows: 45, isFullscreen: true }, props: { modes: ['focus', 'memory paused'] } } as unknown as Parameters<$['ui']['mount']>[0])
  const drawn = await ui.drawn()
  expect(flat(drawn)).toBe('')
  expect(find(drawn, 'Text').length).toBe(0)
  // Hiding the engine's labels is the point, so what is beneath is left out on purpose.
  expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  const hint = await $.ui.mount({ plugin: 'fern', surface: 'terminal', component: 'PromptHint', requestId: 'r1', viewport: { columns: HINT_COLUMNS, rows: 45, isFullscreen: true }, props: HINT } as unknown as Parameters<$['ui']['mount']>[0])
  expect(flat(await hint.drawn())).toContain('countdown')
  expect(await hint.keepsBeneath()).toBe(false)
  await hint.unmount()
})

test('rows and the band hold their width down to the narrowest terminal, and nothing draws a block or a heavy rule', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  for (const columns of WIDTHS) {
    const drawn = [
      await draw($, 'UserMessage', { ...PROMPT, text: 'hi' }, columns),
      await draw($, 'AssistantMessage', { text: 'On it.', isFirstOfReply: true }, columns),
      await draw($, 'TurnDuration', { word: 'Baked', durationMs: 3000 }, columns),
      await draw($, 'ToolUse', { ...CALL, tool: 'Read', input: { file_path: '/x' } }, columns),
    ]
    for (const tree of drawn) expect(HEAVY.test(flat(tree))).toBe(false)
  }
  for (const width of [1, 4, 5, 9, 20, 50]) {
    const band = bandParts({ place: 'countdown', model: 'opus', percent: 34, running: 3 }, '• working 00:12', width)
    expect(cellsOf(band.left.map(run => run.text).join('') + band.fill + band.right)).toBe(width)
  }
  expect(labelCell('notebookedit').length).toBe(LABEL_CELLS)
  expect(countLine([{ tool: 'Read' }, { tool: 'Grep' }, { tool: 'Read' }])).toBe('read 2 · grep 1')
  noteRoot(ROOT)
  expect(argOf({ file_path: `${ROOT}/a/b.ts` })).toBe('a/b.ts')
  expect(argOf({ file_path: '/elsewhere/b.ts' })).toBe('/elsewhere/b.ts')
})

test('notices keep their own case beside a dim dot, and the question dialog gets the small gardener as its header', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  expect(lines(await draw($, 'InfoNotice', { text: 'Using model fable', command: 'model' }))).toEqual([`${PAD}· Using model fable  /model`])
  const question = await draw($, 'AskUserQuestion', { tool: 'AskUserQuestion', questions: [] })
  expect(lines(question)[0]).toBe(`${CLAUDE_MARK} question`)
  expect(marks(question, `${CLAUDE_MARK} `)[0]?.color).toBe(FROND_HEX)
})

test('the agents-pane command answers in one quiet line', async ($, on) => {
  const { clock } = setup(on)
  await start($, clock)
  const drawn = await draw($, 'CommandOutput', { command: 'agents-pane', args: '', text: 'Agents pane shown', isErrored: false })
  expect(lines(drawn)).toEqual([`${TIP} Agents pane shown`])
  expect(marks(drawn, `${TIP} `)[0]?.color).toBe(FROND_HEX)
})
