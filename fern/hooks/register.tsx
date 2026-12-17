import { atom, read, update } from 'claude-code'
import type { AgentInfo, AgentStatus, EngineInterface, Register, Timer } from 'claude-code'

import type { Card, Outcome, Plan } from '../types'
import { CROZIER, DIM, EMBER, FROND, FROND_MARK, LINE, MOSS, OPEN, BARE_STEM, SECONDARY, SEPARATOR, SPROUT, braille, STILL_COIL, TEXT, TIP, WILT_MARK, WORDS, cellsOf, display, family, fit, modelName, oneLine, paint, spinnerGlyph, spinStep, stopwatch, tipAt, toolWord } from './tokens'
import type { Tone } from './tokens'
import { noteRoot, registerSurfaces, relative } from './surfaces'
import { ensureDisplay, readDisplay } from './display'
import { draw, idlePhrases, restIdle, seedVoice } from './words'
import { FRAME_MS, GARDEN, act, drawGarden, sceneSize, seeded } from './garden'
import type { Garden, Shot, Size } from './garden'

// The one timer's period: the braille spinner's step. Ten steps make one full turn a second, the pace terminal
// spinners have always used. Each step changes one glyph, so there is nothing to smooth and nothing to lag behind.
export const SPIN_MS = 100
// The agent list is read this often while the timer runs, and the clocks move once a second.
const POLL_MS = 500
const SECOND_MS = 1000
// How long a finished agent stays in the pane.
const LINGER_MS = 3 * 60_000

const PANE_ID = 'agents-pane'
const PANE_TITLE = 'Agents'
// Body columns asked for while docked: the engine holds it between 24 and 45% of the terminal.
const PANE_COLUMNS = 44
// The body height assumed when a surface does not say, a typical docked pane.
const PANE_ROWS = 30
// Paint nothing under the pane, so the terminal's own background shows through.
const PANE_BACKGROUND = 'transparent'

// Not a built-in: /agents is one, and the engine refuses those.
const COMMAND = 'agents-pane'
const COMMAND_DESCRIPTION = 'Show the Agents pane'
const BUILTIN = 'builtin'
const SHOWN_TEXT = 'Agents pane shown'
const NOT_REGISTERED = `fern: /${COMMAND} not registered: `
const TAKEN = 'a built-in command has that name'
const HEADER = 'fern'
const UNFURLED_IN = 'unfurled in'
const WILTED_AFTER = 'wilted after'
const ALL_REACHED = 'all reached'

// The tree under a running agent: a stem for each detail row and a corner for the last.
export const STEM = '│'
export const CORNER = '└'
// The milestone bar is a frond unfurling left to right, drawn in braille over two rows: the rachis runs along
// the lower row level with the tip, pinnae angle up and down off it toward the tip, alternating sides, longest at the
// base and shortest by the tip. The small gardener leads at the tip, the bare rachis waits ahead, and the last
// milestone opens the tip. Braille never reaches past its own cell, so the frond's rows never join the tree beside it.
export const FROND_BAR = { start: BARE_STEM, tip: TIP, stem: BARE_STEM, open: OPEN }
// The frond's shape, in braille dots: the rachis row, the gap between pinnae and the longest pinna.
export const FROND_SHAPE = { rachis: 5, spacing: 3, longest: 3 }

// The grid, in cells: gutter, the mark (two cells, since the finished mark is a wide emoji) and a space, then
// text out to the right gutter. A one cell mark gets two spaces, so every name starts in the same column.
export const GRID = { gutter: 1, mark: 3, gap: 2 }

// A full pane. Two lanes open only where each keeps a mark, an 11 cell type and a clock on its head row.
const LANE_MIN = 22
// A one row agent's frond with its count, and the least task worth drawing beside it.
const COMPACT_FROND = 10
const TASK_MIN = 6
export const CUE_UP = '↑'
export const CUE_DOWN = '↓'

// The milestones tool, served by this mod and offered to every agent.
const TOOL_NAME = 'milestones'
const TOOL_ID = 'mcp__fern__milestones'
const SET = 'set'
const DONE = 'done'
const MAX_MILESTONES = 12
const TOOL_DESCRIPTION = [
  'Report progress as milestones so the person can watch a progress bar fill.',
  `Call it with action "${SET}" and "milestones", the short names of M1 to Mn in order, before starting work.`,
  `Call it with action "${DONE}" and "milestone", a number from 1 or a name, each time one is reached.`,
  `A "${SET}" call starts the plan over. From the main conversation, name the subagent with "agent" (its id or its description).`,
].join(' ')
const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: [SET, DONE] },
    milestones: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_MILESTONES },
    milestone: { type: ['integer', 'string'], description: 'A milestone number from 1, or its name' },
    agent: { type: 'string', description: 'The subagent to report for, from the main conversation only' },
  },
  required: ['action'],
}
const NUDGE = [
  '',
  'Progress milestones:',
  `Before you start, call ${TOOL_ID} with action "${SET}" and 3 to 7 short milestone names that cover this task from start to finish (M1 to Mn). If this brief already lists milestones, use those.`,
  `Mark each milestone done the moment you reach it, by calling ${TOOL_ID} with action "${DONE}" and its number. Never save them for the end: the person watches the bar fill as you go.`,
].join('\n')

// Tool calls an agent with an open plan may make without a milestones call before it is reminded.
export const PROGRESS_CHECK_AFTER_CALLS = 8
const PROGRESS_CHECK = `Progress check: if you have finished any milestones, call ${TOOL_ID} with action "${DONE}" now.`

const MILESTONE_MARK = 'M'

const ACTIVE: readonly AgentStatus[] = ['pending', 'running', 'waiting']
const WAITING: readonly AgentStatus[] = ['pending', 'waiting']
const FAILED: readonly AgentStatus[] = ['failed', 'killed']
// A call's own words for itself come first, then the argument that says the most.
const SUMMARY_FIELD = 'description'
const STEP_FIELDS = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt']

