// The empty pane's garden: a small gardener tending a braille fern while no agent runs. Everything here is plain
// drawing and planning with no engine calls, so register.tsx's timer plays it and a test can step it by hand.
import { CROZIER, FROND, MOSS, SECONDARY, SPROUT } from './tokens'
import type { Tone } from './tokens'

// Pacing in ms. Nothing changes faster than FRAME_MS, four frames a second at most, and most of the time the
// gardener just stands, so the pane is still for seconds at a time.
export const FRAME_MS = 250
const REST_MS = [3000, 8000]
const LOOK_MS = [1200, 2400]
const SIT_MS = [5000, 10000]
const SNIP_MS = [400, 300]
const LEAF_MS = 300
const LEAF_REST_MS = 2500
const POUR_MS = 300
const POURS = 9
const PERK_MS = 5000
// How often each behavior is picked after a rest. The same one never runs twice in a row.
const WEIGHTS = { stroll: 3, look: 2, sit: 1, trim: 2, water: 2 }

// The scene in cells: as large as the pane allows up to max, never drawn below min, and no taller than
// `aspect` of its width so a narrow pane gets a squat plant rather than a pole.
export const SCENE = { maxCells: 40, maxRows: 18, minCells: 16, minRows: 6, aspect: 0.55 }

// The gardener, facing right, in braille dots: `g` body, `e` an eye (a hole that hides what is behind it),
// `.` nothing. A round green body with a sprout on its head, two tall eyes, stubby arms and four legs.
const HEAD = ['......gg....', '.....gg.....', '......g.....', '.gggggggggg.', '.gggggggggg.']
const EYES = { open: ['.gggggeggeg.', '.gggggeggeg.', '.gggggeggeg.'], shut: ['.gggggggggg.', '.gggggeggeg.', '.gggggggggg.'] }
const TRUNK = ['gggggggggggg', '.gggggggggg.']
const LEGS = { stand: ['..g.g..g.g..', '..g.g..g.g..'], step: ['..g.g..g.g..', '...g.g..g.g.'] }
const GARDENER = { width: 12, height: 12 }
// Tools, anchored to the right of the body: `t` steel. Shears open and shut at the pinna tip, the can is held
// high with its spout tipped down, and drops fall from the spout to the ground.
const SHEARS = { snip: ['.t', 't.', '.t'], shut: ['..', 'tt', '..'] }
const CAN = ['.ttt....', 't...t...', 'ttttt...', 'tttttt..', 'ttttt.t.', '.......t']
const CAN_TOP = 0
// A cut leaf, as dots around where it is.
const LEAF = [[0, 0], [1, 0], [1, -1]] as const
// Where a walk ends, in dots: the shear blades just ahead of the body, the spout `aim` dots short of the base.
const SHEAR_REACH = GARDENER.width + 1
const SPOUT = { x: GARDENER.width + CAN[0]!.length - 1, y: CAN_TOP + CAN.length, aim: 3 }
const WALK_STEP = 1

// The fern, as fronds rising from one base: start angle in degrees (-90 is straight up), the total turn along
// the frond, its length as a share of the plant's height and its pinnae's size. The first frond reaches the top row.
const FRONDS = [
  { angle: -92, turn: 14, share: 0.98, pinnae: 1 },
  { angle: -108, turn: -46, share: 0.74, pinnae: 0.75 },
  { angle: -72, turn: 46, share: 0.7, pinnae: 0.75 },
  { angle: -128, turn: -78, share: 0.46, pinnae: 0.5 },
  { angle: -50, turn: 78, share: 0.44, pinnae: 0.5 },
]
// Pinnae: every `gap` dots from `from` of the way up, alternating sides at `spread` degrees off the rachis,
// longest `longest` of the plant's height at the base. Past `young` of a frond's length they are new, in sprout.
const PINNA = { from: 0.1, gap: 4, spread: 62, longest: 0.16, young: 0.7, trimmed: 0.45 }
// The curled tip each frond ends in: dots in the curl, and how fast it winds.
const CURL = { dots: 6, turn: 55 }
// The young fiddlehead beside the base: its stem grows and its curl opens one stage per watering.
const FIDDLEHEAD = { offset: -0.16, angle: -98, share: 0.08, grow: 0.025, curl: 12, stages: 4 }
// A watered fern perks up: every frond's turn is scaled by this while it lasts.
const PERK = 0.6
// The gardener's outline: plant dots this close to it are cleared, so it reads in front of the fern.
const HALO = 1

