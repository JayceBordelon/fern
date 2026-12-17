// Fern's design tokens: every color the mod draws comes from here, and DESIGN.md names the same ones.
// One green family on Kanso Zen neutrals, and ember kept for failures alone.

// Every token is an exact color, never a theme key, so the person's theme can never recolor Fern. A terminal
// with true color gets the hex. Any other gets `ansi`, a fixed xterm 256 color picked as the nearest one of the
// same hue (within 20 degrees), or the nearest grey for a neutral, so a green stays green in every terminal.
export type Tone = { hex: string; ansi: number }

// The green family.
export const FROND: Tone = { hex: '#7bd88f', ansi: 114 }
export const SPROUT: Tone = { hex: '#b8f2c2', ansi: 157 }
export const MOSS: Tone = { hex: '#2f6b3f', ansi: 65 }
// The tan of a fiddlehead's tip. Only the curled tips of the empty pane's fern are drawn in it.
export const CROZIER: Tone = { hex: '#c8a66b', ansi: 179 }
// The fern as the context window fills: straw, a dry tan duller and darker than the crozier, for leaflets that
// crisp, then ash, a grey with a breath of green left in it, for a fern dried right out. Only the big fern, its
// fallen leaflets and its clippings are drawn in them.
export const STRAW: Tone = { hex: '#a68b62', ansi: 137 }
export const ASH: Tone = { hex: '#8b8f88', ansi: 245 }

// The neutrals, from the Kanso Zen terminal palette.
export const BACKGROUND: Tone = { hex: '#090e13', ansi: 233 }
export const TEXT: Tone = { hex: '#c5c9c7', ansi: 251 }
export const SECONDARY: Tone = { hex: '#a4a7a4', ansi: 248 }
export const DIM: Tone = { hex: '#6f7472', ansi: 243 }
export const LINE: Tone = { hex: '#1f262d', ansi: 235 }

// The buddy: a warm orange, the one color in the garden outside the green family. Only the pod that grows on the
// empty pane's fern and the buddy that pops out of it are drawn in it.
export const BUDDY: Tone = { hex: '#f2924c', ansi: 208 }

// Failures only.
export const EMBER: Tone = { hex: '#e06c75', ansi: 167 }

// The clearing: a moss tint laid under the person's own messages so their turns stand out from Claude's.
// The 256 color palette has no dark green this deep, so without true color it is the nearest grey.
export const CLEARING: Tone = { hex: '#142a20', ansi: 234 }

// The crew: one color for each friend the big gardener works beside, a friend for each running subagent. Eight
// colors far apart from each other, from the green family, from the buddy's orange and from the ember, each at
// least 5.5:1 on the background in true color and in its 256 color. They are the only blue and yellow Fern draws,
// and only on the friends and their tracks in the Agents pane. Named for garden flowers of the same
// color.
export const CHICORY: Tone = { hex: '#56bff5', ansi: 74 }
export const FOXGLOVE: Tone = { hex: '#f59ad0', ansi: 218 }
export const BUTTERCUP: Tone = { hex: '#e8d45a', ansi: 185 }
export const VIOLET: Tone = { hex: '#a582f5', ansi: 141 }
export const DEWDROP: Tone = { hex: '#3fd6c0', ansi: 80 }
export const FUCHSIA: Tone = { hex: '#ea5fd2', ansi: 170 }
export const SNOWDROP: Tone = { hex: '#ece6d6', ansi: 254 }
export const CORNFLOWER: Tone = { hex: '#6f9cf7', ansi: 69 }
// In the order friends take them, so the first few on screen are the furthest apart.
export const CREW: readonly Tone[] = [CHICORY, FOXGLOVE, BUTTERCUP, VIOLET, DEWDROP, FUCHSIA, SNOWDROP, CORNFLOWER]

// The 256 colors a terminal without true color draws, as hex, for checking that a fallback keeps its hue.
const CUBE = [0, 95, 135, 175, 215, 255]
export function ansiHex(index: number) {
  const hex = (n: number) => n.toString(16).padStart(2, '0')
  if (index >= 232) {
    const v = 8 + 10 * (index - 232)
    return `#${hex(v)}${hex(v)}${hex(v)}`
  }
  const n = index - 16
  return `#${hex(CUBE[Math.floor(n / 36)] ?? 0)}${hex(CUBE[Math.floor(n / 6) % 6] ?? 0)}${hex(CUBE[n % 6] ?? 0)}`
}