// The clock second, for the band's and the prompt spinner's clocks.
const frame = atom({ plugin: 'fern', key: 'frame' } as const, 0)
// The spinner step, for the prompt spinner while a turn runs and for a running agent's row in the transcript.
const spin = atom({ plugin: 'fern', key: 'spin' } as const, 0)
const startedAt = atom({ plugin: 'fern', key: 'startedAt' } as const, null)
// Change the tag when Card's fields change: it declines what an older version stored.
const cards = atom({ plugin: 'fern', key: 'cards' } as const, [], { shape: 'cards-4' })
// The spinner step, written only while an agent runs, so a still pane is never redrawn.
const paneFrame = atom({ plugin: 'fern', key: 'paneFrame' } as const, 0)
const plans = atom({ plugin: 'fern', key: 'plans' } as const, {}, { shape: 'plans-1' })
// The main loop's model by name and version, for the reply headers and the band.
const mainModel = atom({ plugin: 'fern', key: 'mainModel' } as const, null)
// How full the context window is, a whole percentage, null before the first response reports it.
const context = atom({ plugin: 'fern', key: 'context' } as const, null)
// The session's folder name, for the band.
const place = atom({ plugin: 'fern', key: 'place' } as const, null)
// The gardener's frame, written only when the empty pane's scene changes, so the pane redraws just then.
const gardenFrame = atom({ plugin: 'fern', key: 'gardenFrame' } as const, 0)

type $ = EngineInterface

function outcomeOf(status: AgentStatus): Outcome {
  if (ACTIVE.includes(status)) return 'running'
  return FAILED.includes(status) ? 'failed' : 'done'
}

// A tool call as a step: its own summary when it gives one, else the tool and its argument, as the transcript names them.
function stepOf(call: Readonly<Record<string, unknown>>, tool: string) {
  const summary = call[SUMMARY_FIELD]
  if (typeof summary === 'string' && summary.trim() !== '') return oneLine(summary)
  const field = STEP_FIELDS.find(name => typeof call[name] === 'string' && call[name] !== '')
  return field === undefined ? toolWord(tool) : `${toolWord(tool)} ${relative(oneLine(String(call[field])))}`
}

// The milestone being worked on: the first one not reached, numbered from 1.
function current(plan: Plan) {
  const index = plan.reached.indexOf(false)
  return index === -1 ? undefined : { number: index + 1, name: plan.names[index] }
}

function milestoneLine(plan: Plan) {
  const now = current(plan)
  const total = plan.names.length
  return now === undefined
    ? `${MILESTONE_MARK}${total}/${total}${SEPARATOR}${ALL_REACHED}`
    : `${MILESTONE_MARK}${now.number}/${total}${SEPARATOR}${now.name}`
}

// The cells each part gets at a pane width.
export function layout(width: number) {
  const textStart = GRID.gutter + GRID.mark
  return { ...GRID, textStart, inner: Math.max(1, width - textStart - GRID.gutter) }
}

// The frond bar in exactly `cells` cells across two rows. The lower row is `⠒⠚⢖⠚@⠒⠒⠒ 2/4`, the stem start,
// the frond, the tip and the bare rachis, then the count. The upper row holds the pinnae that rise, over the frond.
// It is drawn grown to `drawn` milestones, which lags `reached` a moment while the curl ahead unrolls.
export function frondBar(reached: number, total: number, cells: number, drawn = reached) {
  const count = ` ${reached}/${total}`
  const inside = Math.max(2, cells - FROND_BAR.start.length - count.length)
  const isOpen = total > 0 && drawn >= total
  const grown = isOpen ? inside - cellsOf(FROND_BAR.open) : total === 0 ? 0 : Math.round((drawn / total) * (inside - cellsOf(FROND_BAR.tip)))
  const width = grown * 2
  const dots = new Set<string>()
  for (let x = 0; x < width; x++) dots.add(`${x},${FROND_SHAPE.rachis}`)
  for (let i = 0, base = 0; base < width - 1; i++, base += FROND_SHAPE.spacing) {
    // Pinnae shorten from the base to the tip, and alternate above and below the rachis.
    const length = 1 + Math.round((FROND_SHAPE.longest - 1) * (1 - base / width))
    const side = i % 2 === 0 ? -1 : 1
    for (let k = 1; k <= length && base + k < width; k++) dots.add(`${base + k},${FROND_SHAPE.rachis + side * k}`)
  }
  return {
    start: FROND_BAR.start,
    above: braille(dots, grown, 0),
    frond: braille(dots, grown, 1),
    tip: isOpen ? FROND_BAR.open : FROND_BAR.tip,
    isOpen,
    stem: FROND_BAR.stem.repeat(Math.max(0, inside - grown - cellsOf(isOpen ? FROND_BAR.open : FROND_BAR.tip))),
    count,
  }
}

// Module state: a hot reload starts a fresh environment, and its timers stop with the old one.
// The one timer: the spinner's steps while anything runs, or a single wake-up for when a finished card expires.
let timer: Timer | undefined
let isTicking = false
let lastSecond = -1
let lastPoll = 0
let syncing: Promise<void> | undefined
let isStale = false
// Learned from what the terminal draws: whether a pane opened unasked docks as a sidebar.
let docks: boolean | undefined
// On the pane's last rung: how many running agents its window has scrolled past, and how many it may.
let scrolledPast = 0
let scrollReach = 0
// Each agent's latest step, from its tool calls and its progress summaries.
const steps = new Map<string, string>()
const summaries = new Map<string, string>()
// Tool calls each agent made since its last milestones call.
const callsSinceReport = new Map<string, number>()
// The gardener: its scene now, the frames still to play, and its own slow timer. It runs only while the empty pane
// is shown with motion allowed, and stops the moment an agent starts.
let garden = GARDEN
let shots: Shot[] = []
let gardenTimer: Timer | undefined
let isTending = false
// Counts wakes and rests, so a frame that was already on its way when the gardener rested never plays.
let gardenRun = 0
let scene: Size | undefined
// The scene the frames still to play were planned for: a resized pane plans afresh.
let plannedFor = ''
let random = seeded(0)

