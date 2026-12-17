import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { AgentInfo, AgentStatus, CommandInfo, On } from 'claude-code'
import { SPIN_MS, frondBar, layout } from '../hooks/register'
import { CROZIER, EMBER, FROND, FROND_EMOJI, MOSS, SPINNER, SPROUT, TIP, cellsOf } from '../hooks/tokens'
import { AGENT_STATES, DONE_WORDS, FAILED_WORDS, IDLE_PHRASES } from '../hooks/words'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const WIDTHS = [24, 32, 40, 60] as const
const WIDTH = 44
const PANE_ID = 'agents-pane'
const COMMAND = 'agents-pane'
// Set to print every drawing while reviewing the layout.
const SHOW = false
// How the person runs the toggle: typed at the prompt in the fullscreen layout.
const TYPED = { origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 180 } } as const

type $ = Engine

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

function pane(bodyColumns: number, bodyRows = 40) {
  return {
    plugin: 'fern',
    surface: 'terminal',
    component: 'Pane',
    requestId: PANE_ID,
    viewport: { columns: 180, rows: 45, isFullscreen: true },
    props: {
      title: 'Agents',
      isFocused: false,
      bodyColumns,
      placement: 'dock',
      scroll: { offset: 0, bodyRows },
      view: {},
    },
  } as const
}

type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Node).children ?? []).map(flat).join('')
}

// A plain text stand-in for the terminal's layout of the trees this mod draws.
function lines(node: unknown, width: number): string[] {
  if (typeof node === 'string') return [node]
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const gap = Array.from({ length: Number(el.props?.marginTop ?? 0) }, () => '')
  if (el.type === 'Text') return [...gap, flat(el)]
  const kids = el.children ?? []
  if (el.props?.flexDirection === 'column') return [...gap, ...kids.flatMap(kid => lines(kid, width))]
  const parts = kids.map(kid => lines(kid, width).join(''))
  if (el.props?.justifyContent === 'space-between' && parts.length > 1) {
    const room = Math.max(1, width - parts.join('').length)
    return [...gap, parts[0] + ' '.repeat(room) + parts.slice(1).join('')]
  }
  return [...gap, parts.join('')]
}

function setup(on: On, commands: CommandInfo[] = [], refusal?: string) {
  const clock = mock.clock(on, { now: T0 })
  const world = { list: [] as AgentInfo[], opened: 0, closed: 0, isOpen: false, registered: [] as string[], background: '', status: [] as (string | undefined)[], toasts: [] as string[] }
  on('agent.list', () => ({ value: world.list }))
  on('command.list', () => ({ value: commands }))
  on('command.register', (_, e) => {
    if (refusal !== undefined) return { deny: refusal }
    world.registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    world.opened += 1
    world.isOpen = true
    world.background = String(e.backgroundColor)
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => ((world.closed += 1), (world.isOpen = false), { value: undefined }))
  on('ui.panes', () => ({
    value: world.isOpen ? [{ id: PANE_ID, title: 'Agents', isShown: true, isFocused: false, isPlaced: true }] : [],
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: {} }))
  on('ui.status', (_, e) => (world.status.push(e.text), { value: undefined }))
  on('ui.toast', (_, e) => (world.toasts.push(e.text), { value: undefined }))
  return { clock, world }
}

async function start($: $) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
}

async function draw($: $, width: number, title: string, height = 40) {
  const ui = await $.ui.mount(pane(width, height))
  const out = lines(await ui.drawn(), width)
  await ui.unmount()
  if (SHOW) {
    const rule = '─'.repeat(width)
    console.log(`\n${title} (${width} columns)\n┌${rule}┐\n${out.map(line => `│${line.padEnd(width)}│`).join('\n')}\n└${rule}┘`)
  }
  for (const line of out) expect(Array.from(line).length <= width).toBe(true)
  return out
}

// A subagent's turn, which makes the mod read the agent list again.
async function poke($: $, clock: MockClock) {
  await $.turn.start({ text: '', turnId: 't', agentId: 'poke' })
  await clock.settle()
}

// Draws the Spinner once, which tells the mod whether panes dock beside the transcript.
async function spin($: $, isFullscreen: boolean) {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component: 'Spinner',
    viewport: { columns: 180, rows: 45, isFullscreen },
    props: { word: 'Working', message: null, suffix: '', mode: 'responding' },
  })
  const tree = await ui.drawn()
  await ui.unmount()
  return tree
}

const RULE = ` ${'─'.repeat(WIDTH - 2)}`
// The header: the small gardener and the name, then the board's life stages at the right.
const header = (tally: string) => ` ${TIP} fern${tally.padStart(WIDTH - 9)}`
const IDLE_HEADER = header('dormant')
// The empty pane: the header and its rule, then the fern and an idle phrase as one block, centered both ways in
// the rows below the header. Returns where the block sits so a test can check it is centered.
function emptyBlock(out: string[], width: number, height: number) {
  expect(out[0]).toBe(` ${TIP} fern${'dormant'.padStart(width - 9)}`)
  expect(out[1]).toBe(` ${'─'.repeat(width - 2)}`)
  const body = out.slice(2)
  const first = body.findIndex(line => line.trim() !== '')
  const caption = body.at(-1) ?? ''
  expect(IDLE_PHRASES).toContain(caption.trim())
  const art = body.slice(first, -1).filter(line => line.trim() !== '')
  const left = (line: string) => Array.from(line).findIndex(char => char !== ' ' && char !== '⠀')
  const right = (line: string) => width - cellsOf(line.replace(/[ ⠀]+$/u, ''))
  return {
    art,
    above: first,
    below: height - 2 - body.length,
    captionMargins: [left(caption), right(caption)],
    artMargins: art.length === 0 ? [0, 0] : [Math.min(...art.map(left)), Math.min(...art.map(right))],
  }
}

