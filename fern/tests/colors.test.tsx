import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { CREW, OWN_COLORS, TINTS, TIP, TOKENS, ansiHex, cellsOf, hsv, isBlue } from '../hooks/tokens'
import { THEME_BASE, THEME_KEYS, THEME_OVERRIDES, themeFile } from '../hooks/theme'

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const ROOT = '/work/countdown'
const MILESTONES = 'mcp__fern__milestones'
// The only color a tree may name besides a token: none at all, for the terminal's own background.
const NO_COLOR = 'transparent'

type $ = Engine
type Node = { type: string; props?: Record<string, unknown>; children?: unknown[] }

// Every color a tree names, in a text color or a ground.
function colors(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const own = ['color', 'backgroundColor', 'borderColor'].flatMap(key => (typeof el.props?.[key] === 'string' ? [el.props[key] as string] : []))
  return [...own, ...(el.children ?? []).flatMap(colors)]
}

function agent(id: string, over: Partial<AgentInfo>): AgentInfo {
  return {
    id,
    description: id,
    label: over.description ?? id,
    type: 'implementer',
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

function setup(on: On, list: AgentInfo[], isTrueColor: boolean, theme = 'dark', env?: Record<string, string>) {
  const clock = mock.clock(on, { now: T0 })
  on('env.get', (_, e) => ({ value: env !== undefined ? env[e.name] : e.name === 'COLORTERM' && isTrueColor ? 'truecolor' : undefined }))
  on('agent.list', () => ({ value: list }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('settings.read', () => ({ value: { theme } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: {} }))
  on('session.usage', () => ({ value: { startedAt: T0, context: { tokens: 160_000, window: 1_000_000, percent: 16, breakdown: { rawMaxTokens: 200_000 } as never }, rateLimits: [] } }))
  return clock
}

async function drawn($: $, component: string, props: Record<string, unknown>, requestId = 'r1') {
  const ui = await $.ui.mount({
    plugin: 'fern',
    surface: 'terminal',
    component,
    requestId,
    viewport: { columns: 80, rows: 45, isFullscreen: true },
    props,
  } as unknown as Parameters<$['ui']['mount']>[0])
  const tree = await ui.drawn()
  // The band stands in the engine's hint line, so hiding it is meant.
  if (component === 'PromptHint') expect(await ui.keepsBeneath()).toBe(false)
  await ui.unmount()
  return tree
}

const CALL = { tool_use_id: 'u1', isRunning: false, isErrored: false, isInterrupted: false, isExpanded: false }
const PANE = { title: 'Agents', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} }
const HINT = { isDraft: false, isWorking: true, hint: '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt' }

// Every Text whose own words hold a glyph wider than one cell, with the color it was given.
function wide(node: unknown): Array<{ text: string; color: unknown }> {
  if (node === null || typeof node !== 'object') return []
  const el = node as Node
  const words = (el.children ?? []).filter((kid): kid is string => typeof kid === 'string').join('')
  const own = el.type === 'Text' && cellsOf(words) > Array.from(words).length ? [{ text: words, color: el.props?.color }] : []
  return [...own, ...(el.children ?? []).flatMap(wide)]
}

// Every surface this mod draws, in every state it has a look for.
async function everySurface($: $, on: On, isTrueColor: boolean, theme = 'dark') {
  const list = [
    agent('a1', { description: 'Restyle the countdown', startTime: T0 - MINUTE }),
    agent('a2', { type: 'reviewer', description: 'Review', startTime: T0 - MINUTE }),
    agent('a3', { type: 'explorer', status: 'waiting' }),
    agent('a4', { type: 'researcher', status: 'completed' }),
    agent('a5', { type: 'tester', status: 'failed' }),
  ]
  const clock = setup(on, list, isTrueColor, theme)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 'main' })
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 's1', agentId: 'a1', action: 'set', milestones: ['A', 'B', 'C'] })
  await $.tool.call({ tool: MILESTONES, tool_use_id: 'd1', agentId: 'a1', action: 'done', milestone: 1 })
  await clock.advance(3 * SECOND)
  const trees = [
    await drawn($, 'Pane', PANE, 'agents-pane'),
    await drawn($, 'Spinner', { word: 'Working', message: null, suffix: '', mode: 'responding' }),
    await drawn($, 'PromptHint', HINT),
    await drawn($, 'PromptHint', { ...HINT, isWorking: false }),
    await drawn($, 'UserMessage', { text: 'Make it green', origin: { kind: 'composer' }, isExpanded: false }),
    await drawn($, 'AssistantMessage', { text: 'On it.', isFirstOfReply: true }),
    await drawn($, 'AssistantMessage', { text: 'Done.', isFirstOfReply: false }),
    await drawn($, 'ToolUse', { ...CALL, tool: 'Read', input: { file_path: `${ROOT}/a.ts` } }),
    await drawn($, 'ToolUse', { ...CALL, tool: 'Bash', input: { command: 'false' }, isErrored: true }),
    await drawn($, 'ToolUse', { ...CALL, tool: 'Bash', input: { command: 'sleep 9' }, isInterrupted: true }),
    await drawn($, 'ToolUse', { ...CALL, tool: 'Agent', input: { subagent_type: 'implementer', description: 'Go', prompt: 'x' }, isRunning: true }),
    await drawn($, 'ToolGroup', { calls: [{ tool: 'Read', input: {}, ...CALL, isRunning: true }], isActive: true, isExpanded: false, isCallsOnly: true }),
    await drawn($, 'TurnDuration', { word: 'Baked', durationMs: 3000 }),
    await drawn($, 'InfoNotice', { text: 'Using model fable', command: 'model' }),
    await drawn($, 'AskUserQuestion', { tool: 'AskUserQuestion', questions: [] }),
    await drawn($, 'CommandOutput', { command: 'agents-pane', args: '', text: 'Agents pane shown', isErrored: false }),
  ]
  lastWide = trees.flatMap(wide)
  lastOutsidePane = trees.slice(1).flatMap(colors)
  return trees.flatMap(colors)
}