// A changed progress summary is the newest step, as a tool call is.
function noteSummaries(listed: readonly AgentInfo[]) {
  for (const info of listed) {
    const summary = oneLine(info.label)
    if (summary === '' || summary === oneLine(info.description)) continue
    if (summaries.get(info.id) === summary) continue
    summaries.set(info.id, summary)
    steps.set(info.id, summary)
  }
}

// A subagent with no model of its own runs on the main loop's. Any other agent without one is left blank.
function inheritsModel(info: AgentInfo) {
  return info.model === undefined && info.kind === 'local_agent'
}


// Folds the engine's list into the cards: a finished agent keeps the time it was first
// seen finished, stays after the engine drops it, and leaves LINGER_MS later.
function merge(before: readonly Card[], listed: readonly AgentInfo[], now: number, mainId?: string) {
  const prior = new Map(before.map(one => [one.id, one]))
  const seen = new Set(listed.map(one => one.id))
  const fresh = listed.map((info): Card => {
    const outcome = outcomeOf(info.status)
    return {
      id: info.id,
      description: oneLine(info.description),
      type: oneLine(info.type),
      model: family(inheritsModel(info) ? mainId : info.model),
      startTime: info.startTime,
      // The stored card keeps the step across a reload, which empties the module's map.
      step: steps.get(info.id) ?? prior.get(info.id)?.step ?? '',
      outcome,
      ...(WAITING.includes(info.status) ? { isWaiting: true } : {}),
      mood: moodOf(prior.get(info.id), outcome),
      finishedAt: outcome === 'running' ? undefined : (prior.get(info.id)?.finishedAt ?? now),
    }
  })
  const dropped = before
    .filter(one => !seen.has(one.id))
    .map(one => (one.outcome === 'running' ? { ...one, outcome: 'done' as const, isWaiting: undefined, mood: moodOf(one, 'done'), finishedAt: now } : one))
  return [...fresh, ...dropped].filter(one => one.finishedAt === undefined || now - one.finishedAt < LINGER_MS)
}

// An agent's word: kept while its outcome holds, drawn anew from the matching set when it changes.
function moodOf(prior: Card | undefined, outcome: Outcome) {
  if (prior?.mood !== undefined && prior.outcome === outcome) return prior.mood
  return draw(outcome === 'running' ? 'agent' : outcome === 'done' ? 'done' : 'failed')
}

function forget(board: readonly Card[]) {
  const kept = new Set(board.map(one => one.id))
  for (const id of [...steps.keys(), ...summaries.keys(), ...callsSinceReport.keys()]) {
    if (kept.has(id)) continue
    steps.delete(id)
    summaries.delete(id)
    callsSinceReport.delete(id)
  }
}

// A plan outlives a reload in state, and leaves with its agent's card.
async function forgetPlans($: $, board: readonly Card[]) {
  const kept = new Set(board.map(one => one.id))
  const all = await read($, plans)
  const stale = Object.keys(all).filter(id => !kept.has(id))
  if (stale.length === 0) return
  await update($, plans, before => Object.fromEntries(Object.entries(before).filter(([id]) => kept.has(id))))
}


function stopTicking() {
  timer?.cancel()
  timer = undefined
  isTicking = false
}

function startTicking($: $) {
  if (isTicking) return
  timer?.cancel()
  isTicking = true
  timer = $.clock.after(0, () => void tick($))
}

// One step: the coil moves for the pane (only while an agent runs) and for the prompt and the transcript's
// agent rows (while a turn or an agent runs), the clocks once a second, and the polling. Each write is one glyph changing, and nothing is written while still.
async function tick($: $) {
  timer = undefined
  if (!isTicking) return
  const [board, now, since] = await Promise.all([read($, cards), $.clock.now(), read($, startedAt)])
  const isTurn = since !== null
  const isRunning = board.some(one => one.outcome === 'running' && one.isWaiting !== true)
  const step = spinStep(now, SPIN_MS)
  if (!display.isStill) {
    if (isRunning) void update($, paneFrame, () => step)
    if (isTurn || isRunning) void update($, spin, () => step)
  }
  const second = Math.floor(now / SECOND_MS)
  if (isTurn && second !== lastSecond) {
    lastSecond = second
    void update($, frame, () => second)
  }
  if (now - lastPoll >= POLL_MS) {
    lastPoll = now
    void sync($)
  }
  const isAgentUp = board.some(one => one.outcome === 'running')
  if (!isAgentUp && !isTurn) {
    isTicking = false
    return void sync($)
  }
  if (!isTicking) return
  // A still display has no spinner, so it wakes only for the clocks and the polling.
  const wait = display.isStill ? Math.min(POLL_MS, SECOND_MS - (now % SECOND_MS)) : SPIN_MS - (now % SPIN_MS)
  timer = $.clock.after(wait, () => void tick($))
}

// Nothing runs: one wake-up for when the next finished card expires.
function sweepLater($: $, board: readonly Card[], now: number) {
  stopTicking()
  if (board.length === 0) return
  const nextExpiry = Math.min(...board.map(one => (one.finishedAt ?? now) + LINGER_MS))
  timer = $.clock.after(Math.max(0, nextExpiry - now), () => {
    timer = undefined
    void sync($)
  })
}

function restGarden() {
  gardenTimer?.cancel()
  gardenTimer = undefined
  isTending = false
  gardenRun += 1
}

function wakeGarden($: $) {
  if (isTending || display.isStill) return
  isTending = true
  const run = ++gardenRun
  gardenTimer = $.clock.after(FRAME_MS, () => void tend($, run))
}