// Hue in degrees, saturation and value, each 0 to 1, of a `#rrggbb` color.
export function hsv(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number]
  const max = Math.max(r, g, b)
  const span = max - Math.min(r, g, b)
  const hue = span === 0 ? 0 : max === r ? ((g - b) / span) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4
  return { hue: (hue * 60 + 360) % 360, saturation: max === 0 ? 0 : span / max, value: max }
}

// Blue is what Fern never draws: a hue between cyan and violet that is saturated and light enough to read as a
// color. The Kanso Zen neutrals lean a touch cool but are too dark or grey to count.
export function isBlue(hex: string) {
  const { hue, saturation, value } = hsv(hex)
  return hue >= 180 && hue <= 260 && saturation >= 0.25 && value >= 0.25
}

export const TOKENS = { frond: FROND, sprout: SPROUT, moss: MOSS, crozier: CROZIER, straw: STRAW, ash: ASH, buddy: BUDDY, clearing: CLEARING, background: BACKGROUND, text: TEXT, secondary: SECONDARY, dim: DIM, line: LINE, ember: EMBER, chicory: CHICORY, foxglove: FOXGLOVE, buttercup: BUTTERCUP, violet: VIOLET, dewdrop: DEWDROP, fuchsia: FUCHSIA, snowdrop: SNOWDROP, cornflower: CORNFLOWER }

// Tints the theme paints whole surfaces with: a token mixed toward the background, for diffs and message grounds.
// Only the theme uses them. They are listed here, beside the tokens they come from, so one module holds every color.
export const TINTS = {
  mossDeep: '#1c3c29',
  mossDeeper: '#142a20',
  mossDeepest: '#0f1c1a',
  emberDeep: '#4a2a30',
  emberDeeper: '#342127',
  emberDeepest: '#291c22',
}

// The plugin theme in themes/fern.json, as the engine names it once this plugin loads.
export const THEME = 'custom:fern:fern'
const CUSTOM_PREFIX = 'custom:'

export const ELLIPSIS = '…'
export const SEPARATOR = ' · '

// Read at start and again after a reload: whether the terminal draws exact colors, and whether the person asked
// for less motion. `isRead` says whether it has been read yet in this load.
export const display = { isTrueColor: false, isStill: false, isRead: false }

export function paint(tone: Tone) {
  return display.isTrueColor ? tone.hex : `ansi256(${tone.ansi})`
}

// The person's own pick of a custom theme stands, any other is drawn as Fern.
export function themed(theme: unknown) {
  return typeof theme === 'string' && theme.startsWith(CUSTOM_PREFIX) ? theme : THEME
}

// A share as a braille frond that fills left to right, two dot columns a cell, on a moss rachis: the band's context
// bar and a friend's progress. Any fill shows at least one dot, and only a full share fills the last one.
export const BAR_FULL = '⠶'
export const BAR_HALF = '⠖'
export const BAR_TRACK = '⠒'

export function contextBar(percent: number, cells: number) {
  const steps = cells * 2
  const share = Math.min(100, Math.max(0, percent))
  const dots = share >= 100 ? steps : Math.min(steps - 1, Math.max(share > 0 ? 1 : 0, Math.round((share / 100) * steps)))
  const fill = BAR_FULL.repeat(Math.floor(dots / 2)) + (dots % 2 === 1 ? BAR_HALF : '')
  return { fill, track: BAR_TRACK.repeat(cells - cellsOf(fill)) }
}

// The coil: a braille fiddlehead that winds up from one dot to a full cell and unwinds again, one dot per step.
export const SPINNER = ['⠈', '⠘', '⠸', '⢸', '⣸', '⣼', '⣾', '⣿', '⣷', '⣧', '⣇', '⡇', '⠇', '⠃']
// The coil held still, for reduced motion: half wound.
export const STILL_COIL = '⣸'
// The gardener, small: the empty pane's big gardener shrunk to two braille cells, four dots by four. Its sprout
// is the two dots on top, its round head the full row under them, its two low close eyes the gap in the row
// below, and its feet the two dots at the bottom. It marks the pane header, Claude's replies, agent calls and a
// turn waiting on agents, and in a small pane each friend of the crew is drawn just like it.
export const TIP = '⢞⡳'
// A frond fully open: the herb emoji, the one glyph that is two cells wide and brings its own colors. It marks
// the end of a turn and a finished agent's toast. Every place it is drawn reserves two cells, since the terminal
// and the engine both count it as wide.
export const FROND_EMOJI = '🌿'
export const OPEN = FROND_EMOJI
// The glyphs that keep their own colors, so the token colors never reach them.
export const OWN_COLORS: readonly string[] = [FROND_EMOJI]
export const WILT_MARK = '✗'
// A friend's track opens on a mark of where its agent stands: the coil while it works, a dot in its place under
// reduced motion, a check once it is done and the wilt mark, dim, once it failed.
export const DONE_MARK = '✓'
export const STILL_DOT = '•'
// The words of a frond's life, used for every state Fern names.
export const WORDS = { running: 'unfurling', done: 'frond', failed: 'wilted', waiting: 'curled', idle: 'dormant', ended: 'unfurled' }

