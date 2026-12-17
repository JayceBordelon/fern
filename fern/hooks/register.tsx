import { atom, read, update } from 'claude-code'
import type { AgentInfo, AgentStatus, EngineInterface, Register, Timer } from 'claude-code'

import type { Card, Outcome, Plan } from '../types'
import { DIM, EMBER, FROND, LINE, OPEN, SECONDARY, SEPARATOR, SPROUT, TEXT, TIP, WILT_MARK, WORDS, cellsOf, display, family, fit, modelName, oneLine, paint, spinStep, stopwatch } from './tokens'
import type { Tone } from './tokens'
import { noteRoot, registerSurfaces } from './surfaces'
import { ensureDisplay, readDisplay } from './display'
import { draw, idlePhrases, restIdle, seedVoice } from './words'
import { EASE_MS, FRAME_MS, GARDEN, act, drawCrew, drawGarden, easedTo, grownTo, needOf, nurtured, pruneTo, pruned, regrounded, sceneSize, seeded } from './garden'
import type { Art, Garden, Shot, Size } from './garden'
import { CREW_MS, crewPlan, freeColor, leavesAt, matesOf, posesOf } from './crew'
import type { CrewPlan, Mate } from './crew'
import { CALLS_KEPT, callText } from './thoughts'
import type { Call } from './thoughts'

// The one timer's period: the braille spinner's step. Ten steps make one full turn a second, the pace terminal
// spinners have always used. Each step changes one glyph, so there is nothing to smooth and nothing to lag behind.
export const SPIN_MS = 100
// The agent list is read this often while the timer runs, and the clocks move once a second.
const POLL_MS = 500
const SECOND_MS = 1000
// How long a finished agent stays counted in the pane header.
const LINGER_MS = 3 * 60_000
// A finished friend's color is held as long as it may still be in the widest pane's scene.
const WIDEST_PANE = 160
// The big fern's height follows the context window. A reading this many points under the one before is taken for a
// compaction the engine did not announce, and a second pruning within this long of one is the same compaction.
const DROP_POINTS = 25
const PRUNE_QUIET_MS = 30_000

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

// The pane's gutter, in cells, either side of the header and its rule.
const GUTTER = 1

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

// The clock second, for the band's and the prompt spinner's clocks.
const frame = atom({ plugin: 'fern', key: 'frame' } as const, 0)
// The spinner step, for the prompt spinner while a turn runs and for a running agent's row in the transcript.
const spin = atom({ plugin: 'fern', key: 'spin' } as const, 0)
const startedAt = atom({ plugin: 'fern', key: 'startedAt' } as const, null)
// Change the tag when Card's fields change: it declines what an older version stored.
const cards = atom({ plugin: 'fern', key: 'cards' } as const, [], { shape: 'cards-5' })
// The crew's frame, written only while friends are in the garden and motion is allowed, so a still pane is never
// redrawn. Under reduced motion it is written once when a finished friend leaves.
const crewFrame = atom({ plugin: 'fern', key: 'crewFrame' } as const, 0)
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
// Tool calls each agent made since its last milestones call.
const callsSinceReport = new Map<string, number>()
// Each agent's latest tool calls, for its friend's thought bubble. A reload empties it, and the friends think again.
const minds = new Map<string, Call[]>()
// The gardener: its scene now, the frames still to play, how long the one showing has left, and its own slow timer.
// It runs while the pane is shown with motion allowed, with or without a crew around it.
let garden = GARDEN
let shots: Shot[] = []
let shotLeft = 0
let gardenTimer: Timer | undefined
let isTending = false
// Counts wakes and rests, so a frame that was already on its way when the gardener rested never plays.
let gardenRun = 0
let scene: Size | undefined
// The scene the frames still to play were planned for: a resized pane plans afresh.
let plannedFor = ''
let random = seeded(0)
// The crew's timer: a frame every CREW_MS while friends are in the garden. It times its last frame by the width the
// pane was last drawn at, since how long a friend takes to walk off depends on it.
let crewTimer: Timer | undefined
let isCrewing = false
let paneCells = PANE_COLUMNS
// The context window's fill the big fern grows toward, the last reading, when the fern was last pruned, and the
// milestones reached since the gardener last planned, each of which the crew's help shows as new growth.
let target = 0
let lastReading: number | undefined
let prunedAt = -Infinity
let nurtures = 0

// A subagent with no model of its own runs on the main loop's. Any other agent without one is left blank.
function inheritsModel(info: AgentInfo) {
  return info.model === undefined && info.kind === 'local_agent'
}