function isEmptyPane(out: string[], width = WIDTH, height = 40) {
  const block = emptyBlock(out, width, height)
  expect(block.art.length).toBeGreaterThan(0)
  return block
}

// A row's word from Fern's voice is drawn at random, so rows are read with it folded to `‹word›` and the word
// itself checked against its set. Longest words go first so a short one never matches inside a long one.
const VOICED = [...new Set([...AGENT_STATES, ...DONE_WORDS, ...FAILED_WORDS])].sort((a, b) => b.length - a.length)
function wordOf(line: string) {
  return VOICED.find(word => line.endsWith(`${word}  ${line.slice(-5)}`) && / {2}\d\d:\d\d$/.test(line))
}
const unvoiced = (line: string) => {
  const word = wordOf(line)
  return word === undefined ? line : line.slice(0, -(word.length + 7)).trimEnd() + ` ‹word›${line.slice(-7)}`
}
// Every spinner frame reads as the first, so rows compare whatever step they were drawn on.
// Only the mark at the head of an agent's row is read this way: the frond is braille too, and stays as drawn.
const still = (line: string) => line.replace(/^ (.)/u, (all, mark: string) => (SPINNER.includes(mark) ? ` ${SPINNER[0]}` : all)).trimEnd()
const trimmed = (out: string[]) => out.map(still).map(unvoiced)
const MILESTONES = 'mcp__fern__milestones'
// The token colors the pane draws in, read from the token module so no test spells a color.
const FROND_HEX = FROND.hex
const SPROUT_HEX = SPROUT.hex
const MOSS_HEX = MOSS.hex
const EMBER_HEX = EMBER.hex
const CROZIER_HEX = CROZIER.hex

// Every Text node drawn with this exact text, with the color it was given.
function marks(node: unknown, text: string): Array<{ color?: unknown; dimColor?: unknown }> {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = el.type === 'Text' && flat(el) === text ? [{ color: el.props?.color, dimColor: el.props?.dimColor }] : []
  return [...own, ...(el.children ?? []).flatMap(kid => marks(kid, text))]
}

async function tree($: $, width: number) {
  const ui = await $.ui.mount(pane(width))
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

function truecolor(on: On, isStill = false) {
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : e.name === 'FERN_REDUCED_MOTION' && isStill ? '1' : undefined }))
}

// Every background color drawn anywhere in the tree.
function grounds(node: unknown): unknown[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = el.type === 'Text' && el.props?.backgroundColor !== undefined ? [el.props.backgroundColor] : []
  return [...own, ...(el.children ?? []).flatMap(grounds)]
}

test('the pane is up from the start, dormant, with the fiddlehead drawn and no background of its own', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await clock.settle()
  expect(world.registered).toEqual([COMMAND])
  expect(world.isOpen).toBe(true)
  expect(world.background).toBe('transparent')
  isEmptyPane(trimmed(await draw($, WIDTH, 'empty')))
  // The header's small gardener is frond.
  const drawn = await tree($, WIDTH)
  expect(marks(drawn, TIP).length).toBe(1)
  for (const mark of marks(drawn, TIP)) expect([FROND_HEX, `ansi256(${FROND.ansi})`]).toContain(mark.color)
  for (const width of WIDTHS) await draw($, width, 'empty')
})

test('the toggle only ever shows the pane, it never hides it', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await clock.settle()
  const opened = world.opened
  const shown = await $.command.run({ command: COMMAND, args: '', ...TYPED })
  expect(shown.text).toBe('Agents pane shown')
  expect(world.isOpen).toBe(true)
  await $.command.run({ command: COMMAND, args: '', ...TYPED })
  expect(world.isOpen).toBe(true)
  expect(world.opened).toBe(opened + 2)
  expect(world.closed).toBe(0)
})

test('a running agent is a tree: spinner, type, model and clock, then its task and what it is on', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'YAML preview restyle', startTime: T0 - 6 * MINUTE })]
  await poke($, clock)
  await $.tool.call({ tool: 'Read', tool_use_id: 'u1', agentId: 'a1', file_path: '/case/opinion.md' })
  await poke($, clock)
  const out = trimmed(await draw($, WIDTH, 'one running'))
  expect(out[0]).toBe(header('1 unfurling'))
  expect(out[1]).toBe(RULE)
  expect(out[2]).toBe(' ⠈  implementer  opus ‹word›  06:00')
  expect(out[3]).toBe(' │  YAML preview restyle')
  expect(out[4]).toBe(' └  read /case/opinion.md')
  // The running word comes from its set and sits right before the clock, which keeps the right gutter.
  const raw = still((await draw($, WIDTH, 'raw'))[2] ?? '')
  expect(AGENT_STATES).toContain(wordOf(raw))
  expect(cellsOf(raw)).toBe(WIDTH - 1)
  expect(out.length).toBe(5)
})

