import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { AgentInfo, AgentStatus, CommandInfo, On } from 'claude-code'
import { SPIN_MS, crewFor } from '../hooks/register'
import type { Mate } from '../hooks/crew'
import { THINKING, THOUGHT_DWELL_MS } from '../hooks/thoughts'
import { CREW, CROZIER, DIM, EMBER, FROND, FROND_EMOJI, MOSS, SPROUT, TIP, cellsOf } from '../hooks/tokens'
import { DONE_WORDS, FAILED_WORDS, IDLE_PHRASES } from '../hooks/words'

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
// The empty pane: the header and its rule, then the garden filling every row and column below, the idle phrase on
// its bottom row amid the soil. Too small for the garden, the phrase stands alone in the middle.
function emptyBlock(out: string[], width: number, height: number) {
  expect(out[0]).toBe(` ${TIP} fern${'dormant'.padStart(width - 9)}`)
  expect(out[1]).toBe(` ${'─'.repeat(width - 2)}`)
  const body = out.slice(2)
  const words = (line: string) => line.replace(/[⠀-⣿]/gu, ' ').trim()
  expect(IDLE_PHRASES).toContain(words(body.at(-1) ?? ''))
  const art = body.slice(0, -1)
  const isScene = art.some(line => /[⠁-⣿]/u.test(line))
  return { art: isScene ? art : [], body, caption: words(body.at(-1) ?? ''), filled: body.length === height - 2 }
}

function isEmptyPane(out: string[], width = WIDTH, height = 40) {
  const block = emptyBlock(out, width, height)
  expect(block.art.length).toBe(height - 3)
  expect(block.filled).toBe(true)
  return block
}

// The token colors the pane draws in, read from the token module so no test spells a color.
const FROND_HEX = FROND.hex
const SPROUT_HEX = SPROUT.hex
const MOSS_HEX = MOSS.hex
const CROZIER_HEX = CROZIER.hex
const MILESTONES = 'mcp__fern__milestones'

// The colors of the runs that hold `text`: bubble words share a run with their cloud when drawn in one color.
function inks(node: unknown, text: string): unknown[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const kids = (el.children ?? []).flatMap(kid => inks(kid, text))
  if (kids.length > 0) return kids
  return el.type === 'Text' && el.props?.color !== undefined && flat(el).includes(text) ? [el.props.color] : []
}

// Every Text node drawn with this exact text, with the color it was given.
function marks(node: unknown, text: string): Array<{ color?: unknown; dimColor?: unknown }> {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = el.type === 'Text' && flat(el) === text ? [{ color: el.props?.color, dimColor: el.props?.dimColor }] : []
  return [...own, ...(el.children ?? []).flatMap(kid => marks(kid, text))]
}

async function tree($: $, width: number, height = 40) {
  const ui = await $.ui.mount(pane(width, height))
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

function truecolor(on: On, isStill = false) {
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : e.name === 'FERN_REDUCED_MOTION' && isStill ? '1' : undefined }))
}

// Every color drawn in the tree, by whether any Text carries it.
function colorsIn(node: unknown): Set<unknown> {
  if (node === null || typeof node !== 'object') return new Set()
  const el = node as Node
  const own = el.type === 'Text' && el.props?.color !== undefined ? [el.props.color] : []
  return new Set([...own, ...(el.children ?? []).flatMap(kid => [...colorsIn(kid)])])
}

// How many friends a 44 column pane shows for `n` agents, the rest counted in a +n.
function shownOf(n: number, width = WIDTH, height = 40) {
  return crewFor(width, height, Array.from({ length: n }, (_, i) => ({ color: i % CREW.length }) as Mate)).slots.length
}

// The friends on screen, by their colors: each friend, its bubble and its sprig's sparkle are drawn in its own color.
function friendsIn(node: unknown) {
  const used = colorsIn(node)
  return CREW.filter(tone => used.has(tone.hex)).length
}

const TASKS = ['Restyle the countdown', 'Review the diff', 'Find the timer API', 'Cover the tick', 'Update the README', 'Check contrast', 'Trim the bundle', 'Profile the tick', 'Write the changelog', 'Add a pause button', 'Find dead styles', 'Pick the digits font']