// Folds the engine's list into the cards: a finished agent keeps the time it was first
// seen finished, stays after the engine drops it, and leaves LINGER_MS later. A new agent takes the first friend
// color no live card holds, and keeps it.
function merge(before: readonly Card[], listed: readonly AgentInfo[], now: number, mainId?: string) {
  const prior = new Map(before.map(one => [one.id, one]))
  const seen = new Set(listed.map(one => one.id))
  const colored: Card[] = [...before]
  const colorOf = (id: string) => {
    const known = prior.get(id)?.color
    if (known !== undefined) return known
    const color = freeColor(colored, now, WIDEST_PANE)
    if (color !== undefined) colored.push({ id, description: '', type: '', startTime: now, outcome: 'running', color })
    return color
  }
  const fresh = listed.map((info): Card => {
    const outcome = outcomeOf(info.status)
    const color = colorOf(info.id)
    return {
      id: info.id,
      description: oneLine(info.description),
      type: oneLine(info.type),
      model: family(inheritsModel(info) ? mainId : info.model),
      startTime: info.startTime,
      outcome,
      ...(WAITING.includes(info.status) ? { isWaiting: true } : {}),
      mood: moodOf(prior.get(info.id), outcome),
      finishedAt: outcome === 'running' ? undefined : (prior.get(info.id)?.finishedAt ?? now),
      ...(color === undefined ? {} : { color }),
    }
  })
  const dropped = before
    .filter(one => !seen.has(one.id))
    .map(one => (one.outcome === 'running' ? { ...one, outcome: 'done' as const, isWaiting: undefined, mood: moodOf(one, 'done'), finishedAt: now } : one))
  return [...fresh, ...dropped].filter(one => one.finishedAt === undefined || now - one.finishedAt < LINGER_MS)
}

// An agent's word for how it ended: none while it runs, drawn once from the matching set when it ends and kept.
function moodOf(prior: Card | undefined, outcome: Outcome) {
  if (outcome === 'running') return undefined
  if (prior?.mood !== undefined && prior.outcome === outcome) return prior.mood
  return draw(outcome === 'done' ? 'done' : 'failed')
}

function forget(board: readonly Card[]) {
  const kept = new Set(board.map(one => one.id))
  for (const id of callsSinceReport.keys()) if (!kept.has(id)) callsSinceReport.delete(id)
  for (const id of minds.keys()) if (!kept.has(id)) minds.delete(id)
}

// A subagent's tool call as its friend thinks it, kept from when it starts. The caller marks when it ends.
async function think($: $, id: string, tool: string, input: Readonly<Record<string, unknown>>) {
  const at = await $.clock.now().catch(() => undefined)
  if (at === undefined) return undefined
  const call: Call = { text: callText(tool, input), at }
  minds.set(id, [...(minds.get(id) ?? []), call].slice(-CALLS_KEPT))
  return call
}