test('an agent without milestones shows only its spinner and step, never a bar', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'reviewer', description: 'Review', startTime: T0 - MINUTE })]
  await poke($, clock)
  const out = (await draw($, WIDTH, 'no plan')).join('\n')
  expect(out).not.toContain('[')
  expect(out).not.toContain('=')
})

test('every row names its agent at every width and keeps the clock against the right gutter', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  world.list = [
    agent('a1', { type: 'implementer', description: 'Deep dive into the Washington appellate record', startTime: T0 - 6 * MINUTE }),
    agent('a2', { type: 'reviewer', description: 'Fable review', startTime: T0 - 5 * MINUTE, model: 'claude-haiku-4-5' }),
    agent('a3', { type: 'researcher', description: 'Quick check', startTime: T0 - 9 * SECOND, status: 'completed', model: 'claude-sonnet-4-5' }),
    agent('a4', { type: '', description: '', startTime: T0 - 9 * SECOND, model: 'claude-fable-1' }),
  ]
  await poke($, clock)
  for (const id of ['a1', 'a2']) await $.tool.call({ tool: MILESTONES, tool_use_id: `s${id}`, agentId: id, action: 'set', milestones: ['One', 'Two', 'Three', 'Four'] })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 'd1', agentId: 'a1', action: 'done', milestone: 1 })
  for (const width of [32, 40, 60]) {
    const out = trimmed(await draw($, width, `named at ${width}`))
    const text = out.join('\n')
    expect(text).toMatch(/⠈ {2}implementer  opus.* \d\d:\d\d/)
    expect(text).toMatch(/⠈ {2}reviewer  haiku.* \d\d:\d\d/)
    expect(text).toMatch(new RegExp(`${FROND_EMOJI} researcher  \\S+.* 00:09`))
    // An agent with no type and no task falls back to its id.
    expect(text).toMatch(/⠈ {2}a4  fable/)
    const raw = (await draw($, width, `raw at ${width}`)).map(still)
    for (const row of raw.filter(line => /\d\d:\d\d$/.test(line))) expect(cellsOf(row)).toBe(width - 1)
    for (const row of raw.filter(line => / \d\/\d$/.test(line))) expect(cellsOf(row)).toBe(width - 1)
    // A word never cuts a name: if it cannot fit beside the name, the row drops it.
    for (const row of raw.filter(line => /\d\d:\d\d$/.test(line))) expect(row).not.toContain('…  ')
  }
  for (const width of WIDTHS) await draw($, width, 'narrow')
  expect(trimmed(await draw($, 60, 'wide'))).toContain(' └  Two')
})

test('spinners turn one braille glyph per step at the spinner rate, all in step, and nothing else on the pane changes', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Work', startTime: T0 - MINUTE }), agent('a2', { type: 'reviewer', description: 'Look', startTime: T0 - MINUTE })]
  await poke($, clock)
  const frames: string[][] = []
  for (let i = 0; i < 4; i++) {
    frames.push(await draw($, WIDTH, `step ${i}`))
    await clock.advance(SPIN_MS)
  }
  for (let i = 1; i < frames.length; i++) {
    const before = frames[i - 1] ?? []
    const now = frames[i] ?? []
    const changed = now.flatMap((line, r) => Array.from(line).flatMap((cell, c) => (cell === Array.from(before[r] ?? '')[c] ? [] : [cell])))
    // Only the two spinner cells change from step to step.
    expect(changed.length).toBe(2)
    for (const cell of changed) expect(SPINNER).toContain(cell)
  }
  const drawn = await tree($, WIDTH)
  for (const glyph of SPINNER) for (const mark of marks(drawn, glyph)) expect(mark.color).toBe(FROND_HEX)
})

test('a new agent is drawn whole on the very first frame, and a finished one swaps its row in one frame', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Fresh work', startTime: T0 })]
  await poke($, clock)
  const first = trimmed(await draw($, WIDTH, 'tick 0'))
  await clock.advance(SPIN_MS)
  const second = trimmed(await draw($, WIDTH, 'tick 1'))
  // No intermediate frame: the first drawing is already the settled one, spinner aside.
  expect(first).toEqual(second)
  expect(first[2]).toBe(' ⠈  implementer  opus ‹word›  00:00')
  expect(first[3]).toBe(' └  Fresh work')

  world.list = world.list.map(one => ({ ...one, status: 'completed' as const }))
  await poke($, clock)
  const ended = trimmed(await draw($, WIDTH, 'ended'))
  expect(ended.slice(2)).toEqual([` ${FROND_EMOJI} implementer  opus ‹word›  00:00`])
  expect(DONE_WORDS).toContain(wordOf((await draw($, WIDTH, 'ended raw'))[2] ?? ''))
  await clock.advance(SPIN_MS)
  expect(trimmed(await draw($, WIDTH, 'ended, next frame'))).toEqual(ended)

  world.list = []
  await clock.advance(3 * MINUTE)
  isEmptyPane(trimmed(await draw($, WIDTH, 'expired')))
})

