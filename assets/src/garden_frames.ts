// The empty pane's garden as JSON frames for the demos, played from the mod's own garden module.
//
//     bun garden_frames.ts <body columns> <body rows> <seed> <behaviors>
//
// prints {"frames": [{"ms": n, "rows": [[[text, token or null], ...], ...]}, ...]}, the first frame the still one.
import { GARDEN, act, drawGarden, sceneSize, seeded } from '../../fern/hooks/garden'
import type { Garden, Shot } from '../../fern/hooks/garden'
import { TOKENS } from '../../fern/hooks/tokens'

const [columns = 44, rows = 22, seed = 1, count = 6] = process.argv.slice(2).map(Number)
// As sceneFor in register.tsx: a one cell gutter each side, the header and its rule, the caption and its gap.
const size = sceneSize(columns - 2, rows - 2 - 2)
if (size === undefined) throw new Error('no room for the garden')
const names = new Map(Object.entries(TOKENS).map(([name, tone]) => [tone, name]))
const random = seeded(seed)
let garden: Garden = GARDEN
const shots: Shot[] = [{ garden, ms: 2000 }]
for (let i = 0; i < count; i++) {
  const next = act(garden, size, random)
  shots.push(...next)
  garden = next.at(-1)?.garden ?? garden
}
const frames = shots.map(shot => ({ ms: shot.ms, rows: drawGarden(shot.garden, size).map(row => row.map(([text, tone]) => [text, tone === undefined ? null : names.get(tone)])) }))
console.log(JSON.stringify({ frames }))