// The colors of every surface but the Agents pane, from the last call above.
let lastOutsidePane: string[] = []
// The crew's colors, exact and as 256 colors: the only blue Fern draws, and only in the Agents pane.
const CREW_COLORS = new Set(CREW.flatMap(tone => [tone.hex, `ansi256(${tone.ansi})`]))

let lastWide: Array<{ text: string; color: unknown }> = []

test('in true color every surface draws only token colors, never a hex spelled outside the token module', async ($, on) => {
  const allowed = new Set([...Object.values(TOKENS).map(tone => tone.hex), NO_COLOR])
  const used = await everySurface($, on, true)
  expect(used.length).toBeGreaterThan(20)
  for (const color of used) expect(allowed.has(color) ? color : `outside the tokens: ${color}`).toBe(color)
})

test('without true color every surface draws only the tokens\' fixed 256 colors, never a theme key', async ($, on) => {
  const allowed = new Set([...Object.values(TOKENS).map(tone => `ansi256(${tone.ansi})`), NO_COLOR])
  const used = await everySurface($, on, false)
  expect(used.length).toBeGreaterThan(20)
  for (const color of used) expect(allowed.has(color) ? color : `outside the tokens: ${color}`).toBe(color)
})

// A color as hex, whether drawn exact or as a 256 color.
function asHex(color: string) {
  const ansi = color.match(/^ansi256\((\d+)\)$/)
  return ansi === null ? color : ansiHex(Number(ansi[1]))
}

for (const theme of ['dark-daltonized', 'dark']) {
  for (const isTrueColor of [true, false]) {
    test(`under the ${theme} theme ${isTrueColor ? 'in true color' : 'without true color'}, no Fern surface draws blue, save a friend's own color in the Agents pane`, async ($, on) => {
      const used = (await everySurface($, on, isTrueColor, theme)).filter(color => color !== NO_COLOR)
      for (const color of used) {
        expect(color.startsWith('#') || color.startsWith('ansi256(') ? color : `a theme key: ${color}`).toBe(color)
        expect(isBlue(asHex(color)) && !CREW_COLORS.has(color) ? `blue: ${color}` : color).toBe(color)
      }
      for (const color of lastOutsidePane) expect(CREW_COLORS.has(color) ? `a friend's color outside the pane: ${color}` : color).toBe(color)
      expect(used.some(color => CREW_COLORS.has(color))).toBe(true)
    })
  }
}

// The tokens that carry a hue. The rest are neutrals and grounds, which fall back to a grey. The crew's are checked
// in crew.test.tsx, and are the only ones whose 256 color may be blue.
const HUED = ['frond', 'sprout', 'moss', 'crozier', 'straw', 'buddy', 'ember']
const CREW_NAMES = new Set(Object.entries(TOKENS).filter(([, tone]) => CREW.includes(tone)).map(([name]) => name))

test('each token\'s 256 color keeps its hue: greens stay green within 20 degrees, neutrals fall to a grey', () => {
  for (const [name, tone] of Object.entries(TOKENS)) {
    if (CREW_NAMES.has(name)) continue
    const exact = hsv(tone.hex)
    const fallback = hsv(ansiHex(tone.ansi))
    expect(isBlue(ansiHex(tone.ansi))).toBe(false)
    if (HUED.includes(name)) {
      const turn = Math.abs(exact.hue - fallback.hue) % 360
      expect(Math.min(turn, 360 - turn) <= 20 ? name : `${name} turns ${turn} degrees`).toBe(name)
    } else {
      expect(fallback.saturation).toBe(0)
    }
  }
  for (const name of ['frond', 'sprout', 'moss'] as const) {
    const { hue } = hsv(ansiHex(TOKENS[name].ansi))
    expect(hue >= 90 && hue <= 160 ? name : `${name} is not green`).toBe(name)
  }
})

// WCAG contrast between two `#rrggbb` colors.
function contrast(a: string, b: string) {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number]
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

