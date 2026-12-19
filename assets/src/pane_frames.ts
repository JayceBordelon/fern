// The garden pane through a run, as JSON frames for the demos, drawn by Fern's own paneLines.
//
//     bun pane_frames.ts <body columns> <body rows> [seconds]
//
// prints {"tick": ms, "frames": [rows of [text, token or null], ...]}, one frame a crew step, or with `seconds` the
// one frame at that moment. The big gardener tends his fern, then agents start one by one and a friend in its own
// color walks in for each to help him, its track over the scene filling a milestone at a time. A crowd fills the
// scene to eight and the rest are counted in a +n, one friend wilts and sits quietly, the others finish, stretch,
// wave and walk off, and the garden opens back out.
import { paneLines, sceneFor, crewFor } from '../../cli/draw/pane'
import { CREW_MS, matesOf } from '../../cli/draw/crew'
import { GARDEN, act, regrounded, seeded } from '../../cli/draw/garden'
import type { Garden, Shot, Size } from '../../cli/draw/garden'
import { TOKENS, display } from '../../cli/draw/tokens'
import type { Badge, Card, Plan } from '../../cli/draw/types'

const [columns = 44, rows = 38] = process.argv.slice(2, 4).map(Number)
const at = process.argv[4] === undefined ? undefined : Number(process.argv[4])
display.isTrueColor = true
const names = new Map(Object.entries(TOKENS).map(([name, tone]) => [tone.hex, name]))
const T0 = 1_800_000_000_000
const S = 1000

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
// The driver, and the workers it hands off to across three families, as their badges name them.
const DRIVER: Badge = { family: 'anthropic', model: 'claude-opus-5-5', effort: 'high' }
const ROUTES: Badge[] = [
  { family: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh' },
  { family: 'anthropic', model: 'claude-sonnet-5-5', effort: 'high' },
  { family: 'neutral', model: 'gemini-4-neon', effort: 'high' },
]

function board(t: number) {
  const cards: Card[] = []
  const plans: Record<string, Plan> = {}
  AGENTS.forEach((one, i) => {
    if (t < one.start) return
    const id = `a${i}`
    const ended = t >= one.ends
    const outcome = ended ? (one.fails === true ? 'failed' : 'done') : 'running'
    // The first eight take the eight colors in turn, as the garden gives them. The rest wait for one to come free.
    cards.push({ id, description: one.task, type: one.type, badge: { ...ROUTES[i % ROUTES.length]!, role: one.type, title: one.task }, startTime: T0 + one.start * S, outcome, ...(i < 8 ? { color: i } : {}), ...(ended ? { finishedAt: T0 + one.ends * S } : {}) })
    if (one.milestones !== undefined) {
      const span = (one.ends - one.start - 1) / one.milestones.length
      const marks = one.milestones.map((_, k) => one.start + 1 + span * (k + 1))
      const reached = marks.map(mark => t >= mark)
      const last = marks.filter(mark => t >= mark).at(-1)
      plans[id] = { names: one.milestones, reached, ...(last === undefined ? {} : { grewAt: T0 + last * S }) }
    }
  })
  return { cards, plans }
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
  const { cards, plans } = board(ms / S)
  const lines = paneLines(cards, plans, columns, T0 + ms, rows, gardenAt(ms, cards, plans), false, DRIVER)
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