test('the pane is up from the start, dormant, with the fiddlehead drawn and no background of its own', async ($, on) => {
  const { clock, world } = setup(on)
  await start($)
  await clock.settle()
  expect(world.registered).toEqual([COMMAND])
  expect(world.isOpen).toBe(true)
  expect(world.background).toBe('transparent')
  isEmptyPane(await draw($, WIDTH, 'empty'))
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

test('a running agent is a friend helping the big gardener, in its own color, thinking over its head what its agent is doing', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'YAML preview restyle', startTime: T0 - 6 * MINUTE })]
  await poke($, clock)
  const out = await draw($, WIDTH, 'one running')
  expect(out[0]).toBe(header('1 unfurling'))
  expect(out[1]).toBe(RULE)
  expect(out.length).toBe(40)
  // No track rows over the scene: the task is not written out, and the friend thinks calmly until a tool runs.
  expect(out.join('\n')).not.toContain('YAML preview restyle')
  expect(out.join('\n')).toContain(THINKING)
  const drawn = await tree($, WIDTH)
  expect(friendsIn(drawn)).toBe(1)
  expect(marks(drawn, THINKING)[0]?.color).toBe(DIM.hex)
  // Its agent's tool call, in its own color, a verb and the file's name, held a moment after the call ends.
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', agentId: 'a1', file_path: '/repo/fern/hooks/garden.ts' })
  const reading = await tree($, WIDTH)
  expect(inks(reading, 'Read garden.ts')[0]).toBe(CREW[0]?.hex)
  await clock.advance(THOUGHT_DWELL_MS)
  expect((await draw($, WIDTH, 'thinking again')).join('\n')).toContain(THINKING)
  // A command shows its first word only, never what it carries.
  await $.tool.call({ tool: 'Bash', tool_use_id: 'b1', agentId: 'a1', command: 'API_TOKEN=sk-ant-api03-abcdefghijklmnop1234 curl -H "x: y" https://example.com/secret' })
  const running = (await draw($, WIDTH, 'a command')).join('\n')
  expect(running).toContain('Run curl')
  expect(running).not.toContain('sk-ant')
  expect(running).not.toContain('example.com')
  // The main conversation's own calls are nobody's thought.
  await clock.advance(THOUGHT_DWELL_MS)
  await $.tool.call({ tool: 'Read', tool_use_id: 'm1', file_path: '/repo/main.ts' })
  expect((await draw($, WIDTH, 'a main call')).join('\n')).not.toContain('main.ts')
  // The big gardener and his fern are still there, in the green family.
  for (const tone of [FROND_HEX, SPROUT_HEX, MOSS_HEX]) expect(colorsIn(drawn).has(tone)).toBe(true)
  for (const width of WIDTHS) await draw($, width, 'one running, narrow')
})

test('0, 1, 3, 8 and 12 agents: a friend each as many as fit, up to eight, each its own color, and +n for the rest', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  for (const n of [0, 1, 3, 8, 12]) {
    world.list = Array.from({ length: n }, (_, i) => agent(`a${n}x${i}`, { description: TASKS[i] ?? `Task ${i}`, startTime: clock.now() + i }))
    await poke($, clock)
    // Once they have walked in to their stations.
    await clock.advance(20 * SECOND)
    const out = await draw($, WIDTH, `${n} agents`)
    const drawn = await tree($, WIDTH)
    const shown = shownOf(n)
    expect(shown >= Math.min(n, 3) && shown <= 8 ? 'some' : `${shown} of ${n}`).toBe('some')
    // Each in its own color, though the big gardener may stand in front of one as he works.
    expect(friendsIn(drawn) >= shown - 1 && friendsIn(drawn) <= shown ? 'all there' : `${friendsIn(drawn)} of ${shown}`).toBe('all there')
    if (n === 0) isEmptyPane(out)
    else {
      expect(out[0]).toBe(header(`${n} unfurling`))
      // Those that do not fit are counted on the scene's bottom row, under the soil.
      if (n > shown) expect(out.at(-1)).toContain(` +${n - shown} `)
      else expect(out.at(-1)).not.toContain('+')
    }
    for (const width of WIDTHS) for (const height of [8, 14, 24, 40]) expect((await draw($, width, `${n} agents ${width}x${height}`, height)).length).toBeLessThanOrEqual(height)
    // These all end before the next crew arrives, and are gone from the pane by then.
    world.list = []
    await poke($, clock)
    await clock.advance(4 * MINUTE)
  }
})