// The spinner step at a time: every spinner on screen shares it, so one write moves them all.
export function spinStep(now: number, stepMs: number) {
  return Math.floor(now / stepMs) % SPINNER.length
}

export function spinnerGlyph(step: number) {
  return SPINNER[((step % SPINNER.length) + SPINNER.length) % SPINNER.length] ?? ''
}

// Emoji past the basic plane draw two cells wide, everything Fern draws besides counts one.
const WIDE_FROM = 0x1f300
const WIDE_TO = 0x1faff

function cellOf(char: string) {
  const code = char.codePointAt(0) ?? 0
  return code >= WIDE_FROM && code <= WIDE_TO ? 2 : 1
}

export function cellsOf(text: string) {
  return Array.from(text).reduce((sum, char) => sum + cellOf(char), 0)
}

// One row, never wrapped: anything past the width ends in an ellipsis.
export function fit(text: string, width: number) {
  if (cellsOf(text) <= width) return text
  if (width < 1) return ''
  let kept = ''
  for (const char of Array.from(text)) {
    if (cellsOf(kept) + cellOf(char) > width - 1) break
    kept += char
  }
  return kept.trimEnd() + ELLIPSIS
}

const HEADING = /^\s*#+\s/
const LINE_MARK = /^\s*(?:[-*>]|\d+\.)\s+/
const SPACES = /\s+/g

// Markdown to one line: headings say nothing of the step, list and quote marks are noise.
export function oneLine(text: string) {
  return text
    .split('\n')
    .filter(line => !HEADING.test(line))
    .map(line => line.replace(LINE_MARK, '').trim())
    .filter(line => line !== '')
    .join(' ')
    .replace(SPACES, ' ')
}

const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable']

export function family(model: string | undefined) {
  const id = model?.toLowerCase() ?? ''
  return MODEL_FAMILIES.find(one => id.includes(one))
}

// A version is one or two digit parts, so a dated id's eight digit stamp never reads as one.
const VERSION_AFTER = /^-(\d{1,2})(?:-(\d{1,2}))?(?=$|[-@:])/
const VERSION_BEFORE = /(?:^|-)(\d{1,2})(?:-(\d{1,2}))?-$/
const CONTEXT_SUFFIX = /\[[^\]]*\]$/

// The model as people name it, read from its id: `claude-opus-5-5[1m]` is `Opus 5.5`, an alias without a version is `Opus`.
export function modelName(model: string | undefined) {
  const id = (model ?? '').toLowerCase().replace(CONTEXT_SUFFIX, '')
  const name = family(id)
  if (name === undefined) return undefined
  const at = id.indexOf(name)
  const parts = id.slice(at + name.length).match(VERSION_AFTER) ?? id.slice(0, at).match(VERSION_BEFORE)
  const version = parts === null ? '' : ` ${[parts[1], parts[2]].filter(one => one !== undefined).join('.')}`
  return `${name.charAt(0).toUpperCase()}${name.slice(1)}${version}`
}

const MCP_PREFIX = 'mcp__'
const MCP_SEPARATOR = '__'

// A tool as a label: `Read` is read, `mcp__fern__milestones` is milestones.
export function toolWord(tool: string) {
  const name = tool.startsWith(MCP_PREFIX) ? (tool.split(MCP_SEPARATOR).pop() ?? tool) : tool
  return name.toLowerCase()
}

const SECOND_MS = 1000
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const CLOCK_DIGITS = 2

// Fixed width (mm:ss), so whatever follows never shifts as the seconds tick.
export function stopwatch(ms: number) {
  const total = Math.max(0, Math.floor(ms / SECOND_MS))
  const pad = (n: number) => String(n).padStart(CLOCK_DIGITS, '0')
  const hours = Math.floor(total / SECONDS_PER_HOUR)
  const minutes = Math.floor((total % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)
  const clock = `${pad(minutes)}:${pad(total % SECONDS_PER_MINUTE)}`
  return hours > 0 ? `${hours}:${clock}` : clock
}