// One garden frame: the next shot of the current behavior, or a new behavior once it ends, then a sleep until the
// scene next changes. A hidden pane, a running agent or reduced motion puts the gardener to rest.
async function tend($: $, run: number) {
  gardenTimer = undefined
  const [board, panes] = await Promise.all([read($, cards), $.ui.panes().catch(() => [])])
  const isShown = panes.some(pane => pane.id === PANE_ID && pane.isShown && pane.isPlaced)
  if (run !== gardenRun) return
  if (board.length > 0 || display.isStill || !isShown || scene === undefined) return restGarden()
  const key = `${scene.cells}x${scene.rows}`
  if (shots.length === 0 || key !== plannedFor) {
    shots = act(garden, scene, random)
    plannedFor = key
  }
  const shot = shots.shift() ?? { garden, ms: FRAME_MS }
  garden = shot.garden
  void update($, gardenFrame, n => n + 1)
  gardenTimer = $.clock.after(Math.max(FRAME_MS, shot.ms), () => void tend($, run))
}

async function isOpen($: $) {
  return (await $.ui.panes()).some(pane => pane.id === PANE_ID)
}

function open($: $, focus?: true) {
  return $.ui.open({ id: PANE_ID, title: PANE_TITLE, columns: PANE_COLUMNS, backgroundColor: PANE_BACKGROUND, focus })
}

// The pane is always up wherever it docks. On the main screen it would sit above the prompt, so it waits there.
async function keepOpen($: $) {
  if (docks === false || (await isOpen($))) return
  await open($)
}

// The first drawing says whether panes dock: a pane opened at start on a screen that does not is withdrawn once.
function learnDocks($: $, isFullscreen: boolean | undefined) {
  if (isFullscreen === undefined || isFullscreen === docks) return
  docks = isFullscreen
  void (docks ? keepOpen($) : $.ui.close({ id: PANE_ID })).catch(() => undefined)
}

// Panes an earlier version of this mod opened under another id stay up as dead tabs.
async function closeStrays($: $) {
  for (const pane of await $.ui.panes()) {
    if (pane.id !== PANE_ID) await $.ui.close({ id: pane.id })
  }
}

// A failed read is dropped: the next poll or agent turn reads again. A call made while a read is
// under way reads once more after it, since the list it asked about may be newer than that read.
function sync($: $) {
  if (syncing !== undefined) {
    isStale = true
    return syncing
  }
  syncing = refresh($)
    .catch(() => undefined)
    .finally(() => {
      syncing = undefined
      if (!isStale) return
      isStale = false
      void sync($)
    })
  return syncing
}

function nameOf(card: Card) {
  const kind = card.type !== '' ? card.type : card.description !== '' ? card.description : card.id
  return [kind, card.model ?? ''].filter(one => one !== '').join(SEPARATOR)
}

// One toast per agent that ended since the last read: who it was, its word for how it ended, how long it ran.
export function endText(card: Card) {
  const ran = stopwatch((card.finishedAt ?? card.startTime) - card.startTime)
  const isWilted = card.outcome === 'failed'
  const word = card.mood ?? (isWilted ? WORDS.failed : WORDS.done)
  return `${isWilted ? WILT_MARK : OPEN} ${nameOf(card)} ${isWilted ? WILTED_AFTER : UNFURLED_IN} ${ran}${SEPARATOR}${word}`
}

function toastEnds($: $, before: readonly Card[], board: readonly Card[]) {
  const wasRunning = new Set(before.filter(one => one.outcome === 'running').map(one => one.id))
  for (const card of board) {
    if (card.outcome !== 'running' && wasRunning.has(card.id)) $.ui.toast(endText(card))
  }
}

// The model and the folder the band and the reply headers name.
async function noteSession($: $) {
  const [model, cwd] = await Promise.all([$.session.model().catch(() => undefined), $.session.cwd().catch(() => undefined)])
  const name = modelName(model) ?? null
  if (name !== (await read($, mainModel))) await update($, mainModel, () => name)
  // The band names the folder the session started in, since a command's cd moves the session's cwd.
  if ((await read($, place)) !== null) return
  const folder = cwd === undefined ? null : (cwd.split('/').filter(part => part !== '').pop() ?? null)
  if (folder !== null) await update($, place, () => folder)
}

// Written only when the whole percentage moves, so the band redraws no more than that.
async function noteContext($: $, percent: number | undefined) {
  const value = percent === undefined ? null : Math.round(percent)
  if (value !== (await read($, context))) await update($, context, () => value)
}

async function refresh($: $) {
  const [listed, now, before, turnStart] = await Promise.all([$.agent.list(), $.clock.now(), read($, cards), read($, startedAt)])
  noteSummaries(listed)
  const mainId = listed.some(inheritsModel) ? await $.session.model().catch(() => undefined) : undefined
  const board = merge(before, listed, now, mainId)
  forget(board)
  await forgetPlans($, board)
  if (board.length > 0) restGarden()
  if (JSON.stringify(board) !== JSON.stringify(before)) {
    await update($, cards, () => board)
    toastEnds($, before, board)
  }
  await keepOpen($)
  if (board.some(one => one.outcome === 'running') || turnStart !== null) return startTicking($)
  sweepLater($, board, now)
}

type MilestoneCall = {
  action?: unknown
  milestones?: unknown
  milestone?: unknown
  agent?: unknown
}

// The agent a call reports for: the caller itself, or the one the main conversation names.
async function reporter($: $, call: MilestoneCall, agentId: string | undefined) {
  if (agentId !== undefined) return agentId
  if (typeof call.agent !== 'string' || call.agent.trim() === '') return undefined
  const wanted = call.agent.trim().toLowerCase()
  const listed = await $.agent.list()
  return listed.find(one => one.id === call.agent || one.description.toLowerCase() === wanted)?.id
}

function names(value: unknown) {
  if (!Array.isArray(value)) return []
  return value
    .filter((one): one is string => typeof one === 'string')
    .map(oneLine)
    .filter(one => one !== '')
    .slice(0, MAX_MILESTONES)
}

