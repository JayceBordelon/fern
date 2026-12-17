// The Agents pane drawn as rows of colored text: the header and its rule, then the garden with the crew in it.
// Nothing here calls the engine, so the Claude Code mod and the standalone garden draw the same pane from it.
import type { Badge, Card, Plan } from '../types'
import { badgeRuns } from './badge'
import { DIM, EMBER, FROND, LINE, SECONDARY, SEPARATOR, SPROUT, TEXT, TIP, WORDS, cellsOf, display, fit, paint } from './tokens'
import type { Tone } from './tokens'
import { idlePhrases } from './words'
import { GARDEN, drawCrew, drawGarden, needOf, sceneSize } from './garden'
import type { Art, Garden } from './garden'
import { crewPlan, legendOf, matesOf, posesOf } from './crew'
import type { CrewPlan, Mate } from './crew'

// The body height assumed when a surface does not say, a typical docked pane.
const PANE_ROWS = 30
const HEADER = 'fern'
// The pane's gutter, in cells, either side of the header and its rule.
const GUTTER = 1

// One run of text in one color: a drawn line is a list of these.
export type Segment = { text: string; color?: string }
export type Lines = Segment[][]

// The emoji brings its own colors, so it is drawn with none: `{ text }` alone.
function run(text: string, tone: Tone): Segment {
  return { text, color: paint(tone) }
}

function gap(cells: number): Segment {
  return { text: ' '.repeat(Math.max(0, cells)) }
}

function width(line: readonly Segment[]) {
  return line.reduce((sum, one) => sum + cellsOf(one.text), 0)
}

// A line with `right` set against the right gutter, `left` cut to leave at least one cell between them.
function spread(left: readonly Segment[], right: readonly Segment[], cells: number): Segment[] {
  const room = cells - width(right) - (right.length > 0 ? 1 : 0)
  const kept: Segment[] = []
  let used = 0
  for (const one of left) {
    const text = fit(one.text, room - used)
    if (text === '') break
    kept.push({ ...one, text })
    used += cellsOf(text)
    if (text !== one.text) break
  }
  return [...kept, gap(cells - used - width(right)), ...right]
}

// The header: the small gardener and the name, the badge of the session he stands for when the standalone garden
// names one, and the board in life-stage counts at the right.
function headerOf(board: readonly Card[], cells: number, driver?: Badge): Segment[] {
  const unfurling = board.filter(one => one.outcome === 'running' && one.isWaiting !== true).length
  const curled = board.filter(one => one.outcome === 'running' && one.isWaiting === true).length
  const fronds = board.filter(one => one.outcome === 'done').length
  const wilted = board.filter(one => one.outcome === 'failed').length
  const parts: Segment[][] = [
    ...(unfurling > 0 ? [[run(`${unfurling} ${WORDS.running}`, SECONDARY)]] : []),
    ...(curled > 0 ? [[run(`${curled} ${WORDS.waiting}`, SECONDARY)]] : []),
    ...(fronds > 0 ? [[run(`${fronds} ${WORDS.done}`, SPROUT)]] : []),
    ...(wilted > 0 ? [[run(`${wilted} ${WORDS.failed}`, EMBER)]] : []),
  ]
  const tally = parts.length === 0 ? [run(WORDS.idle, DIM)] : parts.flatMap((part, i) => (i === 0 ? part : [run(SEPARATOR, SECONDARY), ...part]))
  const left = [gap(GUTTER), run(TIP, FROND), gap(1), run(HEADER, TEXT)]
  if (driver === undefined) return spread(left, tally, cells - GUTTER)
  const room = cells - GUTTER - width(left) - 2 - width(tally) - 1
  const badge = room < 2 ? [] : [gap(2), ...segments([badgeRuns(driver, FROND, room)])[0]!]
  return spread([...left, ...badge], tally, cells - GUTTER)
}

function ruleOf(cells: number): Segment[] {
  return [gap(GUTTER), run(RULE_CELL.repeat(Math.max(0, cells - 2 * GUTTER)), LINE)]
}

const RULE_CELL = '─'

// The rows the pane gives its body after the header and its rule.
const HEADER_ROWS = 2

// The garden scene a pane body holds with no friends in it: every row under the header and every column, or none
// when it is too small and the caption stands alone.
export function sceneFor(cells: number, height: number) {
  return sceneSize(cells, Math.max(1, height - HEADER_ROWS))
}

function segments(art: Art): Lines {
  return art.map(row => row.map(([text, tone]): Segment => (tone === undefined ? { text } : run(text, tone))))
}

// `text` alone in the middle of the body, for a pane too small for any garden.
function alone(text: string, cells: number, height: number, tone: Tone): Lines {
  const room = Math.max(1, height - HEADER_ROWS)
  const shown = fit(text, cells - 2 * GUTTER)
  const top = Math.max(0, Math.floor((room - 1) / 2))
  return [...Array.from({ length: top }, (): Segment[] => []), [gap(Math.floor((cells - cellsOf(shown)) / 2)), run(shown, tone)]]
}

// Nothing running: the gardener tends its fern in a scene that fills the body, the idle phrase on its bottom row
// under the soil. Too small for the scene, the phrase stands alone in the middle, so the header is never cut.
export function emptyRows(cells: number, height: number, garden: Garden = GARDEN): Lines {
  const size = sceneFor(cells, height)
  const caption = fit(idlePhrases().caption, cells - 2 * GUTTER)
  if (size !== undefined) return segments(drawGarden(garden, size, caption))
  return alone(caption, cells, height, DIM)
}

// The scene with a crew in it: the lines of words on top, the big gardener's garden under them and where each
// friend works in it, for these friends in this body.
export function crewFor(cells: number, height: number, mates: readonly Mate[]): CrewPlan {
  return crewPlan(cells, Math.max(1, height - HEADER_ROWS), mates.map(one => one.color), mates.some(one => one.badge !== undefined) ? 2 : 1)
}

// Agents running: a line of words for the friends, then the big gardener's garden with a friend for each agent
// helping him grow his fern. Too small for any of it, the count of friends stands alone.
export function crewRows(plan: CrewPlan, mates: readonly Mate[], now: number, garden: Garden = GARDEN, isStill = display.isStill): Lines {
  const height = plan.rows + HEADER_ROWS
  if (plan.main === undefined) return alone(`+${mates.length}`, plan.cells, height, DIM)
  const poses = posesOf(plan, mates, now, isStill, needOf(garden))
  return segments([...legendOf(plan, mates, now, isStill), ...drawCrew(garden, { plan, mates, poses })])
}

// The whole pane: the header and its rule, then the garden, with the crew in it while agents run.
// Every row is drawn whole from the first frame: nothing enters, fades or eases.
export function paneLines(board: readonly Card[], planned: Readonly<Record<string, Plan>>, cells: number, now: number, height = PANE_ROWS, garden: Garden = GARDEN, isStill = display.isStill, driver?: Badge): Lines {
  const out: Lines = [headerOf(board, cells, driver), ruleOf(cells)]
  const mates = matesOf(board, planned, now, cells)
  if (mates.length === 0) return [...out, ...emptyRows(cells, height, garden)]
  return [...out, ...crewRows(crewFor(cells, height, mates), mates, now, garden, isStill)]
}
