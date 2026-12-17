// The Agents pane through a run, as JSON frames for the demos, drawn by the mod's own paneLines.
//
//     bun --preload ./engine_shim.ts pane_frames.ts <body columns> <body rows> [seconds]
//
// prints {"tick": ms, "frames": [rows of [text, token or null], ...]}, one frame a crew step, or with `seconds` the
// one frame at that moment. The big gardener tends his fern, then agents start one by one and a friend in its own
// color walks in for each to help him, thinking over its head what its agent is doing, its sprig gaining a leaf a
// milestone at a time. A crowd fills the scene and the rest are counted in a +n, one friend wilts and sits quietly,
// the others finish, stretch, wave and walk off, and the garden opens back out.
import { paneLines, sceneFor, crewFor } from '../../fern/hooks/register'
import { CREW_MS, matesOf } from '../../fern/hooks/crew'
import { GARDEN, act, regrounded, seeded } from '../../fern/hooks/garden'
import type { Garden, Shot, Size } from '../../fern/hooks/garden'
import { TOKENS, display } from '../../fern/hooks/tokens'
import { DONE_WORDS, FAILED_WORDS } from '../../fern/hooks/words'
import type { Card, Plan } from '../../fern/types'
import type { Call } from '../../fern/hooks/thoughts'

const [columns = 44, rows = 38] = process.argv.slice(2, 4).map(Number)
const at = process.argv[4] === undefined ? undefined : Number(process.argv[4])
display.isTrueColor = true
const names = new Map(Object.entries(TOKENS).map(([name, tone]) => [tone.hex, name]))
const T0 = 1_800_000_000_000
const S = 1000
const word = (set: readonly string[], i: number) => set[i % set.length]!

type Agent = { type: string; task: string; start: number; ends: number; fails?: boolean; milestones?: string[] }
const AGENTS: Agent[] = [
  { type: 'implementer', task: 'Restyle the countdown', start: 2, ends: 26, milestones: ['Read the component', 'Restyle the digits', 'Fix the tick', 'Run the tests', 'Write it up'] },
  { type: 'reviewer', task: 'Review the diff', start: 4, ends: 30 },
  { type: 'explorer', task: 'Map the styles', start: 6, ends: 17, fails: true },
  // A crowd: the scene fills to eight and the rest wait in a +n.
  { type: 'researcher', task: 'Find the timer API', start: 9, ends: 22, milestones: ['Search the docs', 'Read the API'] },
  { type: 'tester', task: 'Cover the tick', start: 9.5, ends: 24, milestones: ['Write cases', 'Run them', 'Fix flakes'] },
  { type: 'designer', task: 'Pick the digits font', start: 10, ends: 23 },
  { type: 'writer', task: 'Update the README', start: 10.5, ends: 25, milestones: ['Draft', 'Trim'] },
  { type: 'linter', task: 'Find dead styles', start: 11, ends: 21 },
  { type: 'planner', task: 'Plan the pause button', start: 11.5, ends: 27 },
  { type: 'profiler', task: 'Profile the tick', start: 12, ends: 28 },
]
const END = 44

// What the agents do, a call every few seconds each, in turn.
const CALLS = ['Read Countdown.tsx', 'grep tick', 'Edit Countdown.tsx', 'Run tests', 'Fetch react docs', 'Search the web', 'git diff', 'Read README.md']
const CALL_EVERY = 3.5

function board(t: number) {
  const cards: Card[] = []
  const plans: Record<string, Plan> = {}
  const minds: Record<string, Call[]> = {}
  AGENTS.forEach((one, i) => {
    if (t < one.start) return
    const id = `a${i}`
    const ended = t >= one.ends
    const outcome = ended ? (one.fails === true ? 'failed' : 'done') : 'running'
    const mood = ended ? word(one.fails === true ? FAILED_WORDS : DONE_WORDS, i * 7 + 3) : undefined
    // The first eight take the eight colors in turn, as the mod gives them. The rest wait for one to come free.
    cards.push({ id, description: one.task, type: one.type, model: 'opus', startTime: T0 + one.start * S, outcome, ...(mood === undefined ? {} : { mood }), ...(i < 8 ? { color: i } : {}), ...(ended ? { finishedAt: T0 + one.ends * S } : {}) })
    if (one.milestones !== undefined) {
      const span = (one.ends - one.start - 1) / one.milestones.length
      const marks = one.milestones.map((_, k) => one.start + 1 + span * (k + 1))
      const reached = marks.map(mark => t >= mark)
      const last = marks.filter(mark => t >= mark).at(-1)
      plans[id] = { names: one.milestones, reached, ...(last === undefined ? {} : { grewAt: T0 + last * S }) }
    }
  })
  AGENTS.forEach((one, i) => {
    const calls: Call[] = []
    for (let at = one.start + 1 + (i % 3); at <= Math.min(t, one.ends); at += CALL_EVERY) calls.push({ text: CALLS[(i + calls.length) % CALLS.length]!, at: T0 + at * S, endAt: T0 + (at + 0.8) * S })
    if (calls.length > 0) minds[`a${i}`] = calls.slice(-8)
  })
  return { cards, plans, minds }
}

// The big gardener plays his own behaviors all along, set back on the ground whenever the tracks over the scene come
// or go.
const random = seeded(7)
let garden: Garden = GARDEN
let shots: Shot[] = []
let size: Size | undefined
let due = 0

function gardenAt(ms: number, cards: Card[], plans: Record<string, Plan>) {
  const mates = matesOf(cards, plans, T0 + ms, columns)
  const next = mates.length === 0 ? sceneFor(columns, rows) : crewFor(columns, rows, mates).main
  if (next !== undefined && (size === undefined || next.cells !== size.cells || next.rows !== size.rows)) {
    garden = regrounded(garden, next)
    shots = []
    due = ms
  }
  size = next
  while (size !== undefined && ms >= due) {
    if (shots.length === 0) shots = act(garden, size, random)
    const shot = shots.shift()!
    garden = shot.garden
    // Rests are cut short so the loop stays lively.
    due += Math.min(shot.ms, 1500)
  }
  return garden
}

function frame(ms: number) {
  const { cards, plans, minds } = board(ms / S)
  const lines = paneLines(cards, plans, columns, T0 + ms, rows, gardenAt(ms, cards, plans), false, minds)
  return lines.map(row => row.map(({ text, color }) => [text, color === undefined ? null : (names.get(color) ?? null)]))
}

if (at !== undefined) {
  for (let ms = 0; ms < at * S; ms += CREW_MS) frame(ms)
  console.log(JSON.stringify({ tick: CREW_MS, frames: [frame(at * S)] }))
} else {
  const frames: unknown[] = []
  for (let ms = 0; ms < END * S; ms += CREW_MS) frames.push(frame(ms))
  console.log(JSON.stringify({ tick: CREW_MS, frames }))
}