// Layers, bottom first. A braille cell takes one color, the topmost of the dots in it.
const LAYERS: readonly Tone[] = [MOSS, FROND, SPROUT, CROZIER, FROND, SPROUT, SECONDARY, FROND]
const Z = { ground: 0, frond: 1, sprout: 2, crozier: 3, leaf: 4, drop: 5, tool: 6, gardener: 7 }

export type Pose = 'stand' | 'step' | 'blink' | 'sit' | 'nap' | 'snip' | 'shut' | 'pour'
export type Garden = {
  // The gardener's left edge, in dots from the scene's left.
  x: number
  facing: 1 | -1
  pose: Pose
  // The dot row the shears cut at, while trimming.
  cut?: number
  // The falling drops' phase while watering.
  drop?: number
  // A cut leaf on its way down, in dots.
  leaf?: { x: number; y: number }
  // Pinnae cut short and pinnae just regrown, by id.
  trimmed: number[]
  fresh: number[]
  growth: number
  isPerky: boolean
  last?: Behavior
}
export type Behavior = keyof typeof WEIGHTS
export type Size = { cells: number; rows: number }
export type Shot = { garden: Garden; ms: number }
// Rows of [text, token] runs. A run with no token is blank.
export type Art = ReadonlyArray<ReadonlyArray<readonly [string, Tone | undefined]>>

export const GARDEN: Garden = { x: 8, facing: 1, pose: 'stand', trimmed: [], fresh: [], growth: 1, isPerky: false }

// The largest scene that fits `cells` across and `rows` down, or none when even the smallest does not.
export function sceneSize(cells: number, rows: number): Size | undefined {
  const across = Math.min(SCENE.maxCells, cells)
  const down = Math.min(SCENE.maxRows, rows, Math.round(across * SCENE.aspect))
  return across >= SCENE.minCells && down >= SCENE.minRows ? { cells: across, rows: down } : undefined
}