function indexOf(plan: Plan, value: unknown) {
  if (typeof value === 'number') return Number.isInteger(value) ? value - 1 : -1
  if (typeof value !== 'string') return -1
  const asNumber = Number(value.replace(/^m/i, ''))
  if (Number.isInteger(asNumber) && asNumber > 0) return asNumber - 1
  const wanted = oneLine(value).toLowerCase()
  return plan.names.findIndex(name => name.toLowerCase() === wanted)
}

async function answerMilestones($: $, call: MilestoneCall, agentId: string | undefined) {
  const id = await reporter($, call, agentId)
  if (id !== undefined) callsSinceReport.set(id, 0)
  if (id === undefined) {
    return { deny: 'Name the subagent with "agent" (its id or its description). Milestones belong to a subagent.' }
  }
  if (call.action === SET) {
    const declared = names(call.milestones)
    if (declared.length === 0) return { deny: `Give "milestones", 1 to ${MAX_MILESTONES} short names in order.` }
    const plan: Plan = { names: declared, reached: declared.map(() => false) }
    await update($, plans, before => ({ ...before, [id]: plan }))
    void sync($)
    return { result: `Milestones set: ${declared.map((name, i) => `${MILESTONE_MARK}${i + 1} ${name}`).join(', ')}. Mark each with action "${DONE}" as it is reached.` }
  }
  if (call.action === DONE) {
    const plan = (await read($, plans))[id]
    if (plan === undefined) return { deny: `No milestones yet. Call with action "${SET}" first.` }
    const index = indexOf(plan, call.milestone)
    if (index < 0 || index >= plan.names.length) {
      return { deny: `"milestone" must be a number from 1 to ${plan.names.length} or one of the names.` }
    }
    const reached = plan.reached.map((flag, i) => flag || i === index)
    const next = plan.reached[index] === true ? { ...plan, reached } : { ...plan, reached, grewAt: await $.clock.now() }
    await update($, plans, before => ({ ...before, [id]: next }))
    return { result: `${MILESTONE_MARK}${index + 1} reached (${milestoneLine(next)}).` }
  }
  return { deny: `"action" must be "${SET}" or "${DONE}".` }
}

async function registerMilestones($: $) {
  try {
    await $.tool.register({ name: TOOL_NAME, description: TOOL_DESCRIPTION, inputSchema: TOOL_SCHEMA, isDeferred: false })
  } catch (error) {
    $.ui.log(`fern: ${TOOL_ID} not registered: ${String(error)}`)
  }
}

// Never throws: a refused name costs the command alone, never the session's start.
async function registerToggle($: $) {
  try {
    const isTaken = (await $.command.list()).some(one => one.name === COMMAND && one.source === BUILTIN)
    if (isTaken) return $.ui.log(NOT_REGISTERED + TAKEN)
    await $.command.register({ name: COMMAND, description: COMMAND_DESCRIPTION })
  } catch (error) {
    $.ui.log(NOT_REGISTERED + String(error))
  }
}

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

function kindOf(card: Card) {
  return card.type !== '' ? card.type : card.description !== '' ? card.description : card.id
}

// The mark in front of each agent: the coil while it unfurls, the curled tip while it waits,
// a frond once it is done and a cross once it wilts.
function markOf(card: Card, step: number): Segment {
  if (card.outcome === 'failed') return run(WILT_MARK, EMBER)
  if (card.outcome === 'done') return { text: FROND_MARK }
  if (card.isWaiting === true) return run(TIP, FROND)
  return run(display.isStill ? STILL_COIL : spinnerGlyph(step), FROND)
}

// The words a head row may show before its clock, best first: the agent's own word, then a short plain one.
// A waiting agent is plainly curled, and a running one needs no plain word since its coil says it.
function wordsOf(card: Card): Array<{ text: string; tone: Tone }> {
  if (card.outcome === 'running' && card.isWaiting === true) return [{ text: WORDS.waiting, tone: DIM }]
  const tone = card.outcome === 'failed' ? EMBER : DIM
  const plain = card.outcome === 'failed' ? [WORDS.failed] : card.outcome === 'done' ? [WORDS.done] : []
  return [...(card.mood === undefined ? [] : [card.mood]), ...plain].map(text => ({ text, tone }))
}

// The head row: mark, type, model, then a word and the time at the right. The word is the first that fits
// beside the name without cutting it, so a narrow pane keeps the name and drops the word. An agent's word is
// fixed for each state, so nothing in its row moves while it runs.
function headRow(card: Card, cells: number, step: number, now: number): Segment[] {
  const isLive = card.outcome === 'running'
  const time = stopwatch((card.finishedAt ?? now) - card.startTime)
  const name = run(kindOf(card), isLive ? TEXT : SECONDARY)
  const model = card.model === undefined ? [] : [gap(GRID.gap), run(card.model, DIM)]
  const mark = markOf(card, step)
  const head = [gap(GRID.gutter), mark, gap(GRID.mark - cellsOf(mark.text)), name]
  // The model shows whole or not at all, so a narrow lane keeps the name.
  const left = width(head) + width(model) + 1 + cellsOf(time) <= cells - GRID.gutter ? [...head, ...model] : head
  const room = cells - GRID.gutter - width(left) - 1 - GRID.gap - cellsOf(time)
  const word = wordsOf(card).find(one => cellsOf(one.text) <= room)
  const right = word === undefined ? [run(time, DIM)] : [run(word.text, word.tone), gap(GRID.gap), run(time, DIM)]
  return spread(left, right, cells - GRID.gutter)
}