test('a new agent is drawn whole in the very frame it starts, and finished friends leave the garden as it was', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Fresh work', startTime: T0 })]
  await poke($, clock)
  await draw($, WIDTH, 'tick 0')
  expect(friendsIn(await tree($, WIDTH))).toBe(1)
  // It walks in to its station and works a while before it finishes there.
  await clock.advance(20 * SECOND)

  world.list = world.list.map(one => ({ ...one, status: 'completed' as const }))
  await poke($, clock)
  const ended = await draw($, WIDTH, 'ended')
  expect(ended[0]).toBe(header('1 frond'))
  expect(DONE_WORDS.some(word => ended.join('\n').includes(word))).toBe(true)
  // A short while later the friend has walked off and its track is gone, though the header still counts it.
  await clock.advance(MINUTE)
  const after = await draw($, WIDTH, 'after the friend left')
  expect(friendsIn(await tree($, WIDTH))).toBe(0)
  expect(after[0]).toBe(header('1 frond'))
  world.list = []
  await clock.advance(3 * MINUTE)
  isEmptyPane(await draw($, WIDTH, 'expired'))
})

test('a wilted agent\'s friend ends quietly: its word in ember', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Case deep dive', startTime: T0 - 6 * MINUTE }), agent('a2', { type: 'explorer', description: 'Flaky lint run', startTime: T0 - 12 * SECOND })]
  await poke($, clock)
  world.list = world.list.map(one => (one.id === 'a2' ? { ...one, status: 'killed' as const } : one))
  await poke($, clock)
  const out = await draw($, WIDTH, 'a wilt')
  expect(out[0]).toBe(header('1 unfurling · 1 wilted'))
  const drawn = await tree($, WIDTH)
  const wilt = [...FAILED_WORDS].sort((a, b) => b.length - a.length).find(word => out.join('\n').includes(word)) ?? ''
  expect(FAILED_WORDS).toContain(wilt)
  expect(marks(drawn, wilt)[0]?.color).toBe(EMBER.hex)
  expect(marks(drawn, '1 wilted').at(-1)?.color).toBe(EMBER.hex)
})

test('a waiting agent is curled: its friend keeps tending the fern, calmly, and the header counts it curled', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  await start($)
  world.list = [agent('a1', { type: 'implementer', description: 'Needs an answer', startTime: T0 - MINUTE, status: 'waiting' })]
  await poke($, clock)
  const out = await draw($, WIDTH, 'waiting')
  expect(out[0]).toBe(header('1 curled'))
  expect(out.join('\n')).toContain(THINKING)
  expect(friendsIn(await tree($, WIDTH))).toBe(1)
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
  expect((await draw($, WIDTH, 'after a taken name')).join('\n')).toContain(THINKING)
})

test('a refused registration is caught and session.start goes on', async ($, on) => {
  const { clock } = setup(on, [], 'a built-in name')
  const logged: string[] = []
  on('ui.log', (_, e) => (logged.push(e.text), { value: undefined }))
  await start($)
  await clock.settle()
  expect(logged.some(line => line.includes('/agents-pane not registered'))).toBe(true)
})

test('the model a subagent inherits from the main loop is named in its toast', async ($, on) => {
  const { clock, world } = setup(on)
  on('session.model', () => ({ value: 'claude-sonnet-4-5' }))
  await start($)
  world.list = [
    agent('a1', { type: 'implementer', description: 'Inherits', startTime: T0 - MINUTE, model: undefined }),
    agent('a2', { type: 'teammate', description: 'Pane of its own', startTime: T0 - MINUTE, model: undefined, kind: 'in_process_teammate' }),
  ]
  await poke($, clock)
  world.list = world.list.map(one => ({ ...one, status: 'completed' as const }))
  await poke($, clock)
  expect(world.toasts.some(toast => toast.startsWith(`${FROND_EMOJI} implementer · sonnet unfurled in`))).toBe(true)
  expect(world.toasts.some(toast => toast.startsWith(`${FROND_EMOJI} teammate unfurled in`))).toBe(true)
})

test('a stored friend color is kept when the module starts over, so a friend never changes color mid-run', async ($, on) => {
  truecolor(on)
  const { clock, world } = setup(on)
  const stored = [{ id: 'a1', description: 'Case deep dive', type: 'implementer', model: 'opus', startTime: T0, outcome: 'running' as const, color: 5 }]
  let isFirstRead = true
  on('state.get', (_, e, next) => {
    if (e.key !== 'cards' || !isFirstRead) return next(e)
    isFirstRead = false
    return { value: { value: { shape: 'cards-5', value: stored }, version: 1 } }
  })
  world.list = [agent('a1', { type: 'implementer', description: 'Case deep dive', startTime: T0 - MINUTE }), agent('a2', { description: 'Second', startTime: T0 })]
  await start($)
  await poke($, clock)
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', agentId: 'a1', file_path: '/a.ts' })
  await $.tool.call({ tool: 'Edit', tool_use_id: 'r2', agentId: 'a2', file_path: '/b.ts', old_string: 'a', new_string: 'b' })
  const drawn = await tree($, WIDTH)
  expect(colorsIn(drawn).has(CREW[5]?.hex)).toBe(true)
  expect(colorsIn(drawn).has(CREW[0]?.hex)).toBe(true)
  expect(colorsIn(drawn).has(CREW[1]?.hex)).toBe(false)
  expect(inks(drawn, 'Read a.ts')[0]).toBe(CREW[5]?.hex)
})