// A seeded random source, so a test can replay the same afternoon.
export function seeded(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

type Dot = { x: number; y: number; z: number }
type Pinna = { id: number; dots: Dot[]; tip: { x: number; y: number } }

function dims(size: Size) {
  return { w: size.cells * 2, h: size.rows * 4 }
}

function line(x: number, y: number, angle: number, length: number, z: number, turn = 0): Dot[] {
  const out: Dot[] = []
  let a = angle
  for (let i = 0; i <= length; i++, a += turn) {
    out.push({ x: Math.round(x), y: Math.round(y), z })
    x += Math.cos((a * Math.PI) / 180)
    y += Math.sin((a * Math.PI) / 180)
  }
  return out
}

// The fern for a scene: its dots by layer and its pinnae by id.
export function plantOf(size: Size, garden: Pick<Garden, 'trimmed' | 'fresh' | 'growth' | 'isPerky'>) {
  const { w, h } = dims(size)
  const base = { x: Math.floor(w / 2), y: h - 2 }
  const height = h - 2
  const dots: Dot[] = []
  const pinnae: Pinna[] = []
  FRONDS.forEach((frond, f) => {
    const isMain = f === 0
    const length = Math.round(frond.share * height)
    const turn = (frond.turn * (garden.isPerky ? PERK : 1)) / Math.max(1, length)
    let [x, y, a] = [base.x, base.y, frond.angle]
    for (let s = 0, side = f % 2; isMain ? y > CURL.dots / 2 + 1 && s < 2 * height : s < length; s++, a += turn) {
      dots.push({ x: Math.round(x), y: Math.round(y), z: Z.frond })
      const share = s / Math.max(1, length)
      if (share >= PINNA.from && s % PINNA.gap === 0) {
        const id = f * 100 + s
        const isCut = garden.trimmed.includes(id)
        const full = Math.max(1, Math.round(PINNA.longest * frond.pinnae * height * (1 - share) ** 0.8))
        const angle = a + (side === 0 ? -PINNA.spread : PINNA.spread)
        const z = garden.fresh.includes(id) || share > PINNA.young ? Z.sprout : Z.frond
        const run = line(x, y, angle, isCut ? Math.max(1, Math.round(full * PINNA.trimmed)) : full, z).slice(1)
        const tip = line(x, y, angle, full, z).at(-1) ?? { x, y }
        pinnae.push({ id, dots: run, tip })
        dots.push(...run)
        side = 1 - side
      }
      x += Math.cos((a * Math.PI) / 180)
      y += Math.sin((a * Math.PI) / 180)
    }
    // The tip curls inward: toward the inside of the frond's own bend, tighter as it goes.
    const sign = frond.turn >= 0 ? 1 : -1
    dots.push(...line(x, y, a, CURL.dots, Z.crozier, sign * CURL.turn))
  })
  const stage = Math.min(FIDDLEHEAD.stages, garden.growth)
  const stem = Math.round((FIDDLEHEAD.share + FIDDLEHEAD.grow * stage) * height)
  const stalk = line(base.x + Math.round(FIDDLEHEAD.offset * w), base.y, FIDDLEHEAD.angle, stem, Z.frond)
  const top = stalk.at(-1) ?? base
  const curl = Math.max(3, FIDDLEHEAD.curl - stage * 2)
  dots.push(...stalk, ...line(top.x, top.y, FIDDLEHEAD.angle, curl, Z.crozier, 360 / curl - 4).slice(1))
  return { dots, pinnae, w, h }
}

// Pinnae the shears can reach from the ground: their tips at the gardener's arm height, inside the scene.
export function reachable(size: Size, garden: Garden) {
  const { pinnae, w, h } = plantOf(size, garden)
  const top = h - 1 - GARDENER.height
  return pinnae.filter(one => one.tip.y >= top + 1 && one.tip.y <= h - 4 && one.tip.x >= SHEAR_REACH + 1 && one.tip.x <= w - SHEAR_REACH - 2 && !garden.trimmed.includes(one.id))
}

function sprite(pose: Pose) {
  const eyes = pose === 'blink' || pose === 'nap' ? EYES.shut : EYES.open
  const legs = pose === 'sit' || pose === 'nap' ? [] : pose === 'step' ? LEGS.step : LEGS.stand
  return [...HEAD, ...eyes, ...TRUNK, ...legs]
}

// The left edges the gardener may stand at with its tools inside the scene.
function bounds(size: Size) {
  const { w } = dims(size)
  const tools = CAN[0]!.length
  return { min: tools, max: Math.max(tools, w - GARDENER.width - tools) }
}

function clamp(x: number, size: Size) {
  const { min, max } = bounds(size)
  return Math.min(max, Math.max(min, x))
}

// One frame of the scene as rows of braille runs, exactly `size` cells across and down.
export function drawGarden(garden: Garden, size: Size): Art {
  const { w, h } = dims(size)
  const { dots } = plantOf(size, garden)
  const grid = new Map<number, number>()
  const put = (x: number, y: number, z: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return
    const key = y * w + x
    if ((grid.get(key) ?? -1) <= z) grid.set(key, z)
  }
  // The ground: a moss line along the bottom dot row with a tuft every so often.
  for (let x = 0; x < w; x++) {
    put(x, h - 1, Z.ground)
    if (x % 7 === 2 || x % 11 === 5) put(x, h - 2, Z.ground)
  }
  for (const one of dots) put(one.x, one.y, one.z)
  const left = clamp(garden.x, size)
  const shape = sprite(garden.pose)
  const top = h - 1 - shape.length
  // Facing left mirrors the sprite and its tools around the body.
  const at = (dx: number) => (garden.facing === 1 ? left + dx : left + GARDENER.width - 1 - dx)
  // What stands in front of the fern. An eye is a hole, kept clear like the halo around everything here.
  const front: Dot[] = shape.flatMap((row, dy) => Array.from(row).flatMap((char, dx) => (char === '.' ? [] : [{ x: at(dx), y: top + dy, z: char === 'e' ? -1 : Z.gardener }])))
  const tool = (art: readonly string[], dx: number, y: number) =>
    art.forEach((row, ry) => Array.from(row).forEach((char, rx) => char === 't' && front.push({ x: at(dx + rx), y: y + ry, z: Z.tool })))
  if (garden.pose === 'snip' || garden.pose === 'shut') tool(SHEARS[garden.pose], GARDENER.width, (garden.cut ?? top + 8) - 1)
  if (garden.pose === 'pour' && garden.drop !== undefined) {
    tool(CAN, GARDENER.width, top + CAN_TOP)
    // Two drops at a time, falling from the spout to the ground and starting again.
    const fall = h - 1 - (top + SPOUT.y)
    for (const offset of [0, Math.ceil(fall / 2)]) front.push({ x: at(SPOUT.x), y: top + SPOUT.y + ((garden.drop + offset) % fall), z: Z.drop })
  }
  if (garden.leaf !== undefined) for (const [dx, dy] of LEAF) front.push({ x: garden.leaf.x + dx * garden.facing, y: garden.leaf.y + dy, z: Z.leaf })
  for (const one of front) {
    for (let dy = -HALO; dy <= HALO; dy++) {
      for (let dx = -HALO; dx <= HALO; dx++) if ((grid.get((one.y + dy) * w + one.x + dx) ?? Z.ground) > Z.ground) grid.delete((one.y + dy) * w + one.x + dx)
    }
  }
  for (const one of front) if (one.z >= 0) put(one.x, one.y, one.z)
  const rows: Array<Array<readonly [string, Tone | undefined]>> = []
  for (let cy = 0; cy < size.rows; cy++) {
    const runs: Array<[string, Tone | undefined]> = []
    for (let cx = 0; cx < size.cells; cx++) {
      let bits = 0
      let z = -1
      for (let col = 0; col < 2; col++) {
        for (let dot = 0; dot < 4; dot++) {
          const layer = grid.get((cy * 4 + dot) * w + cx * 2 + col)
          if (layer === undefined) continue
          bits |= BITS[col]![dot]!
          z = Math.max(z, layer)
        }
      }
      const tone = bits === 0 ? undefined : LAYERS[z]
      const text = bits === 0 ? ' ' : String.fromCharCode(BRAILLE + bits)
      const last = runs.at(-1)
      if (last !== undefined && last[1] === tone) last[0] += text
      else runs.push([text, tone])
    }
    rows.push(runs)
  }
  return rows
}

const BRAILLE = 0x2800
const BITS = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
]