test('the buddy reads as a warm orange on the background, apart from the crozier\'s tan and the ember\'s red', () => {
  const { buddy, crozier, ember, background } = TOKENS
  for (const hex of [buddy.hex, ansiHex(buddy.ansi)]) {
    const { hue, saturation, value } = hsv(hex)
    expect(hue >= 18 && hue <= 34 && saturation >= 0.6 && value >= 0.85 ? hex : `${hex} is not orange`).toBe(hex)
  }
  expect(hsv(crozier.hex).hue - hsv(buddy.hex).hue).toBeGreaterThanOrEqual(10)
  expect(hsv(buddy.hex).saturation - hsv(crozier.hex).saturation).toBeGreaterThanOrEqual(0.15)
  expect(hsv(buddy.hex).hue + 360 - hsv(ember.hex).hue).toBeGreaterThanOrEqual(25)
  expect(contrast(buddy.hex, background.hex)).toBeGreaterThanOrEqual(7)
  expect(buddy.ansi).not.toBe(crozier.ansi)
})

test('the wilting fern\'s straw and ash read on the background in both color modes, the straw a duller tan than the crozier and the ash a grey between dim and secondary', () => {
  const { straw, ash, crozier, dim, secondary, background } = TOKENS
  for (const tone of [straw, ash]) {
    expect(contrast(tone.hex, background.hex)).toBeGreaterThanOrEqual(5.5)
    expect(contrast(ansiHex(tone.ansi), background.hex)).toBeGreaterThanOrEqual(5.5)
  }
  const [tan, dry] = [hsv(crozier.hex), hsv(straw.hex)]
  expect(Math.abs(tan.hue - dry.hue)).toBeLessThanOrEqual(10)
  expect(dry.saturation).toBeLessThan(tan.saturation)
  expect(tan.value - dry.value).toBeGreaterThanOrEqual(0.1)
  expect(straw.ansi).not.toBe(crozier.ansi)
  expect(hsv(ash.hex).saturation).toBeLessThan(0.1)
  expect(hsv(ash.hex).value).toBeGreaterThan(hsv(dim.hex).value)
  expect(hsv(ash.hex).value).toBeLessThan(hsv(secondary.hex).value)
  expect(new Set([ash.ansi, dim.ansi, secondary.ansi]).size).toBe(3)
})

test('the theme overrides every key of the engine\'s schema, from the tokens and their tints alone, with no blue', () => {
  const file = themeFile()
  expect(file.base).toBe(THEME_BASE)
  expect(THEME_KEYS.length).toBe(72)
  expect(new Set(THEME_KEYS).size).toBe(THEME_KEYS.length)
  expect(Object.keys(file.overrides).sort()).toEqual([...THEME_KEYS].sort())
  const allowed = new Set([...Object.values(TOKENS).map(tone => tone.hex), ...Object.values(TINTS)])
  for (const [key, value] of Object.entries(THEME_OVERRIDES)) {
    expect(allowed.has(value) ? value : `${key} is outside the tokens: ${value}`).toBe(value)
    expect(isBlue(value) ? `${key} is blue: ${value}` : value).toBe(value)
  }
  // The keys whose built-in defaults are blue or purple are green or neutral here.
  for (const key of ['suggestion', 'permission', 'planMode', 'ide', 'merged', 'claudeBlue_FOR_SYSTEM_SPINNER', 'professionalBlue', 'autoAccept', 'skill', 'blue_FOR_SUBAGENTS_ONLY', 'rainbow_blue', 'rainbow_indigo', 'rainbow_violet', 'fastMode', 'rate_limit_fill', 'selectionBg'] as const) {
    expect(isBlue(THEME_OVERRIDES[key])).toBe(false)
  }
})

test('the herb is the one glyph that keeps its own colors: it is drawn with no token color, and nothing else wide is drawn', async ($, on) => {
  await everySurface($, on, true)
  expect(lastWide.length).toBeGreaterThan(0)
  for (const { text, color } of lastWide) {
    expect(color).toBeUndefined()
    for (const char of Array.from(text)) if (cellsOf(char) > 1) expect(OWN_COLORS).toContain(char)
  }
})

// The color the pane's header tip is drawn in, which says how the display was read.
async function tipColor($: $) {
  const tree = await drawn($, 'Pane', PANE, 'agents-pane')
  const find = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') return undefined
    const el = node as Node
    if (el.type === 'Text' && (el.children ?? []).join('') === TIP) return el.props?.color
    for (const kid of el.children ?? []) {
      const hit = find(kid)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  return find(tree)
}

test('true color is read from COLORTERM, TERM_PROGRAM or TERM, and read again when a reload starts the session over', async ($, on) => {
  const env: Record<string, string> = { TERM_PROGRAM: 'ghostty', TERM: 'xterm-256color' }
  setup(on, [], false, 'dark', env)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(await tipColor($)).toBe(TOKENS.frond.hex)
  // A reload raises session.start again, which reads the display afresh.
  env.FERN_TRUECOLOR = '0'
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(await tipColor($)).toBe(`ansi256(${TOKENS.frond.ansi})`)
  delete env.FERN_TRUECOLOR
  delete env.TERM_PROGRAM
  env.TERM = 'xterm-direct'
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(await tipColor($)).toBe(TOKENS.frond.hex)
})