// The frond bar's lower row from the tip on: the small gardener (or the open frond) and the curl ahead on the
// bare rachis.
function tipRun(bar: ReturnType<typeof frondBar>, tip: ReturnType<typeof tipAt>): Segment[] {
  if (bar.isOpen) return [{ text: bar.tip }]
  const ahead = bar.stem === '' ? [] : [run(tip.curl, tip.curl === BARE_STEM ? MOSS : CROZIER), run(bar.stem.slice(1), MOSS)]
  return [run(tip.tip, FROND), ...ahead]
}

// Under a running agent, as a tree: its task, its unfurling frond, then the milestone or step it is on. While the
// agent unfurls the tip gardener walks in place against the curl ahead, and each milestone unrolls the curl a
// notch, steps it forward and opens a fresh segment behind it in sprout. It stands still while the agent waits or
// motion is reduced.
function detailRows(card: Card, plan: Plan | undefined, cells: number, step: number, now: number): Lines {
  const grid = layout(cells)
  const rows: Segment[][] = []
  if (card.type !== '' && card.description !== '') rows.push([run(fit(card.description, grid.inner), SECONDARY)])
  if (plan !== undefined) {
    const reached = plan.reached.filter(Boolean).length
    const isStill = display.isStill || card.isWaiting === true
    const since = plan.grewAt === undefined || reached === 0 ? undefined : Math.floor((now - plan.grewAt) / SPIN_MS)
    const tip = tipAt(isStill ? undefined : step, since)
    const bar = frondBar(reached, plan.names.length, grid.inner, tip.isUnrolling ? reached - 1 : reached)
    const fresh = tip.isFresh && !tip.isUnrolling ? frondBar(reached, plan.names.length, grid.inner, reached - 1).frond.length : bar.frond.length
    const grown = (text: string) => [run(text.slice(0, fresh), FROND), run(text.slice(fresh), SPROUT)]
    rows.push([gap(FROND_BAR.start.length), ...grown(bar.above)])
    rows.push([run(bar.start, MOSS), ...grown(bar.frond), ...tipRun(bar, tip), run(bar.count, SECONDARY)])
    const next = current(plan)
    rows.push([run(fit(next === undefined ? ALL_REACHED : (next.name ?? ''), grid.inner), DIM)])
  } else if (card.step !== '') {
    rows.push([run(fit(card.step, grid.inner), DIM)])
  }
  return rows.map((row, i) => [gap(GRID.gutter), run(i === rows.length - 1 ? CORNER : STEM, DIM), gap(GRID.mark - 1), ...row])
}

// The header: the small gardener and the name, and the board in life-stage counts at the right.
function headerOf(board: readonly Card[], cells: number): Segment[] {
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
  return spread([gap(GRID.gutter), run(TIP, FROND), gap(1), run(HEADER, TEXT)], tally, cells - GRID.gutter)
}

function ruleOf(cells: number): Segment[] {
  return [gap(GRID.gutter), run(RULE_CELL.repeat(Math.max(0, cells - 2 * GRID.gutter)), LINE)]
}

const RULE_CELL = '─'

// The rows the pane gives its body after the header and its rule.
const HEADER_ROWS = 2

// The garden scene a pane body holds: every row under the header and every column, or none when it is too small
// and the caption stands alone.
export function sceneFor(cells: number, height: number) {
  return sceneSize(cells, Math.max(1, height - HEADER_ROWS))
}

// Nothing running: the gardener tends its fern in a scene that fills the body, the idle phrase on its bottom row
// under the soil. Too small for the scene, the phrase stands alone in the middle, so the header is never cut.
export function emptyRows(cells: number, height: number, garden: Garden = GARDEN): Lines {
  const room = Math.max(1, height - HEADER_ROWS)
  const size = sceneFor(cells, height)
  const caption = fit(idlePhrases().caption, cells - 2 * GRID.gutter)
  if (size !== undefined) return drawGarden(garden, size, caption).map(row => row.map(([text, tone]): Segment => (tone === undefined ? { text } : run(text, tone))))
  const top = Math.max(0, Math.floor((room - 1) / 2))
  return [...Array.from({ length: top }, (): Segment[] => []), [gap(Math.floor((cells - cellsOf(caption)) / 2)), run(caption, DIM)]]
}

// A running agent in one row, for a full pane: mark, type, task, the frond's lower row and count, the clock.
// The frond goes before the task when the row is short, and the type and the clock always stay.
function compactRow(card: Card, plan: Plan | undefined, cells: number, step: number, now: number): Segment[] {
  const mark = markOf(card, step)
  const left = [gap(GRID.gutter), mark, gap(GRID.mark - cellsOf(mark.text)), run(kindOf(card), TEXT)]
  const clock = [gap(GRID.gap), run(stopwatch(now - card.startTime), DIM)]
  const room = cells - GRID.gutter - width(left) - 1
  const bar = plan === undefined ? undefined : frondBar(plan.reached.filter(Boolean).length, plan.names.length, COMPACT_FROND)
  const frond = bar === undefined ? [] : [run(bar.start, MOSS), run(bar.frond, FROND), ...tipRun(bar, tipAt(undefined)), run(bar.count, SECONDARY)]
  const right = width(frond) + width(clock) <= room ? [...frond, ...clock] : clock
  const taskRoom = room - width(right) - GRID.gap
  const task = card.type !== '' && card.description !== '' && taskRoom >= TASK_MIN ? [gap(GRID.gap), run(card.description, SECONDARY)] : []
  return spread([...left, ...task], right, cells - GRID.gutter)
}

// The finished agents folded into one row, in the header's plain words.
function summaryRow(ended: readonly Card[]): Segment[] {
  const fronds = ended.filter(one => one.outcome === 'done').length
  const wilted = ended.length - fronds
  const wilt = [run(`${wilted} ${WORDS.failed}`, EMBER)]
  if (fronds === 0) return [gap(GRID.gutter), run(WILT_MARK, EMBER), gap(GRID.mark - 1), ...wilt]
  const tail = wilted === 0 ? [] : [run(SEPARATOR, SECONDARY), run(`${WILT_MARK} `, EMBER), ...wilt]
  return [gap(GRID.gutter), { text: FROND_MARK }, gap(GRID.mark - cellsOf(FROND_MARK)), run(`${fronds} ${WORDS.done}`, SPROUT), ...tail]
}