test('finished agents sit under the running ones, one row each: the herb for a frond, ✗ and an ember word for a wilt, and leave after 3 minutes', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [
    agent('a1', { type: 'implementer', description: 'Case deep dive', startTime: T0 - 6 * MINUTE }),
    agent('a3', { type: 'reviewer', description: 'Theme check', startTime: T0 - 35 * SECOND }),
    agent('a4', { type: 'explorer', description: 'Flaky lint run', startTime: T0 - 12 * SECOND }),
  ]
  await poke($, clock)
  const finish = (id: string, status: AgentStatus) => (world.list = world.list.map(one => (one.id === id ? { ...one, status } : one)))
  finish('a3', 'completed')
  finish('a4', 'killed')
  await poke($, clock)
  const out = trimmed(await draw($, WIDTH, 'mixed'))
  expect(out[0]).toBe(header('1 unfurling · 1 frond · 1 wilted'))
  expect(out.slice(-3)).toEqual(['', ` ${FROND_EMOJI} reviewer  opus ‹word›  00:35`, ' ✗  explorer  opus ‹word›  00:12'])
  const raw = (await draw($, WIDTH, 'mixed raw')).map(still)
  expect(DONE_WORDS).toContain(wordOf(raw.at(-2) ?? ''))
  const wilt = wordOf(raw.at(-1) ?? '') ?? ''
  expect(FAILED_WORDS).toContain(wilt)
  const drawn = await tree($, WIDTH)
  expect(marks(drawn, '✗')[0]?.color).toBe(EMBER_HEX)
  expect(marks(drawn, wilt)[0]?.color).toBe(EMBER_HEX)
  // The herb brings its own colors, so it is drawn with none.
  expect(marks(drawn, FROND_EMOJI)[0]?.color).toBeUndefined()
  expect(marks(drawn, '1 frond')[0]?.color).toBe(SPROUT_HEX)

  world.list = []
  await clock.advance(2 * MINUTE)
  // The engine dropped them all: the one still running is counted done and kept, the others stay till they expire.
  const dropped = trimmed(await draw($, WIDTH, 'engine dropped them'))
  expect(dropped.length).toBe(5)
  expect(dropped[0]).toBe(header('2 frond · 1 wilted'))
  await clock.advance(MINUTE)
  expect(trimmed(await draw($, WIDTH, 'two expired')).slice(2).map(line => line.slice(0, 15))).toEqual([` ${FROND_EMOJI} implementer`])
})

test('a waiting agent is curled: the small gardener, still, instead of the coil', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Needs an answer', startTime: T0 - MINUTE, status: 'waiting' })]
  await poke($, clock)
  const out = trimmed(await draw($, WIDTH, 'waiting'))
  expect(out[0]).toBe(header('1 curled'))
  expect(out[2]).toBe(` ${TIP} implementer  opus${'curled  01:00'.padStart(WIDTH - 22)}`)
  for (const mark of marks(await tree($, WIDTH), TIP)) expect([FROND_HEX, `ansi256(${FROND.ansi})`]).toContain(mark.color)
})

test('where panes dock the pane stays up through agents coming and going, and nothing closes it', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await spin($, true)
  world.list = [agent('a1', {}), agent('a2', {})]
  await poke($, clock)
  expect(world.isOpen).toBe(true)
  world.list = world.list.map(one => ({ ...one, status: 'completed' as const }))
  await poke($, clock)
  await clock.advance(5 * MINUTE)
  world.list = []
  await clock.advance(5 * MINUTE)
  expect(world.closed).toBe(0)
  expect(world.isOpen).toBe(true)
})

test('on the main screen the pane opened at start is withdrawn once and waits there', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await clock.settle()
  expect(world.isOpen).toBe(true)
  await spin($, false)
  await clock.settle()
  expect(world.isOpen).toBe(false)
  world.list = [agent('a1', {})]
  await poke($, clock)
  expect(world.isOpen).toBe(false)
})

test('the prompt spinner draws no coil, word or clock, since the band above the prompt carries them, and keeps an engine message alone', async ($, on) => {
  const { clock } = setup(on)
  await start($)
  await $.turn.start({ text: 'hi', turnId: 'main' })
  await clock.advance(12 * SECOND)
  for (let i = 0; i < 3; i++) {
    expect(flat(await spin($, true))).toBe('')
    await clock.advance(SPIN_MS)
  }
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component: 'Spinner',
    viewport: { columns: 180, rows: 45, isFullscreen: true },
    props: { word: 'Working', message: 'Compacting conversation', suffix: '…', mode: 'requesting' },
  })
  expect(flat(await ui.drawn())).toBe('Compacting conversation')
  await ui.unmount()
})

test('a built-in with the command name is never registered over, and the pane still works', async ($, on) => {
  const builtin: CommandInfo = { name: COMMAND, description: 'built in', source: 'builtin' }
  const { clock, world } = setup(on, [builtin])
  const logged: string[] = []
  on('ui.log', (_, e) => (logged.push(e.text), { value: undefined }))
  await start($)
  await clock.settle()
  expect(world.registered).toEqual([])
  expect(logged.some(line => line.includes('not registered'))).toBe(true)
  world.list = [agent('a1', { type: 'implementer', description: 'Case deep dive', startTime: T0 - MINUTE })]
  await poke($, clock)
  expect(trimmed(await draw($, WIDTH, 'after a taken name'))[2]).toMatch(/^ ⠈ {2}implementer  opus/)
})