async function settle($: $, call: Call | undefined) {
  if (call !== undefined) call.endAt = await $.clock.now().catch(() => call.at)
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

// One step: the coil moves for the prompt and the transcript's agent rows (while a turn or an agent runs), the
// clocks once a second, and the polling. Each write is one glyph changing, and nothing is written while still.
async function tick($: $) {
  timer = undefined
  if (!isTicking) return
  const [board, now, since] = await Promise.all([read($, cards), $.clock.now(), read($, startedAt)])
  const isTurn = since !== null
  const isRunning = board.some(one => one.outcome === 'running' && one.isWaiting !== true)
  const step = spinStep(now, SPIN_MS)
  if (!display.isStill && (isTurn || isRunning)) void update($, spin, () => step)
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
// scene next changes. While the fern is on its way to the context window's fill it also wakes every EASE_MS within
// a shot to grow or dry it a step. A hidden pane or reduced motion puts the gardener to rest.
async function tend($: $, run: number) {
  gardenTimer = undefined
  const panes = await $.ui.panes().catch(() => [])
  if (run !== gardenRun) return
  if (display.isStill || !isShownIn(panes) || scene === undefined) return restGarden()
  const key = `${scene.cells}x${scene.rows}`
  if (shotLeft <= 0 || key !== plannedFor) {
    if (shots.length === 0 || key !== plannedFor) {
      for (; nurtures > 0; nurtures--) garden = nurtured(garden)
      shots = act(garden, scene, random)
      plannedFor = key
    }
    const shot = shots.shift() ?? { garden, ms: FRAME_MS }
    // A shot carries the fern as tall as it was when its behavior was planned. The fern shown grows on from there,
    // save while a pruning cuts it.
    garden = shot.garden.prune === undefined ? { ...shot.garden, fern: { ...shot.garden.fern, tall: garden.fern.tall, wilt: garden.fern.wilt } } : shot.garden
    shotLeft = Math.max(FRAME_MS, shot.ms)
  } else {
    garden = easedTo(garden, target)
  }
  void update($, gardenFrame, n => n + 1)
  const isEasing = garden.prune === undefined && easedTo(garden, target) !== garden
  const wait = isEasing && shotLeft >= EASE_MS + FRAME_MS ? EASE_MS : shotLeft
  shotLeft -= wait
  gardenTimer = $.clock.after(wait, () => void tend($, run))
}

// A new reading of the context window: the fern grows toward it, and a sharp drop is a compaction to prune for. A
// pane that is still or out of sight sets the fern straight to it when it next draws, which the reading itself asks.
function followContext($: $, percent: number | null) {
  if (percent === null) return
  const before = lastReading
  lastReading = percent
  if (before !== undefined && before - percent >= DROP_POINTS) return void prune($, percent)
  target = percent
}

// The context window was compacted or cleared down to `percent`: the gardener prunes the fern to a fresh shrub that
// tall. Still or out of sight, the shrub is there at once. A second call for the same compaction only sets the fill.
async function prune($: $, percent: number) {
  const now = await $.clock.now()
  target = percent
  lastReading = percent
  if (now - prunedAt < PRUNE_QUIET_MS) return
  prunedAt = now
  if (display.isStill || !isTending) {
    garden = pruned(garden, percent)
    return void update($, gardenFrame, n => n + 1)
  }
  garden = pruneTo(garden, percent)
  shots = []
  shotLeft = 0
  restGarden()
  wakeGarden($)
}

// A compaction of the main conversation that stood: its fill afterwards from the tokens it left, else none yet.
async function compacted($: $, tokensAfter: number | undefined) {
  const window = await $.session.usage().then(usage => usage.context.window, () => undefined)
  const percent = tokensAfter === undefined || window === undefined || window <= 0 ? 0 : Math.round((100 * tokensAfter) / window)
  await prune($, percent)
}

// A milestone reached: the crew's help shows on the big fern as new growth, once the gardener next plans, or at once
// while he rests.
function nurture($: $) {
  if (isTending) return void (nurtures += 1)
  garden = nurtured(garden)
  void update($, gardenFrame, n => n + 1)
}

function isShownIn(panes: ReadonlyArray<{ id: string; isShown: boolean; isPlaced: boolean }>) {
  return panes.some(pane => pane.id === PANE_ID && pane.isShown && pane.isPlaced)
}

// The scene the garden plays in now: a pane resized, or beds made or cleared for the crew, sets what lies on the
// ground back on it and plans afresh at once rather than after the rest under way.
function noteScene($: $, size: Size | undefined) {
  const key = size === undefined ? '' : `${size.cells}x${size.rows}`
  const was = scene === undefined ? '' : `${scene.cells}x${scene.rows}`
  scene = size
  if (key === was || size === undefined) return
  garden = regrounded(garden, size)
  shots = []
  if (isTending) {
    restGarden()
    wakeGarden($)
  }
}

function restCrew() {
  crewTimer?.cancel()
  crewTimer = undefined
  isCrewing = false
}

// The crew's frames: every CREW_MS while friends are in the garden and the pane is shown. Under reduced motion one
// wake when the next finished friend is due to leave, so its plot is cleared.
function wakeCrew($: $, board: readonly Card[], now: number) {
  if (isCrewing) return
  if (display.isStill) {
    const leaves = leavesAt(board, paneCells)
    const due = board.map(leaves).filter(at => at > now && at !== Infinity)
    if (due.length === 0) return
    isCrewing = true
    crewTimer = $.clock.after(Math.min(...due) - now, () => {
      restCrew()
      void update($, crewFrame, n => n + 1)
    })
    return
  }
  isCrewing = true
  crewTimer = $.clock.after(CREW_MS, () => void crewStep($))
}

async function crewStep($: $) {
  crewTimer = undefined
  const [board, panes, now, planned] = await Promise.all([read($, cards), $.ui.panes().catch(() => []), $.clock.now(), read($, plans)])
  if (!isCrewing) return
  if (display.isStill || !isShownIn(panes) || matesOf(board, planned, now, paneCells).length === 0) {
    restCrew()
    return void update($, crewFrame, n => n + 1)
  }
  void update($, crewFrame, () => Math.floor(now / CREW_MS))
  crewTimer = $.clock.after(CREW_MS - (now % CREW_MS), () => void crewStep($))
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

// Written only when the whole percentage moves, so the band redraws no more than that. The big fern follows it.
async function noteContext($: $, percent: number | undefined) {
  const value = percent === undefined ? null : Math.round(percent)
  followContext($, value)
  if (value !== (await read($, context))) await update($, context, () => value)
}

async function refresh($: $) {
  const [listed, now, before, turnStart] = await Promise.all([$.agent.list(), $.clock.now(), read($, cards), read($, startedAt)])
  const mainId = listed.some(inheritsModel) ? await $.session.model().catch(() => undefined) : undefined
  const board = merge(before, listed, now, mainId)
  forget(board)
  await forgetPlans($, board)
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
    if (plan.reached[index] !== true) nurture($)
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
  return spread([gap(GUTTER), run(TIP, FROND), gap(1), run(HEADER, TEXT)], tally, cells - GUTTER)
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

// The scene with a crew in it: the big gardener's garden filling the body and where each friend works in it, for
// these friends in this body.
export function crewFor(cells: number, height: number, mates: readonly Mate[]): CrewPlan {
  return crewPlan(cells, Math.max(1, height - HEADER_ROWS), mates.map(one => one.color))
}

// Agents running: the big gardener's garden with a friend for each agent helping him grow his fern, each with its
// sprig and its thought. Too small for any of it, the count of friends stands alone.
export function crewRows(plan: CrewPlan, mates: readonly Mate[], now: number, garden: Garden = GARDEN, isStill = display.isStill): Lines {
  const height = plan.rows + HEADER_ROWS
  if (plan.main === undefined) return alone(`+${mates.length}`, plan.cells, height, DIM)
  const poses = posesOf(plan, mates, now, isStill, needOf(garden))
  return segments(drawCrew(garden, { plan, mates, poses, now, isStill }))
}

// The whole pane: the header and its rule, then the garden, with the crew in it while agents run. `thinking` holds
// each agent's recent tool calls for its friend's bubble.
export function paneLines(board: readonly Card[], planned: Readonly<Record<string, Plan>>, cells: number, now: number, height = PANE_ROWS, garden: Garden = GARDEN, isStill = display.isStill, thinking: Readonly<Record<string, readonly Call[]>> = {}): Lines {
  const out: Lines = [headerOf(board, cells), ruleOf(cells)]
  const mates = matesOf(board, planned, now, cells, thinking, isStill)
  if (mates.length === 0) return [...out, ...emptyRows(cells, height, garden)]
  return [...out, ...crewRows(crewFor(cells, height, mates), mates, now, garden, isStill)]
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
    // The big fern starts as tall as the context window last read, which a reload keeps, else a shrub.
    target = (await read($, context)) ?? 0
    lastReading = target
    garden = grownTo(garden, target)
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

  // The engine measures after each main turn, so the band's context figure and the big fern follow without polling.
  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context')) await noteContext($, e.context.percent).catch(() => undefined)
    return next(e)
  })

  // A compaction of the main conversation that stands (/compact or the engine's own) is a pruning. One computed
  // ahead of time, a subagent's, or one a hook skipped is not.
  on('session.compact', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && out.skip === undefined) void compacted($, out.tokensAfter).catch(() => undefined)
    return out
  })

  // A /clear empties the context window, so it is a pruning down to a shrub too.
  on('session.end', ($, e, next) => {
    if (e.reason === 'clear') void prune($, 0).catch(() => undefined)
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

  // A subagent's tool call is its friend's thought, and an agent with an open plan is reminded now and then to report.
  // A failure here never costs the call itself.
  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (id === undefined) return next(e)
    if (e.tool === TOOL_ID) {
      callsSinceReport.set(id, 0)
      return next(e)
    }
    const call = await think($, id, e.tool, e as Readonly<Record<string, unknown>>)
    try {
      const plan = await read($, plans).then(all => all[id], () => undefined)
      if (plan === undefined || current(plan) === undefined) return await next(e)
      const count = (callsSinceReport.get(id) ?? 0) + 1
      const isDue = count >= PROGRESS_CHECK_AFTER_CALLS
      callsSinceReport.set(id, isDue ? 0 : count)
      const out = await next(e)
      if (!isDue || out.deny !== undefined) return out
      return { ...out, context: [...(out.context ?? []), PROGRESS_CHECK] }
    } finally {
      await settle($, call)
    }
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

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

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    await ensureDisplay($)
    const { Box, Text } = $.ui.resolve(e)
    const [board, now, planned] = await Promise.all([read($, cards), $.clock.now(), read($, plans), read($, gardenFrame), read($, crewFrame), read($, context)])
    const [cells, height] = [e.props.bodyColumns, e.props.scroll.bodyRows]
    paneCells = cells
    if (!isTending) garden = grownTo(garden, target)
    const mates = matesOf(board, planned, now, cells)
    noteScene($, mates.length === 0 ? sceneFor(cells, height) : crewFor(cells, height, mates).main)
    wakeGarden($)
    if (mates.length > 0) wakeCrew($, board, now)
    const lines = paneLines(board, planned, cells, now, height, garden, display.isStill, Object.fromEntries(minds))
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