test('under reduced motion the pane holds one still frame with every friend at its station and every line whole', async ($, on) => {
  truecolor(on, true)
  const { clock, world } = setup(on)
  await start($)
  world.list = Array.from({ length: 8 }, (_, i) => agent(`a${i}`, { description: TASKS[i], startTime: T0 + i }))
  await poke($, clock)
  for (const [i, one] of world.list.entries()) await $.tool.call({ tool: MILESTONES, tool_use_id: `s${i}`, agentId: one.id, action: 'set', milestones: ['Read', 'Change', 'Test'] })
  const first = await draw($, WIDTH, 'still crew')
  await clock.advance(20 * SECOND)
  expect(await draw($, WIDTH, 'still crew later')).toEqual(first)
  expect(friendsIn(await tree($, WIDTH))).toBe(shownOf(8))
  // Held still, a bubble names the milestone its friend is on, never a tool call that would change the frame.
  expect(first.filter(line => line.includes('Read')).length).toBeGreaterThan(0)
  await $.tool.call({ tool: 'Read', tool_use_id: 'g1', agentId: 'a0', file_path: '/repo/garden.ts' })
  expect(await draw($, WIDTH, 'still crew after a call')).toEqual(first)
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

test('the empty pane fills every row and column under the header with the garden, its phrase on the bottom row', async ($, on) => {
  truecolor(on)
  const { clock } = setup(on)
  await start($)
  await clock.settle()
  for (const width of [30, 44, 50, 60, 90]) {
    for (const height of [24, 36, 50]) {
      const ui = await $.ui.mount(pane(width, height))
      const out = lines(await ui.drawn(), width)
      await ui.unmount()
      isEmptyPane(out, width, height)
      expect(out.length).toBe(height)
      for (const line of out.slice(2)) expect(cellsOf(line)).toBe(width)
      // The scene reaches both edges and both ends: something is drawn in the first and last columns.
      expect(out.slice(2).some(line => line[0] !== ' ')).toBe(true)
      expect(out.slice(2).some(line => line.at(-1) !== ' ')).toBe(true)
    }
  }
  const colors = colorsIn(await tree($, 60))
  for (const tone of [FROND_HEX, SPROUT_HEX, MOSS_HEX, CROZIER_HEX]) expect(colors.has(tone)).toBe(true)
})

test('a short pane gets a smaller garden that still fills it, then the phrase alone, and never cuts the header', async ($, on) => {
  const { clock } = setup(on)
  await start($)
  await clock.settle()
  const big = emptyBlock(await draw($, WIDTH, 'tall', 40), WIDTH, 40)
  const small = emptyBlock(await draw($, WIDTH, 'short', 14), WIDTH, 14)
  expect(small.filled).toBe(true)
  expect(small.art.length).toBe(11)
  expect(small.art.length).toBeLessThan(big.art.length)
  const tiny = await draw($, WIDTH, 'tiny', 5)
  const bare = emptyBlock(tiny, WIDTH, 5)
  expect(bare.art).toEqual([])
  expect(tiny.length).toBeLessThanOrEqual(5)
})

test('a new caption never moves the garden: the scene keeps its rows whatever the phrase', async ($, on) => {
  const { clock, world } = setup(on)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await start($)
  await clock.settle()
  const before = emptyBlock(await draw($, WIDTH, 'before'), WIDTH, 40)
  // An agent comes and goes and a turn ends, so a new idle phrase is drawn.
  await $.turn.start({ text: 'go', turnId: 'main' })
  await $.turn.complete({ turnId: 'main', answer: '', durationMs: SECOND, isAborted: false, reason: 'answer' })
  world.list = []
  const after = emptyBlock(await draw($, WIDTH, 'after'), WIDTH, 40)
  expect(after.body.length).toBe(before.body.length)
  expect(after.art.length).toBe(before.art.length)
})