test('a refused registration is caught and session.start goes on', async ($, on) => {
  const { clock } = setup(on, [], 'a built-in name')
  const logged: string[] = []
  on('ui.log', (_, e) => (logged.push(e.text), { value: undefined }))
  await start($)
  await clock.settle()
  expect(logged.some(line => line.includes('/agents-pane not registered'))).toBe(true)
})

test('the model is on the head row, the main loop\'s for a subagent that inherits it, none for a teammate without one', async ($, on) => {
  const { clock, world } = setup(on)
  on('session.model', () => ({ value: 'claude-sonnet-4-5' }))
  await start($)
  world.list = [
    agent('a1', { type: 'implementer', description: 'Inherits', startTime: T0 - MINUTE, model: undefined }),
    agent('a2', { type: 'teammate', description: 'Pane of its own', startTime: T0 - MINUTE, model: undefined, kind: 'in_process_teammate' }),
    agent('a3', { type: 'explorer', description: 'Asked for haiku', startTime: T0 - MINUTE, model: 'claude-haiku-4-5-20251001' }),
  ]
  await poke($, clock)
  const out = trimmed(await draw($, WIDTH, 'models'))
  expect(out).toContain(' ⠈  implementer  sonnet ‹word›  01:00')
  expect(out).toContain(' ⠈  teammate ‹word›  01:00')
  expect(out).toContain(' ⠈  explorer  haiku ‹word›  01:00')
})

test('a stored step is kept when the module starts over without its own record', async ($, on) => {
  const { clock, world } = setup(on)
  const stored = [{ id: 'a1', description: 'Case deep dive', type: 'implementer', model: 'opus', startTime: T0, step: 'Reading the opinion', outcome: 'running' as const }]
  let isFirstRead = true
  on('state.get', (_, e, next) => {
    if (e.key !== 'cards' || !isFirstRead) return next(e)
    isFirstRead = false
    return { value: { value: { shape: 'cards-4', value: stored }, version: 1 } }
  })
  world.list = [agent('a1', { type: 'implementer', description: 'Case deep dive', startTime: T0 - MINUTE })]
  await start($)
  await poke($, clock)
  const out = trimmed(await draw($, WIDTH, 'after a reload'))
  expect(out[3]).toBe(' │  Case deep dive')
  expect(out[4]).toBe(' └  Reading the opinion')
})

// The dots a row of braille draws, as `x,y` keys, x across the row and y down from the row's top.
function dotsOf(row: string) {
  const out = new Set<string>()
  const bits = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]]
  Array.from(row).forEach((ch, cell) => {
    const code = (ch.codePointAt(0) ?? 0) - 0x2800
    bits.forEach((column, x) => column.forEach((bit, y) => (code & bit ? out.add(`${cell * 2 + x},${y}`) : undefined)))
  })
  return out
}

test('the grid and the frond bar: a braille frond tapering to the tip, the bare rachis ahead, and the tip opens on the last milestone', () => {
  expect(layout(24)).toMatchObject({ textStart: 4, inner: 19 })
  const lower = (bar: ReturnType<typeof frondBar>) => bar.start + bar.frond + bar.tip + bar.stem + bar.count
  expect(lower(frondBar(0, 4, 20))).toBe(`⠒${TIP}${'⠒'.repeat(13)} 0/4`)
  expect(frondBar(0, 4, 20).above).toBe('')
  const half = frondBar(2, 4, 20)
  expect(Array.from(half.frond).length).toBe(7)
  expect(Array.from(half.above).length).toBe(7)
  expect(half.tip).toBe(TIP)
  expect(half.stem).toBe('⠒'.repeat(6))
  // The rachis runs unbroken along the second dot row of the lower cells, level with the tip.
  const stem = dotsOf(half.frond)
  for (let x = 0; x < 14; x++) expect(stem.has(`${x},1`)).toBe(true)
  // Pinnae rise above and fall below, and the ones by the base reach further than the ones by the tip.
  const above = dotsOf(frondBar(5, 5, 40).above)
  const reach = (from: number, to: number) => Math.min(...[...above].filter(key => Number(key.split(',')[0]) >= from && Number(key.split(',')[0]) < to).map(key => Number(key.split(',')[1])))
  expect(reach(0, 8)).toBeLessThan(reach(56, 64))
  expect([...dotsOf(half.frond)].some(key => Number(key.split(',')[1]) > 1)).toBe(true)
  const open = frondBar(4, 4, 20)
  expect(open.isOpen).toBe(true)
  expect(open.tip).toBe(FROND_EMOJI)
  expect(open.stem).toBe('')
  // The gardener and the herb both take two cells, so the row keeps its width at every share.
  for (const cells of [12, 20, 40]) for (let n = 0; n <= 5; n++) {
    const bar = frondBar(n, 5, cells)
    expect(cellsOf(lower(bar))).toBe(cells)
    expect(Array.from(bar.above).length).toBe(Array.from(bar.frond).length)
  }
})