// The cue for running agents out of view, above or below, counted as the header counts them.
function cueRow(arrow: string, hidden: readonly Card[]): Segment[] {
  const curled = hidden.filter(one => one.isWaiting === true).length
  const unfurling = hidden.length - curled
  const parts = [...(unfurling > 0 ? [`${unfurling} more ${WORDS.running}`] : []), ...(curled > 0 ? [`${curled} more ${WORDS.waiting}`] : [])]
  return [gap(GRID.gutter), run(arrow, FROND), gap(GRID.mark - 1), run(parts.join(SEPARATOR), SECONDARY)]
}

function padded(line: readonly Segment[], cells: number): Segment[] {
  return [...line, gap(cells - width(line))]
}

// Agents one under another, a blank row beside each tree.
function stacked(blocks: readonly Lines[]): Lines {
  return blocks.flatMap((block, i) => (i > 0 && (block.length > 1 || (blocks[i - 1]?.length ?? 0) > 1) ? [[], ...block] : block))
}

// Two lanes side by side, split where the taller is shortest, the first agents on the left.
function laned(build: (cells: number) => Lines[], cells: number): Lines {
  const leftCells = Math.floor(cells / 2)
  const left = build(leftCells)
  const right = build(cells - leftCells)
  let best = { at: 1, rows: Infinity }
  for (let at = 1; at < left.length; at++) {
    const rows = Math.max(stacked(left.slice(0, at)).length, stacked(right.slice(at)).length)
    if (rows <= best.rows) best = { at, rows }
  }
  const a = stacked(left.slice(0, best.at))
  const b = stacked(right.slice(best.at))
  return Array.from({ length: best.rows }, (_, r) => [...padded(a[r] ?? [], leftCells), ...(b[r] ?? [])])
}

// The most finished agents fold to one row first, so the ones with most still to grow keep their trees.
function foldOrder(live: readonly Card[], planned: Readonly<Record<string, Plan>>) {
  const share = (card: Card) => {
    const plan = planned[card.id]
    return plan === undefined || plan.names.length === 0 ? 0 : plan.reached.filter(Boolean).length / plan.names.length
  }
  return live.map((card, i) => ({ card, i })).sort((a, b) => share(b.card) - share(a.card) || a.card.startTime - b.card.startTime).map(one => one.i)
}

// The pane's lines, and how many running agents its window may scroll past: 0 while everything fits.
export type Fit = { lines: Lines; reach: number }

// The rows under the header: running agents first, then finished ones newest first. A full pane steps down
// one rung at a time: two lanes of trees, the finished folded into one row, the most finished trees folded to
// one row each, and last a scrolling window of rows with a cue for each side out of view.
function fitAgents(board: readonly Card[], planned: Readonly<Record<string, Plan>>, cells: number, rows: number, now: number, step: number, offset = 0): Fit {
  const live = board.filter(one => one.outcome === 'running').sort((a, b) => a.startTime - b.startTime)
  const ended = board.filter(one => one.outcome !== 'running').sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
  const trees = (width: number) => live.map(one => [headRow(one, width, step, now), ...detailRows(one, planned[one.id], width, step, now)])
  const single = live.map(one => compactRow(one, planned[one.id], cells, step, now))
  const under = (lines: Lines) => (live.length > 0 && lines.length > 0 ? [[], ...lines] : lines)
  const finished = under(ended.map(one => headRow(one, cells, step, now)))
  const folded = ended.length === 0 ? [] : under([summaryRow(ended)])
  const canLane = live.length > 1 && Math.floor(cells / 2) >= LANE_MIN
  const tried = [
    () => [...stacked(trees(cells)), ...finished],
    ...(canLane ? [() => [...laned(trees, cells), ...finished]] : []),
    () => [...(canLane ? laned(trees, cells) : stacked(trees(cells))), ...folded],
  ]
  for (const draw of tried) {
    const lines = draw()
    if (lines.length <= rows) return { lines, reach: 0 }
  }
  const full = trees(cells)
  const isFolded = live.map(() => false)
  for (const i of foldOrder(live, planned)) {
    isFolded[i] = true
    const lines = [...stacked(live.map((_, k) => (isFolded[k] ? [single[k] ?? []] : (full[k] ?? [])))), ...folded]
    if (lines.length <= rows) return { lines, reach: 0 }
  }
  // A tiny pane gives up the blank row, then the summary, before any running agent.
  const tail = rows - folded.length >= 2 ? folded : rows >= 3 && ended.length > 0 ? [summaryRow(ended)] : []
  const room = Math.max(1, rows - tail.length)
  // Scrolling needs a row for each cue and one for an agent between them.
  const reach = room >= 3 ? Math.max(0, live.length - (room - 1)) : 0
  const from = Math.min(Math.max(0, offset), reach)
  const above = from > 0 ? 1 : 0
  const below = from + room - above < live.length ? 1 : 0
  const shown = Math.max(0, Math.min(live.length - from, room - above - below))
  const hiddenBelow = live.slice(from + shown)
  const lines = [
    ...(above > 0 ? [cueRow(CUE_UP, live.slice(0, from))] : []),
    ...single.slice(from, from + shown),
    ...(hiddenBelow.length > 0 ? [cueRow(CUE_DOWN, hiddenBelow)] : []),
    ...tail,
  ]
  return { lines, reach }
}

