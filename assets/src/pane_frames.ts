// The Agents pane through a run, as JSON frames for the demos, drawn by the mod's own paneFit.
//
//     bun --preload ./engine_shim.ts pane_frames.ts <body columns> <body rows>
//
// prints {"tick": ms, "frames": [rows of [text, token or null], ...]}, one frame a coil step. Agents start, grow
// their fronds a milestone at a time and finish, one wilts, then a crowd arrives so the pane splits into two lanes,
// folds its trees and scrolls with a cue, and as they finish it opens back out.
import { paneFit, SPIN_MS } from '../../fern/hooks/register'
import { GARDEN } from '../../fern/hooks/garden'
import { TOKENS, display } from '../../fern/hooks/tokens'
import { AGENT_STATES, DONE_WORDS, FAILED_WORDS } from '../../fern/hooks/words'
import type { Card, Plan } from '../../fern/types'

const [columns = 44, rows = 22] = process.argv.slice(2, 4).map(Number)
display.isTrueColor = true
const names = new Map(Object.entries(TOKENS).map(([name, tone]) => [tone.hex, name]))
const T0 = 1_800_000_000_000
const S = 1000
const word = (set: readonly string[], i: number) => set[i % set.length]!

type Agent = { type: string; model: string; task: string; start: number; marks?: number[]; milestones?: string[]; ends?: number; fails?: boolean; steps?: Array<[number, string]> }
const crowd = (type: string, model: string, task: string, start: number, ends: number, milestones: string[]): Agent => {
  const span = (ends - start - 0.6) / milestones.length
  return { type, model, task, start, ends, milestones, marks: milestones.map((_, i) => start + 0.8 + span * (i + 1) - 0.4) }
}
const wave = (types: string[], start: number, gap: number, ends: number, spread: number, first = 0): Agent[] =>
  types.map((type, i) => crowd(type, ['haiku', 'sonnet', 'opus'][i % 3]!, TASKS[(first + i) % TASKS.length]!, start + i * gap, ends + (i % 4) * spread, MILESTONES[i % MILESTONES.length]!))
const TASKS = ['Review the diff', 'Find the timer API', 'Cover the tick', 'Pick the digits font', 'Update the README', 'Add a pause button', 'Find dead styles', 'Check contrast', 'Trim the bundle', 'Profile the tick', 'Write the changelog']
const MILESTONES = [['Read the diff', 'Check the tests', 'Write notes'], ['Search the docs', 'Read the API'], ['Write cases', 'Run them', 'Fix flakes'], ['Try three fonts', 'Choose one']]
const AGENTS: Agent[] = [
  { type: 'implementer', model: 'opus', task: 'Restyle the countdown', start: 1.5, ends: 11.2, milestones: ['Read the component', 'Restyle the digits', 'Fix the tick', 'Run the tests', 'Write it up'], marks: [3.2, 4.8, 6.4, 8.0, 9.6] },
  { type: 'explorer', model: 'haiku', task: 'Map the styles', start: 2.4, ends: 6.8, fails: true, steps: [[2.4, 'read src/styles.css'], [3.6, 'grep --color'], [5.0, 'read src/theme.ts']] },
  // Four at once: two lanes of trees.
  ...wave(['reviewer', 'researcher', 'tester', 'designer'], 12.5, 0.3, 27.0, 0.6),
  // Then a crowd: the trees fold to one row each and the pane scrolls with a cue for the rest.
  ...wave(['writer', 'implementer', 'explorer', 'linter', 'tester', 'planner', 'debugger', 'profiler', 'researcher', 'reviewer', 'writer'], 18.5, 0.25, 24.5, 0.5, 4),
]
const END = 31

function board(t: number) {
  const cards: Card[] = []
  const plans: Record<string, Plan> = {}
  AGENTS.forEach((one, i) => {
    if (t < one.start) return
    const id = `a${i}`
    const ended = one.ends !== undefined && t >= one.ends
    const outcome = ended ? (one.fails === true ? 'failed' : 'done') : 'running'
    const mood = ended ? word(one.fails === true ? FAILED_WORDS : DONE_WORDS, i * 7 + 3) : word(AGENT_STATES, i * 11 + 5)
    const step = one.steps?.filter(([at]) => t >= at).at(-1)?.[1] ?? ''
    cards.push({ id, description: one.task, type: one.type, model: one.model, startTime: T0 + one.start * S, step, outcome, mood, ...(ended ? { finishedAt: T0 + one.ends! * S } : {}) })
    if (one.milestones !== undefined && one.marks !== undefined) {
      const reached = one.marks.map(at => t >= at)
      const last = one.marks.filter(at => t >= at).at(-1)
      plans[id] = { names: one.milestones, reached, ...(last === undefined ? {} : { grewAt: T0 + last * S }) }
    }
  })
  return { cards, plans }
}

const frames: unknown[] = []
for (let ms = 0; ms < END * S; ms += SPIN_MS) {
  const { cards, plans } = board(ms / S)
  const { lines } = paneFit(cards, plans, columns, T0 + ms, Math.floor(ms / SPIN_MS), rows, 0, GARDEN)
  frames.push(lines.map(row => row.map(({ text, color }) => [text, color === undefined ? null : (names.get(color) ?? null)])))
}
console.log(JSON.stringify({ tick: SPIN_MS, frames }))