function between(range: readonly number[], random: () => number) {
  const [low = 0, high = low] = range
  return Math.round(low + (high - low) * random())
}

// Walks one dot a frame to `target`, facing the way it goes, its legs taking turns.
function walk(garden: Garden, target: number): Shot[] {
  const shots: Shot[] = []
  const facing = target < garden.x ? -1 : 1
  let g: Garden = { ...garden, facing }
  while (g.x !== target) {
    g = { ...g, x: g.x + facing * Math.min(WALK_STEP, Math.abs(target - g.x)), pose: g.pose === 'step' ? 'stand' : 'step' }
    shots.push({ garden: g, ms: FRAME_MS })
  }
  if (g.pose !== 'stand') shots.push({ garden: { ...g, pose: 'stand' }, ms: FRAME_MS })
  return shots
}

function after(shots: Shot[], garden: Garden) {
  return shots.at(-1)?.garden ?? garden
}

// A quiet stand with one blink somewhere in it.
function rest(garden: Garden, random: () => number): Shot[] {
  const g: Garden = { ...garden, pose: 'stand' }
  const total = between(REST_MS, random)
  const first = Math.round(total * (0.3 + 0.4 * random()))
  return [
    { garden: g, ms: first },
    { garden: { ...g, pose: 'blink' }, ms: FRAME_MS },
    { garden: g, ms: Math.max(FRAME_MS, total - first) },
  ]
}

function stroll(garden: Garden, size: Size, random: () => number): Shot[] {
  const { min, max } = bounds(size)
  const target = Math.round(min + (max - min) * random())
  return walk(garden, Math.abs(target - garden.x) < 6 ? clamp(garden.x + (garden.x > (min + max) / 2 ? -10 : 10), size) : target)
}

function look(garden: Garden, random: () => number): Shot[] {
  const away: Garden = { ...garden, facing: garden.facing === 1 ? -1 : 1, pose: 'stand' }
  return [
    { garden: away, ms: between(LOOK_MS, random) },
    { garden: { ...away, pose: 'blink' }, ms: FRAME_MS },
    { garden: { ...garden, pose: 'stand' }, ms: between(LOOK_MS, random) },
  ]
}