// The whole pane: the header and its rule, then the agents fitted to the body's rows.
// Every row is drawn whole from the first frame: nothing enters, fades or eases.
export function paneFit(board: readonly Card[], planned: Readonly<Record<string, Plan>>, cells: number, now: number, step: number, height = PANE_ROWS, offset = 0, garden: Garden = GARDEN): Fit {
  const out: Lines = [headerOf(board, cells), ruleOf(cells)]
  if (board.length === 0) return { lines: [...out, ...emptyRows(cells, height, garden)], reach: 0 }
  const fitted = fitAgents(board, planned, cells, Math.max(1, height - HEADER_ROWS), now, step, offset)
  return { ...fitted, lines: [...out, ...fitted.lines] }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Also raised after a hot reload, whose timers did not survive.
    noteRoot(e.cwd)
    // Each session draws its own order of words.
    const seed = await $.clock.now()
    seedVoice(`${await $.session.id().catch(() => '')}${seed}`)
    random = seeded(seed)
    // The engine draws any plugin status line as a yellow warning notice, so this mod keeps none,
    // and clears one an earlier version may have pinned before a reload.
    $.ui.status(undefined)
    await readDisplay($)
    void sync($)
    void noteSession($).catch(() => undefined)
    void $.session.usage().then(usage => noteContext($, usage.context.percent)).catch(() => undefined)
    void registerToggle($)
    void closeStrays($).catch(() => undefined)
    void keepOpen($).catch(() => undefined)
    await registerMilestones($)
    return next(e)
  })

  registerSurfaces(on)

  on('tool.run', { tool: 'mcp__fern__milestones' }, ($, e) => answerMilestones($, e as MilestoneCall, e.agentId)).catch(
    () => ({ deny: 'The milestones tool failed. Carry on with the task.' }),
  )

  // Every subagent is asked to declare its milestones before it starts, and the pane reads the list the moment
  // it is spawned, so the new agent is drawn whole on the next frame.
  on('agent.spawn', async ($, e, next) => {
    const out = await (e.prompt.includes(TOOL_ID) ? next(e) : next({ ...e, prompt: e.prompt + '\n' + NUDGE }))
    void sync($)
    return out
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // Shows the pane, or raises it when another pane is in front. It never hides it.
  on('command.run', { command: COMMAND }, async $ => {
    const wasOpen = await isOpen($)
    await sync($)
    await open($, wasOpen ? true : undefined)
    return { text: SHOWN_TEXT }
  })

  on('ui.render', { component: 'CommandOutput', props: { command: COMMAND } }, ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isErrored) return next(e)
    const { Text } = $.ui.resolve(e)
    return (
      <Text>
        <Text color={paint(FROND)}>{TIP} </Text>
        <Text color={paint(SECONDARY)}>{e.props.text}</Text>
      </Text>
    )
  })

  // The pane is permanent: the person's close mark or key is refused. An unload still takes it down.
  on('ui.close', ($, e, next) => (e.id === PANE_ID && e.origin.kind === 'person' ? { value: undefined } : next(e)))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const now = await $.clock.now()
      await update($, startedAt, () => now)
      void noteSession($).catch(() => undefined)
      startTicking($)
    } else {
      void sync($)
    }
    return next(e)
  })

  // The engine measures after each main turn, so the band's context figure follows without polling.
  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context')) await noteContext($, e.context.percent).catch(() => undefined)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      restIdle()
      await update($, startedAt, () => null)
    }
    void sync($)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (id === undefined) return next(e)
    if (e.tool === TOOL_ID) {
      callsSinceReport.set(id, 0)
      return next(e)
    }
    steps.set(id, stepOf(e as Readonly<Record<string, unknown>>, e.tool))
    const plan = await read($, plans).then(all => all[id], () => undefined)
    if (plan === undefined || current(plan) === undefined) return next(e)
    const count = (callsSinceReport.get(id) ?? 0) + 1
    const isDue = count >= PROGRESS_CHECK_AFTER_CALLS
    callsSinceReport.set(id, isDue ? 0 : count)
    const out = await next(e)
    if (!isDue || out.deny !== undefined) return out
    return { ...out, context: [...(out.context ?? []), PROGRESS_CHECK] }
  })

  // The band already carries the coil, the word and the turn clock, so the prompt spinner draws none of them.
  // Only a message the engine puts in the word's place (compacting, say) is kept, dim and on its own.
  on('ui.render', { component: 'Spinner' }, ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    learnDocks($, e.viewport?.isFullscreen)
    const { Box, Text } = $.ui.resolve(e)
    return <Box>{e.props.message === null ? null : <Text color={paint(DIM)}>{e.props.message}</Text>}</Box>
  })

  on('ui.render', { component: 'AgentRow' }, ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)
    learnDocks($, e.viewport?.isFullscreen)
    return next({ ...e, props: { ...e.props, isHidden: true } })
  })

  // On its last rung the pane scrolls its own list, so the cues stay put. Otherwise the engine's window moves as ever.
  on('ui.scroll', { requestId: PANE_ID }, async ($, e, next) => {
    if (scrollReach === 0) return next(e)
    const to = Math.min(scrollReach, Math.max(0, scrolledPast + e.by))
    if (to === scrolledPast) return {}
    scrolledPast = to
    $.ui.invalidate('ui.render')
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    await ensureDisplay($)
    const { Box, Text } = $.ui.resolve(e)
    const [step, board, now, planned] = await Promise.all([read($, paneFrame), read($, cards), $.clock.now(), read($, plans), read($, gardenFrame)])
    scene = sceneFor(e.props.bodyColumns, e.props.scroll.bodyRows)
    if (board.length === 0) wakeGarden($)
    const { lines, reach } = paneFit(board, planned, e.props.bodyColumns, now, step, e.props.scroll.bodyRows, scrolledPast, garden)
    scrollReach = reach
    // Once everything fits again, the next overflow starts at the top.
    scrolledPast = Math.min(scrolledPast, reach)
    return (
      <Box flexDirection="column">
        {lines.map(segments => (
          <Text wrap="truncate-end">
            {segments.length === 0 ? ' ' : segments.filter(one => one.text !== '').map(one => <Text color={one.color}>{one.text}</Text>)}
          </Text>
        ))}
      </Box>
    )
  })
}
