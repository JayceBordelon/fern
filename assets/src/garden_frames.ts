// The empty pane's garden as JSON frames for the demos, played from the mod's own garden module.
//
//     bun garden_frames.ts <body columns> <body rows> <seed> <behaviors> <caption> [names] [pod stage]
//
// plays `names`, a comma list of behaviors, in that order when given, else `behaviors` picked at random, from a
// pod already set on the fern at `pod stage` when given, and
// prints {"frames": [{"ms": n, "rows": [[[text, token or null], ...], ...]}, ...]}, the first frame the still one,
// each filling the body under the header with the caption on its bottom row.
import { GARDEN, act, drawGarden, sceneSize, seeded, withPod } from '../../fern/hooks/garden'
import type { Behavior, Garden, Shot } from '../../fern/hooks/garden'
import { TOKENS } from '../../fern/hooks/tokens'

const [columns = 44, rows = 22, seed = 1, count = 6] = process.argv.slice(2, 6).map(Number)
const caption = process.argv[6] ?? ''
const plan = (process.argv[7] ?? '').split(',').filter(one => one !== '') as Behavior[]
// As sceneFor in register.tsx: every column, every row under the header and its rule.
const size = sceneSize(columns, rows - 2)
if (size === undefined) throw new Error('no room for the garden')
const names = new Map(Object.entries(TOKENS).map(([name, tone]) => [tone, name]))
const random = seeded(seed)
const stage = Number(process.argv[8] ?? 0)
let garden: Garden = stage > 0 ? withPod(GARDEN, size, stage) : GARDEN
const shots: Shot[] = [{ garden, ms: 2000 }]
for (let i = 0; i < (plan.length > 0 ? plan.length : count); i++) {
  const next = act(garden, size, random, plan[i])
  shots.push(...next)
  garden = next.at(-1)?.garden ?? garden
}
const frames = shots.map(shot => ({ ms: shot.ms, rows: drawGarden(shot.garden, size, caption).map(row => row.map(([text, tone]) => [text, tone === undefined ? null : names.get(tone)])) }))
console.log(JSON.stringify({ frames }))