// The colors of every Text whose whole text matches.
function colorsOn(node: unknown, pattern: RegExp): Set<string> {
  if (node === null || typeof node !== 'object') return new Set()
  const el = node as Node
  const own = el.type === 'Text' && pattern.test(flat(el)) && typeof el.props?.color === 'string' ? [el.props.color] : []
  return new Set([...own, ...(el.children ?? []).flatMap(kid => [...colorsOn(kid, pattern)])])
}

test('the green family: the coil, the frond and the tip gardener in frond, the bare rachis in moss, the open frond as the herb, ember only for a wilt', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Work', startTime: T0 - MINUTE })]
  await poke($, clock)
  await $.tool.call({ tool: MILESTONES, tool_use_id: 's1', agentId: 'a1', action: 'set', milestones: ['A', 'B'] })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 'd1', agentId: 'a1', action: 'done', milestone: 1 })
  const drawn = await tree($, WIDTH)
  const bar = frondBar(1, 2, layout(WIDTH).inner)
  expect(marks(drawn, bar.frond)[0]?.color).toBe(FROND_HEX)
  expect(marks(drawn, bar.above)[0]?.color).toBe(FROND_HEX)
  expect(colorsOn(drawn, /^⡮[⢵⡵]$/u)).toEqual(new Set([FROND_HEX]))
  expect(marks(drawn, bar.stem)[0]?.color).toBe(MOSS_HEX)
  await $.tool.call({ tool: MILESTONES, tool_use_id: 'd2', agentId: 'a1', action: 'done', milestone: 2 })
  // The open frond is the herb, which brings its own colors and is drawn with none.
  expect(marks(await tree($, WIDTH), FROND_EMOJI)[0]?.color).toBeUndefined()
  expect(marks(drawn, '[')[0]?.color).not.toBe(FROND_HEX)
  for (const glyph of SPINNER) for (const mark of marks(drawn, glyph)) expect(mark.color).toBe(FROND_HEX)
  world.list = world.list.map(one => ({ ...one, status: 'failed' as const }))
  await poke($, clock)
  // Below the header, whose small gardener stays frond, nothing is green once the only agent wilted.
  const failed = JSON.stringify(((await tree($, WIDTH)) as Node).children?.slice(1))
  expect(failed).toContain(EMBER_HEX)
  expect(failed).not.toContain(FROND_HEX)
  expect(failed).not.toContain(SPROUT_HEX)
})

test('an agent that ends raises one quiet toast, and no status line is ever pinned, since the engine draws one as a yellow warning', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Work', startTime: T0 }), agent('a2', { type: 'explorer', description: 'Look', startTime: T0 })]
  await poke($, clock)
  await clock.advance(64 * SECOND)
  world.list = world.list.map(one => ({ ...one, status: one.id === 'a1' ? ('completed' as const) : ('failed' as const) }))
  await poke($, clock)
  const [done, wilt] = world.toasts
  const doneParts = done?.match(new RegExp(`^${FROND_EMOJI} implementer · opus unfurled in 01:04 · (.+)$`))
  expect(DONE_WORDS).toContain(doneParts?.[1])
  const wiltParts = wilt?.match(/^✗ explorer · opus wilted after 01:04 · (.+)$/)
  expect(FAILED_WORDS).toContain(wiltParts?.[1])
  expect(world.toasts.length).toBe(2)
  await poke($, clock)
  expect(world.toasts.length).toBe(2)
  // The one call clears a line an earlier version pinned, and pins nothing.
  expect(world.status).toEqual([undefined])
})

// Every color drawn in the tree, by whether any Text carries it.
function colorsIn(node: unknown): Set<unknown> {
  if (node === null || typeof node !== 'object') return new Set()
  const el = node as Node
  const own = el.type === 'Text' && el.props?.color !== undefined ? [el.props.color] : []
  return new Set([...own, ...(el.children ?? []).flatMap(kid => [...colorsIn(kid)])])
}

test('the empty pane draws a braille fern and centers it with its caption, across and down, within a cell', async ($, on) => {
  truecolor(on)
  const { clock } = setup(on)
  await start($)
  await clock.settle()
  for (const width of [30, 44, 60, 90]) {
    for (const height of [24, 30, 45]) {
      const out = (await draw($, width, `empty ${width}x${height}`, height)).map(line => line.trimEnd())
      const block = isEmptyPane(out, width, height)
      expect(Math.abs((block.artMargins[0] ?? 0) - (block.artMargins[1] ?? 0))).toBeLessThanOrEqual(1)
      expect(Math.abs((block.captionMargins[0] ?? 0) - (block.captionMargins[1] ?? 0))).toBeLessThanOrEqual(1)
      expect(Math.abs(block.above - block.below)).toBeLessThanOrEqual(1)
    }
  }
  // A big pane gets the big fern, at least fourteen rows and twenty four cells wide.
  const big = isEmptyPane((await draw($, 60, 'big', 45)).map(line => line.trimEnd()), 60, 45)
  expect(big.art.length).toBeGreaterThanOrEqual(14)
  expect(Math.max(...big.art.map(line => cellsOf(line.trim())))).toBeGreaterThanOrEqual(24)
  const colors = colorsIn(await tree($, 60))
  for (const tone of [FROND_HEX, SPROUT_HEX, MOSS_HEX, CROZIER_HEX]) expect(colors.has(tone)).toBe(true)
})