function sit(garden: Garden, random: () => number): Shot[] {
  const g: Garden = { ...garden, pose: 'sit' }
  return [
    { garden: g, ms: between(SIT_MS, random) },
    { garden: { ...g, pose: 'nap' }, ms: Math.round(between(SIT_MS, random) / 2) },
    { garden: g, ms: between(LOOK_MS, random) },
    { garden: { ...g, pose: 'stand' }, ms: FRAME_MS },
  ]
}

// Walks up to a low pinna, snips it twice, and watches the cut leaf fall and lie on the ground a while.
function trim(garden: Garden, size: Size, random: () => number): Shot[] {
  const choices = reachable(size, garden)
  const pinna = choices[Math.floor(random() * choices.length)]
  if (pinna === undefined) return stroll(garden, size, random)
  const facing = pinna.tip.x < garden.x + GARDENER.width / 2 ? -1 : 1
  const target = clamp(facing === 1 ? pinna.tip.x - SHEAR_REACH : pinna.tip.x + SHEAR_REACH - GARDENER.width + 1, size)
  const walked = walk({ ...garden, fresh: [] }, target)
  const there: Garden = { ...after(walked, garden), facing, cut: pinna.tip.y }
  const shots: Shot[] = [...walked]
  for (const [i, ms] of [...SNIP_MS, ...SNIP_MS].entries()) shots.push({ garden: { ...there, pose: i % 2 === 0 ? 'snip' : 'shut' }, ms })
  const cut: Garden = { ...there, pose: 'stand', cut: undefined, trimmed: [...there.trimmed, pinna.id] }
  const { h } = dims(size)
  for (let y = pinna.tip.y, i = 0; y < h - 2; y = Math.min(h - 2, y + 2), i++) {
    shots.push({ garden: { ...cut, leaf: { x: pinna.tip.x + (i % 2 === 0 ? 0 : facing), y } }, ms: LEAF_MS })
  }
  shots.push({ garden: { ...cut, leaf: { x: pinna.tip.x, y: h - 2 } }, ms: LEAF_REST_MS }, { garden: cut, ms: FRAME_MS })
  return shots
}

// Walks to the base with the can, pours, and the plant answers: cut pinnae grow back in sprout, else the
// young fiddlehead uncurls a stage, else the whole fern perks up for a few seconds.
function water(garden: Garden, size: Size): Shot[] {
  const { w } = dims(size)
  const base = Math.floor(w / 2)
  const facing = garden.x + GARDENER.width / 2 < base ? 1 : -1
  const target = clamp(facing === 1 ? base - SPOUT.aim - SPOUT.x : base + SPOUT.aim + SPOUT.x - GARDENER.width + 1, size)
  const walked = walk({ ...garden, fresh: [] }, target)
  const there: Garden = { ...after(walked, garden), facing }
  const pours = Array.from({ length: POURS }, (_, drop): Shot => ({ garden: { ...there, pose: 'pour', drop }, ms: POUR_MS }))
  const grown: Garden =
    there.trimmed.length > 0
      ? { ...there, fresh: there.trimmed, trimmed: [] }
      : there.growth < FIDDLEHEAD.stages
        ? { ...there, growth: there.growth + 1 }
        : { ...there, isPerky: true }
  const shots = [...walked, ...pours, { garden: { ...grown, pose: 'stand' as const }, ms: grown.isPerky ? PERK_MS : FRAME_MS * 4 }]
  return grown.isPerky ? [...shots, { garden: { ...grown, pose: 'blink', isPerky: false }, ms: FRAME_MS }] : shots
}

// The next behavior and the rest after it, as frames to show in turn. Every list ends standing still.
export function act(garden: Garden, size: Size, random: () => number): Shot[] {
  const names = (Object.keys(WEIGHTS) as Behavior[]).filter(name => name !== garden.last && (name !== 'trim' || reachable(size, garden).length > 0))
  const total = names.reduce((sum, name) => sum + WEIGHTS[name], 0)
  let pick = random() * total
  const name = names.find(one => (pick -= WEIGHTS[one]) < 0) ?? 'stroll'
  const g: Garden = { ...garden, x: clamp(garden.x, size), last: name, isPerky: false, pose: 'stand' }
  const shots =
    name === 'stroll' ? stroll(g, size, random) : name === 'look' ? look(g, random) : name === 'sit' ? sit(g, random) : name === 'trim' ? trim(g, size, random) : water(g, size)
  return [...shots, ...rest(after(shots, g), random)]
}
