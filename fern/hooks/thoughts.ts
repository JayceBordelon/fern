// What each friend is thinking: the tool call its agent is making, said short and plain in a thought bubble over its
// head, held long enough to read, and a calm word while no tool runs.
// Everything here is plain words and layout with no engine calls, so a test can say any call and place any crowd.
import { ELLIPSIS, cellsOf, fit, oneLine } from './tokens'

// A bubble's words at their longest.
export const THOUGHT_MAX = 20
// A target inside the words (a pattern, a skill) at its longest.
const TARGET_MAX = 12
// Each call stays up at least this long, so a burst of quick calls is read one at a time, not as a flicker.
export const THOUGHT_DWELL_MS = 1500
// The word while no tool runs and the agent has no milestone to name.
export const THINKING = 'thinking…'
// Calls kept for each agent: enough for a burst within one dwell.
export const CALLS_KEPT = 8

// One tool call as a friend thinks it: its words, when it started, and when it ended once it has.
export type Call = { text: string; at: number; endAt?: number }

const MCP_PREFIX = 'mcp__'
const MCP_SEPARATOR = '__'
// The words that run before a command and say nothing of it, and the ones that only move where it runs.
const PREFIXES = new Set(['sudo', 'env', 'time', 'exec', 'nohup', 'command', 'caffeinate', 'timeout'])
const MOVES = new Set(['cd', 'pushd', 'popd', 'export', 'source', '.', 'set', 'unset'])
// Tools whose second word is a subcommand worth saying (`git commit`), never an argument.
const SUBCOMMANDS = new Set(['git', 'gh', 'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'cargo', 'go', 'uv', 'docker', 'kubectl', 'make', 'claude', 'brew', 'pip', 'deno', 'vercel'])
const TEST_WORDS = new Set(['test', 'tests', 'pytest', 'jest', 'vitest', 'rspec', 'spec'])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const PROGRAM = /^[A-Za-z0-9][\w.+-]{0,19}$/
const SUBCOMMAND = /^[a-z][a-z0-9:-]{0,13}$/
const SEGMENTS = /&&|\|\||;|\||\n/
// What a key or token looks like: a known prefix, or a long run of letters and digits mixed.
const KEY_PREFIX = /(sk-|ghp_|gho_|ghs_|github_pat_|xox[abprs]-|AKIA|AIza|eyJ)/
const LONG_RUN = /[A-Za-z0-9_+/=]{20,}/g

function said(verb: string, target: string) {
  return target === '' || isSecret(target) ? verb : `${verb} ${target}`
}

export function isSecret(text: string) {
  if (KEY_PREFIX.test(text)) return true
  return (text.match(LONG_RUN) ?? []).some(run => /\d/.test(run) && /[A-Za-z]/.test(run))
}

// A path's last part: `fern/hooks/garden.ts` is garden.ts.
function base(path: string) {
  return path.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? ''
}

function short(text: string) {
  return fit(oneLine(text), TARGET_MAX)
}

// A command as its first word, or its tool and subcommand, or `Run tests`. Never its arguments, so nothing it
// carries (a token, a password, a long script) is ever shown.
export function commandText(command: string) {
  for (const segment of command.split(SEGMENTS)) {
    const words = segment.trim().split(/\s+/).filter(word => word !== '')
    while (words.length > 0 && (ASSIGNMENT.test(words[0]!) || PREFIXES.has(words[0]!))) words.shift()
    const first = words[0]
    if (first === undefined || MOVES.has(first)) continue
    const program = base(first.replace(/^["']|["']$/g, ''))
    if (!PROGRAM.test(program) || isSecret(program)) return 'Run a command'
    if ([program, ...words.slice(1, 4)].some(word => TEST_WORDS.has(word))) return 'Run tests'
    const sub = words[1]
    if (SUBCOMMANDS.has(program) && sub !== undefined && SUBCOMMAND.test(sub)) return `${program} ${sub}`
    return `Run ${program}`
  }
  return 'Run a command'
}

// A page as the site it is on, never its path or query: `https://developer.schwab.com/docs/x?token=y` is
// `Fetch schwab docs`.
export function fetchText(url: string) {
  const host = url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#:]+)/i)?.[1]?.toLowerCase()
  if (host === undefined) return 'Fetch a page'
  const labels = host.split('.').filter(one => one !== '' && one !== 'www')
  const name = labels.length >= 2 ? labels[labels.length - 2]! : (labels[0] ?? '')
  const isDocs = /(^|\.)(docs?|developers?)\./.test(host) || /^[^?#]*\/(docs?|reference|api)(\/|$|[?#])/i.test(url.replace(/^[^:]+:\/\/[^/]*/, ''))
  return said('Fetch', fit(name, TARGET_MAX) + (isDocs ? ' docs' : ''))
}

// One tool call as a friend thinks it: a verb and a target (a file's name, a short pattern, a command's first word),
// never longer than THOUGHT_MAX.
export function callText(tool: string, input: Readonly<Record<string, unknown>>) {
  const field = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }
  const words = (() => {
    switch (tool) {
      case 'Read':
      case 'NotebookRead':
        return said('Read', base(field('file_path', 'notebook_path', 'path')))
      case 'Write':
        return said('Write', base(field('file_path', 'path')))
      case 'Edit':
      case 'MultiEdit':
      case 'NotebookEdit':
        return said('Edit', base(field('file_path', 'notebook_path', 'path')))
      case 'Grep':
        return said('grep', short(field('pattern')))
      case 'Glob':
        return said('Find', short(base(field('pattern'))))
      case 'Bash':
      case 'PowerShell':
        return commandText(field('command'))
      case 'WebFetch':
        return fetchText(field('url'))
      case 'WebSearch':
        return 'Search the web'
      case 'Agent':
      case 'Task':
        return 'Ask a helper'
      case 'TodoWrite':
        return 'Update todos'
      case 'Skill':
        return said('Load', short(field('skill')))
      case 'ToolSearch':
        return 'Find tools'
      case 'LSP':
        return 'Check code'
      default: {
        const name = tool.startsWith(MCP_PREFIX) ? (tool.split(MCP_SEPARATOR).pop() ?? tool) : tool
        return name.replace(/[_-]+/g, ' ').trim().toLowerCase() || 'Use a tool'
      }
    }
  })()
  return fit(words, THOUGHT_MAX)
}

// The call a friend shows at `now`, or none while it thinks. A newer call waits for the one shown to have been up
// THOUGHT_DWELL_MS, and a burst skips to its newest. One that has ended stays its dwell out, then gives way to a
// call still running, else to thinking.
export function thoughtAt(calls: readonly Call[], now: number): Call | undefined {
  let shown: Call | undefined
  let since = -Infinity
  let pending: Call | undefined
  const show = (call: Call, at: number) => {
    shown = call
    since = at
    pending = undefined
  }
  for (const call of calls) {
    if (call.at > now) break
    if (pending !== undefined && since + THOUGHT_DWELL_MS <= call.at) show(pending, since + THOUGHT_DWELL_MS)
    if (shown === undefined || call.at >= since + THOUGHT_DWELL_MS) show(call, call.at)
    else pending = call
  }
  if (pending !== undefined) {
    if (since + THOUGHT_DWELL_MS > now) return shown
    show(pending, since + THOUGHT_DWELL_MS)
  }
  const call: Call | undefined = shown
  if (call === undefined) return undefined
  const isOver = call.endAt !== undefined && call.endAt <= now && since + THOUGHT_DWELL_MS <= now
  if (!isOver) return call
  return calls.filter(one => one.at <= now && (one.endAt === undefined || one.endAt > now)).at(-1)
}

// A thought bubble in cells: a scalloped braille cloud around the words, two rows of puffs and a row between them
// with a round cap at each end. `top` and `bottom` arc out from the words, a puff every few cells.
export function cloudOf(text: string) {
  const inside = cellsOf(text) + 2
  const puffs = Math.max(1, Math.round(inside / 4))
  const spans = Array.from({ length: puffs }, (_, i) => Math.floor((inside * (i + 1)) / puffs) - Math.floor((inside * i) / puffs))
  const arc = (open: string, run: string, close: string) => spans.map(span => (span < 2 ? run.repeat(span) : open + run.repeat(span - 2) + close)).join('')
  return {
    top: `⢀${arc('⡠', '⠤', '⢄')}⡀`,
    middle: `⢎ ${text} ⡱`,
    bottom: `⠈${arc('⠑', '⠒', '⠊')}⠁`,
  }
}

// The trail of rounds from the head up to the cloud, smallest first: a dot just over the head, then larger.
export const ROUNDS = ['⠂', '⠆', '⠶'] as const
// A bubble sits in one of two bands: right over the head, its trail two rows, or a cloud higher, its trail five
// rows with a round on every other one, so neighbours too close for side by side bubbles take turns in height.
export const BANDS = 2
const CLOUD_ROWS = 3
const TRAIL_ROWS = 2
// How far aslant a trail may lean, in cells, in each band.
const LEAN = [1, 3] as const

// A friend asking for a bubble: the cell over the middle of its head, the top row of it and anything it carries,
// its words and the fewest of them that still say something (a tool's verb alone does, a milestone needs two), and
// how recently it was busy, the most recent placed first.
export type Asker = { col: number; top: number; text: string; least: number; activeAt: number }
// A box of cells, both ends included.
export type Box = { left: number; right: number; top: number; bottom: number }
// A cell of a trail, with the round drawn in it, or none on a row the trail only passes through.
export type Round = { col: number; row: number; glyph?: string }
// A placed bubble: whose it is, its band, its cloud's left cell and words row, its words as fitted, and its trail
// from the head up.
export type Bubble = { index: number; band: number; left: number; row: number; text: string; trail: Round[] }

export function boxOf(bubble: Bubble): Box {
  return { left: bubble.left, right: bubble.left + cellsOf(bubble.text) + 3, top: bubble.row - 1, bottom: bubble.row + 1 }
}

function cellBox(p: Round): Box {
  return { left: p.col, right: p.col, top: p.row, bottom: p.row }
}

// A bubble's words from whole to shortest: dropping a word at a time from the end, an ellipsis in its place, down
// to the first `least` words, so words are never cut through.
export function shortenings(text: string, least = 1) {
  const words = text.split(' ')
  const forms = [fit(text, THOUGHT_MAX), ...Array.from({ length: Math.max(0, words.length - least) }, (_, k) => `${words.slice(0, words.length - 1 - k).join(' ')}${ELLIPSIS}`)]
  return [...new Set(forms)].filter(form => cellsOf(form) <= THOUGHT_MAX)
}

function meets(a: Box, b: Box, gap = 0) {
  return a.left <= b.right + gap && b.left <= a.right + gap && a.top <= b.bottom && b.top <= a.bottom
}

// The trail from just over the head at `col` up to the cloud's bottom over `anchor`: a cell a row, leaning evenly,
// the rounds growing from the head up.
function trailOf(col: number, top: number, anchor: number, band: number): Round[] {
  const length = TRAIL_ROWS + CLOUD_ROWS * band
  return Array.from({ length }, (_, k): Round => {
    const at = { col: Math.round(col + ((anchor - col) * k) / Math.max(1, length - 1)), row: top - 1 - k }
    if (length === TRAIL_ROWS) return { ...at, glyph: k === 0 ? ROUNDS[0] : ROUNDS[2] }
    return k % 2 === 0 ? { ...at, glyph: ROUNDS[Math.min(ROUNDS.length - 1, k / 2)] } : at
  })
}

// Bubbles for as many askers as fit in a scene `cells` across, each over its own head, its trail straight up or
// leaning a little, a cell apart from every other bubble and trail and clear of `blocked`. Neighbours take turns in
// height, left to right, and a low bubble keeps clear of the path a high one's trail will take. The most recently
// busy go first. Laid out twice, once keeping words whole by moving a bubble to the other band and once by shortening
// them a word at a time in its own, and the layout that shows more friends, then the busiest, then more words, wins.
export function placeBubbles(cells: number, askers: readonly Asker[], blocked: readonly Box[]): Bubble[] {
  const key = JSON.stringify([cells, askers, blocked])
  if (last?.key === key) return last.bubbles
  const order = byPriority(askers).map(({ index }) => index)
  // More friends first, then the busiest ones, then more words.
  const score = (one: Bubble[]) => {
    const shown = new Set(one.map(bubble => bubble.index))
    return [one.length, ...order.map(index => (shown.has(index) ? 1 : 0)), one.reduce((sum, bubble) => sum + cellsOf(bubble.text), 0)]
  }
  const better = (a: number[], b: number[]) => {
    const k = a.findIndex((value, i) => value !== b[i])
    return k !== -1 && a[k]! > b[k]!
  }
  const bubbles = [lay(cells, askers, blocked, true), lay(cells, askers, blocked, false)].reduce((best, one) => (better(score(one), score(best)) ? one : best))
  last = { key, bubbles }
  return bubbles
}

// The last layout, kept since one frame of the crew mostly asks the same as the one before.
let last: { key: string; bubbles: Bubble[] } | undefined

// The askers, the most recently busy first.
function byPriority(askers: readonly Asker[]) {
  return askers.map((asker, index) => ({ asker, index })).sort((a, b) => b.asker.activeAt - a.asker.activeAt || a.index - b.index)
}

function lay(cells: number, askers: readonly Asker[], blocked: readonly Box[], isWordsFirst: boolean): Bubble[] {
  const placed: Bubble[] = []
  const taken: Box[] = []
  const byCol = askers.map((asker, index) => ({ asker, index })).sort((a, b) => a.asker.col - b.asker.col || a.index - b.index)
  const prefers = new Map(byCol.map(({ index }, rank) => [index, askers.length === 1 ? 0 : rank % BANDS]))
  // The straight path each high bubble's trail will take until it is placed.
  const paths = new Map(byCol.filter(({ index }) => prefers.get(index) === 1).map(({ asker, index }) => [index, trailOf(asker.col, asker.top, asker.col, 1).map(cellBox)]))
  for (const { asker, index } of byPriority(askers)) {
    paths.delete(index)
    if (asker.col < 0 || asker.col >= cells) continue
    const bands = prefers.get(index) === 1 ? [1, 0] : [0, 1]
    const forms = shortenings(asker.text, asker.least)
    const tries = isWordsFirst ? forms.flatMap(text => bands.map(band => ({ text, band }))) : bands.flatMap(band => forms.map(text => ({ text, band })))
    // Clear of the paths still to come if it can be, else over them: a busier friend never gives way to a quieter one.
    let found: Bubble | undefined
    for (const kept of [[...blocked, ...[...paths.values()].flat()], blocked]) {
      const fits = (box: Box) => !taken.some(one => meets(box, one, 1)) && !kept.some(one => meets(box, one))
      found = tries.reduce<Bubble | undefined>((done, { text, band }) => done ?? fitted(cells, asker, index, text, band, fits), undefined)
      if (found !== undefined) break
    }
    if (found === undefined) continue
    placed.push(found)
    taken.push(boxOf(found), ...found.trail.map(cellBox))
  }
  return placed.sort((a, b) => a.index - b.index)
}

// The bubble for `text` in `band` nearest centred over the asker's head that fits, if any.
function fitted(cells: number, asker: Asker, index: number, text: string, band: number, fits: (box: Box) => boolean): Bubble | undefined {
  const width = cellsOf(text) + 4
  const row = asker.top - TRAIL_ROWS - CLOUD_ROWS * band - 2
  if (width > cells || row - 1 < 0) return undefined
  const lean = LEAN[band]!
  const ideal = asker.col - Math.floor(width / 2)
  const lefts = Array.from({ length: width + 2 * lean }, (_, k) => asker.col - width + 1 - lean + k)
    .filter(left => left >= 0 && left + width <= cells)
    .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal) || a - b)
  for (const left of lefts) {
    if (!fits({ left, right: left + width - 1, top: row - 1, bottom: row + 1 })) continue
    // The trail leans only as far as it must: straight up first, then a cell aside at a time.
    const anchors = Array.from({ length: 2 * lean + 1 }, (_, k) => asker.col - lean + k)
      .filter(anchor => anchor >= left + 1 && anchor <= left + width - 2)
      .sort((a, b) => Math.abs(a - asker.col) - Math.abs(b - asker.col) || a - b)
    for (const anchor of anchors) {
      const bubble: Bubble = { index, band, left, row, text, trail: trailOf(asker.col, asker.top, anchor, band) }
      if (fits(boxOf(bubble)) && bubble.trail.map(cellBox).every(fits)) return bubble
    }
  }
  return undefined
}