test('a short pane swaps to the small fern, then to the caption alone, and never cuts the header', async ($, on) => {
  const { clock } = setup(on)
  await start($)
  await clock.settle()
  const big = emptyBlock((await draw($, WIDTH, 'tall', 40)).map(line => line.trimEnd()), WIDTH, 40)
  const small = emptyBlock((await draw($, WIDTH, 'short', 14)).map(line => line.trimEnd()), WIDTH, 14)
  expect(small.art.length).toBeGreaterThan(0)
  expect(small.art.length).toBeLessThan(big.art.length)
  expect(Math.abs(small.above - small.below)).toBeLessThanOrEqual(1)
  const tiny = (await draw($, WIDTH, 'tiny', 5)).map(line => line.trimEnd())
  const bare = emptyBlock(tiny, WIDTH, 5)
  expect(bare.art).toEqual([])
  expect(tiny.length).toBeLessThanOrEqual(5)
})

test('a new caption never moves the block down or up: the fern keeps its rows whatever the phrase', async ($, on) => {
  const { clock, world } = setup(on)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await start($)
  await clock.settle()
  const before = emptyBlock((await draw($, WIDTH, 'before')).map(line => line.trimEnd()), WIDTH, 40)
  // An agent comes and goes and a turn ends, so a new idle phrase is drawn.
  await $.turn.start({ text: 'go', turnId: 'main' })
  await $.turn.complete({ turnId: 'main', answer: '', durationMs: SECOND, isAborted: false, reason: 'answer' })
  world.list = []
  const after = emptyBlock((await draw($, WIDTH, 'after')).map(line => line.trimEnd()), WIDTH, 40)
  expect(after.above).toBe(before.above)
  expect(after.art).toEqual(before.art)
})

// Eight agents at work, each with a task and a plan, as many as overflowed the pane before it learned to fit.
const CREW = ['implementer', 'reviewer', 'explorer', 'researcher', 'implementer', 'reviewer', 'explorer', 'researcher']
async function crew($: $, clock: MockClock, world: { list: AgentInfo[] }, reached: (i: number) => number = i => i % 4) {
  world.list = CREW.map((type, i) => agent(`a${i + 1}`, { type, description: `Task number ${i + 1} for the crew`, startTime: T0 - (8 - i) * MINUTE }))
  await poke($, clock)
  for (const [i, one] of world.list.entries()) {
    await $.tool.call({ tool: MILESTONES, tool_use_id: `s${i}`, agentId: one.id, action: 'set', milestones: ['Read', 'Change', 'Test', 'Ship'] })
    for (let m = 1; m <= reached(i); m++) await $.tool.call({ tool: MILESTONES, tool_use_id: `d${i}${m}`, agentId: one.id, action: 'done', milestone: m })
  }
}
const CLOCKED = /\d\d:\d\d/g
// Every agent's clock on screen, lanes included: one per agent drawn, in any form.
const clocks = (out: string[]) => out.flatMap(line => line.match(CLOCKED) ?? []).length
const scrollPane = (by: number, bodyRows: number) => ({ component: 'Pane', requestId: PANE_ID, offset: 0, by, bodyRows, contentRows: bodyRows, origin: { kind: 'person' } }) as const

test('eight agents fit any height: trees in a tall pane, two lanes in a mid one, trees folded to rows in a short one', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await crew($, clock, world)
  const tall = trimmed(await draw($, WIDTH, '8 agents, 50 rows', 50))
  expect(tall.length).toBeLessThanOrEqual(50)
  expect(tall[0]).toBe(header('8 unfurling'))
  expect(tall.filter(line => line.startsWith(' │  Task number')).length).toBe(8)
  expect(clocks(tall)).toBe(8)

  const mid = trimmed(await draw($, WIDTH, '8 agents, 30 rows', 30))
  expect(mid.length).toBeLessThanOrEqual(30)
  // Two lanes: each head row holds two agents, side by side, and every tree keeps its frond.
  const heads = mid.filter(line => (line.match(CLOCKED) ?? []).length === 2)
  expect(heads.length).toBe(4)
  expect(clocks(mid)).toBe(8)
  expect(mid.filter(line => / \d\/4.* \d\/4$/.test(line)).length).toBe(4)

  const short = trimmed(await draw($, WIDTH, '8 agents, 20 rows', 20))
  expect(short.length).toBeLessThanOrEqual(20)
  expect(clocks(short)).toBe(8)
  // The most finished fold to one row first, so the newest agent with nothing reached keeps its tree.
  expect(short.filter(line => line.startsWith(' │  Task number')).map(line => line.trim())).toEqual(['│  Task number 5 for the crew'])
  // One row each: the type, the task cut short, the frond's lower row and its count, the clock.
  expect(short[2]).toMatch(/^ ⠈ {2}implementer {2}Task n\S*… ⠒⡮⢵⠒+ 0\/4/u)
  expect(short[2]).toMatch(/ 0\/4 {2}08:00$/)
  expect(short.join('\n')).not.toMatch(/[↑↓]/)
  for (const width of WIDTHS) for (const height of [20, 30, 50]) expect((await draw($, width, `crew ${width}x${height}`, height)).length).toBeLessThanOrEqual(height)
})

test('finished agents fold into one summary row before a running tree gives up a row', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  await crew($, clock, world)
  world.list = [
    ...world.list,
    ...[1, 2, 3, 4, 5].map(i => agent(`f${i}`, { type: 'explorer', startTime: T0 - MINUTE, status: 'completed' })),
    agent('w1', { type: 'explorer', startTime: T0 - MINUTE, status: 'failed' }),
  ]
  await poke($, clock)
  const roomy = trimmed(await draw($, WIDTH, 'finished as rows', 40))
  expect(roomy.filter(line => line.startsWith(` ${FROND_EMOJI} explorer`)).length).toBe(5)
  const out = trimmed(await draw($, WIDTH, 'finished folded', 30))
  expect(out.length).toBeLessThanOrEqual(30)
  expect(out[0]).toBe(header('8 unfurling · 5 frond · 1 wilted'))
  expect(out.at(-1)).toBe(` ${FROND_EMOJI} 5 frond · ✗ 1 wilted`)
  expect(out.filter(line => line.includes(`${FROND_EMOJI} explorer`)).length).toBe(0)
  expect(clocks(out)).toBe(8)
  const drawn = await tree($, WIDTH)
  expect(marks(drawn, '1 wilted').at(-1)?.color).toBe(EMBER_HEX)
})

test('when even one row each cannot fit, the last row says how many are below, and the pane scrolls its own list', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  await crew($, clock, world)
  const top = trimmed(await draw($, WIDTH, 'overflow at the top', 8))
  expect(top.length).toBe(8)
  expect(top[0]).toBe(header('8 unfurling'))
  expect(top.at(-1)).toBe(' ↓  3 more unfurling')
  expect(clocks(top)).toBe(5)
  const ui = await $.ui.mount(pane(WIDTH, 8))
  expect(marks(await ui.drawn(), '↓')[0]?.color).toBe(FROND_HEX)
  await ui.unmount()
  expect(top[3]).toMatch(/ 1\/4 {2}07:00$/)

  await $.ui.scroll(scrollPane(2, 6))
  const scrolled = trimmed(await draw($, WIDTH, 'scrolled two', 8))
  expect(scrolled.length).toBe(8)
  expect(scrolled[2]).toBe(' ↑  2 more unfurling')
  expect(scrolled[3]).toMatch(/^ ⠈ {2}explorer/)
  expect(scrolled.at(-1)).toBe(' ↓  2 more unfurling')

  await $.ui.scroll(scrollPane(99, 6))
  const end = trimmed(await draw($, WIDTH, 'scrolled to the end', 8))
  expect(end[2]).toBe(' ↑  3 more unfurling')
  expect(end.at(-1)).toMatch(/^ ⠈ {2}researcher/)
  expect(clocks(end)).toBe(5)
  await $.ui.scroll(scrollPane(-99, 6))
  expect(trimmed(await draw($, WIDTH, 'back to the top', 8))).toEqual(top)
  // A curled agent out of view is counted as curled.
  world.list = world.list.map(one => (one.id === 'a8' ? { ...one, status: 'waiting' as const } : one))
  await poke($, clock)
  expect(trimmed(await draw($, WIDTH, 'one curled below', 8)).at(-1)).toBe(' ↓  2 more unfurling · 1 more curled')
})

test('as agents finish the pane grows back to fuller forms, holds steady between frames, and the next overflow starts at the top', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await crew($, clock, world)
  await draw($, WIDTH, 'crowded', 8)
  await $.ui.scroll(scrollPane(3, 6))
  const finish = (n: number) => (world.list = world.list.map((one, i) => (i < n ? { ...one, status: 'completed' as const } : one)))
  finish(5)
  await poke($, clock)
  const freed = trimmed(await draw($, WIDTH, 'three left', 20))
  expect(freed.length).toBeLessThanOrEqual(20)
  expect(freed.join('\n')).not.toMatch(/[↑↓]/)
  expect(freed.flatMap(line => line.match(/Task number/g) ?? []).length).toBe(3)
  expect(freed.filter(line => line.startsWith(` ${FROND_EMOJI} `)).length).toBe(5)
  // Redrawn with nothing changed, it stays the same: no frame steps up and back down.
  expect(trimmed(await draw($, WIDTH, 'three left again', 20))).toEqual(freed)
  // The scroll left behind does not carry into the next overflow, which starts at the top.
  world.list = [...world.list, ...[1, 2, 3, 4, 5].map(i => agent(`n${i}`, { type: 'explorer', startTime: T0 }))]
  await poke($, clock)
  const again = trimmed(await draw($, WIDTH, 'crowded again', 8))
  expect(again[2]).toMatch(/^ ⠈ {2}reviewer/)
  // The cue closes the running list, and the finished summary keeps the last row.
  expect(again.slice(-3)).toEqual([' ↓  5 more unfurling', '', ` ${FROND_EMOJI} 5 frond`])
})
