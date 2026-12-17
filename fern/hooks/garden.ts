// The pane's garden: a gardener tending a big braille fern in a small world that fills the whole pane, the fern as
// tall as the context window is full and wilting as it nears full, and his crew of friends helping him grow it on
// the same ground while subagents run, each with a sprig of its milestones beside it and a thought over its head.
// Everything here is plain drawing and planning with no engine calls, so register.tsx's timer plays it and a test
// can step it by hand. The ground, the fern and every sprite are worked out once and kept, so a frame copies the
// still scene and stamps only what moves on top.
import { ASH, BUDDY, CREW, CROZIER, DIM, EMBER, FROND, MOSS, SECONDARY, SPROUT, STRAW, cellsOf, fit } from './tokens'
import type { Tone } from './tokens'
import { CHEER_MS as LEAF_CHEER_MS, CREW_MS } from './crew'
import type { Build, Crew, Mate, Pose } from './crew'
import { cloudOf, placeBubbles } from './thoughts'
import type { Asker, Box } from './thoughts'

// Pacing in ms. While something happens the scene moves at up to eight frames a second. Between behaviors the
// gardener rests for seconds with nothing moving but a blink, so the pane is still most of the time.
export const FRAME_MS = 125
const REST_MS = [6000, 12000]
const BLINK_MS = 160
const LOOK_MS = [1400, 2600]
const SIT_MS = [4000, 7000]
const NAP_MS = [9000, 15000]
const ZZ_MS = 700
const SNIP_MS = 180
const LAND_MS = 3000
const HAPPY_MS = 1600
const PERK_MS = 4000
const RAIN_STEPS = [30, 44]
const RAIN_MS = 150
const FLY_MS = 160
const HOVER_MS = 420
const LEAF_MS = 220
const PAT_MS = 180
const UNROLL_MS = 260
const STEAM_MS = 220
const SIP_MS = [1600, 2400]
const READ_MS = [2200, 3400]
const PAGE_MS = 170
const SWEEP_MS = 150
const HUM_MS = 230
const GAZE_MS = [2200, 3600]
const WOBBLE_MS = 140
const CHEER_MS = 220
// The pod: once the garden has been on screen this long it may set on a frond, at this chance after each
// behavior, at most once a session. After each behavior it may swell a stage, and it falls when ripe.
export const POD_MS = 6 * 60 * 1000
const POD_CHANCE = 0.4
const POD_GROWTH = 0.5
export const RIPE = 5
// How often each behavior is picked after a rest. The same one never runs twice in a row.
// Sip is picked only while a full cup waits on the ground, and then often, so tea is usually drunk soon after.
// Peek is picked only while a pod hangs on the fern. Buddy is never picked: it plays when the pod is ripe. Prune is
// never picked either: it plays when the context window is compacted or cleared.
const WEIGHTS = { stroll: 3, look: 2, trim: 2, water: 2, mist: 1, unroll: 3, sit: 2, stretch: 1, firefly: 2, pat: 1, rain: 1, leaf: 1, tea: 2, sip: 8, read: 2, sweep: 2, hum: 2, stargaze: 1, peek: 6, buddy: 0, prune: 0 }
// While the fern wilts, these are picked more often, by up to this much more when it is all gray.
const WILT_WEIGHTS: Partial<Record<keyof typeof WEIGHTS, number>> = { water: 2, mist: 1, leaf: 3 }
// The chance, at each new behavior, that an outer frond's tip dries out and wants trimming.
const DRY_CHANCE = 0.3
// The chances, at each new behavior, that a leaflet or two has dropped by the fern, that a swept pile is gone, and
// that a finished tea set has been cleared away.
const LITTER_CHANCE = 0.25
const PILE_GONE = 0.35
const TEA_GONE = 0.4

// The scene takes the whole pane body when it is at least this big, and the big gardener from `bigCells` by `bigRows`.
export const SCENE = { minCells: 16, minRows: 7, bigCells: 30, bigRows: 20 }

// The fern's height is the context window's fill: at 0% a shrub this share of the tallest fern the scene holds, at
// 100% that tallest fern, and never under `SHRUB_DOTS` dots.
export const SHRUB = 0.1
const SHRUB_DOTS = 6
// Wilting: from `from` percent of the context window the fern starts to droop, crisp to straw and drop leaflets, and
// by `full` percent it is shrivelled and all ash.
export const WILT = { from: 75, full: 95 }
// The fern shown eases toward the context window's a step of each every EASE_MS: a hundredth of its height, two a
// second, and a twentieth of its wilt. Shown heights and wilts are kept to these steps, so a scene is drawn once for
// each.
export const EASE_MS = 500
const TALL_STEP = 0.01
const WILT_STEP = 0.05
// A pod sets only on a fern this tall and not wilting, and a fern under this height is young.
const POD_TALL = 0.5
const YOUNG_TALL = 0.4
// A pruning cuts the fern down in a cut for every `CUT_SHARE` of height it loses, at least two and at most four.
const CUT_SHARE = 0.2
const CUTS = [2, 4]

export type Behavior = keyof typeof WEIGHTS
export const BEHAVIORS = Object.keys(WEIGHTS) as Behavior[]
export type Size = { cells: number; rows: number }
type P = { x: number; y: number }

export type Legs = 'stand' | 'stride' | 'pass' | 'reach' | 'sit' | 'kneel'
export type Face = 'open' | 'blink' | 'happy' | 'sleepy' | 'asleep' | 'sip' | 'worried'
export type Arms = 'rest' | 'swing' | 'swang' | 'up' | 'palm' | 'carry' | 'pour' | 'mist' | 'push' | 'lap' | 'sip' | 'wave' | 'wag' | 'hug' | 'hold'
export type Tool = 'shears' | 'snip' | 'hedge' | 'shut' | 'can' | 'pour' | 'mister' | 'pot' | 'tip' | 'cup' | 'full' | 'book' | 'page' | 'closed' | 'broom'
export type Gardener = {
  // The body's left edge in dots, or -1 for its spot beside the fern.
  x: number
  facing: 1 | -1
  legs: Legs
  face: Face
  // Where its eyes look, each -1, 0 or 1: back or ahead, up or down.
  gx: number
  gy: number
  arms: Arms
  // While its arms hold something at a spot: that spot in scene dots, the tool's working end on it.
  hand?: P
  tool?: Tool
  // The head sprout's sway, -1 back to 1 forward.
  lean: number
  // How many dots it is off the ground in a jump.
  hop?: number
}
export type Fern = {
  // Fronds cut short, as [frond, dots kept along it].
  cut: Array<[number, number]>
  // A frond whose tip has dried, as [frond, dot it dries from].
  dry?: [number, number]
  // Fronds just regrown, their new growth in sprout.
  fresh: number[]
  // The young fiddlehead: 0 tightly curled, 1 open into a young frond.
  fiddle: number
  // Fronds grown from fiddleheads so far.
  grown: number
  // 0 to 1, how far the fronds lift after a drink.
  perk: number
  sway: number
  dew: boolean
  // Seedlings patted into the soil, by x in dots.
  seeds: number[]
  // Its height as a share of the tallest fern the scene holds, and how far it has wilted, 0 green to 1 all ash.
  tall: number
  wilt: number
}
export type Fly = P & { glow: number }
// Something set down on the ground: its art's first column at x, top row at y, drawn the way it faced.
export type Prop = P & { facing: 1 | -1 }
export type Piece = { frond: number; from: number; x: number; y: number; turn: number; isDry: boolean }
// A leaflet in the air or on the ground: green, crisped to straw as the fern wilts, or an ash clipping.
export type Leaflet = P & { turn: number; tone?: 'straw' | 'ash' }
// The pod on a frond: which frond and what share along it it hangs, its stage from 1 to ripe, and its swing. Once it
// lets go, `fall` is its middle in scene dots, `isSquashed` while it lands and `open` how far it has cracked.
export type Pod = { frond: number; at: number; stage: number; wobble: number; fall?: P; isSquashed?: boolean; open?: number }
export type Garden = {
  me: Gardener
  fern: Fern
  // Water in the air: mist, one dot each, and the can's stream and rain, two dot streaks.
  drops: P[]
  rain: P[]
  splashes: P[]
  flies: Fly[]
  // A cut frond on its way down or lying on the ground.
  piece?: Piece
  // A leaflet drifting down, and clippings falling from a pruning.
  leaf?: Leaflet
  clips: Leaflet[]
  specks: P[]
  // Steam curling up from the teapot or cup, notes drifting up from a hum, and a shooting star's trail.
  steam: P[]
  notes: P[]
  shoot: P[]
  // The nap's rising z, by step.
  zz?: number
  // Left on the ground between behaviors: the teapot and cup, fallen leaflets, and the pile they were swept into.
  pot?: Prop
  cup?: Prop & { isFull: boolean }
  litter: Leaflet[]
  pile?: P
  // The pod while it grows and falls, the orange buddy that pops out of it, and whether that has happened yet.
  pod?: Pod
  buddy?: Gardener
  isBudded?: boolean
  // Sparkles and a heart over the two of them.
  sparks: P[]
  heart?: P
  // How long the garden has been on screen, in ms, once this frame has shown.
  age: number
  last?: Behavior
  // While a pruning is due or under way: the context window's fill the fresh shrub grows back from.
  prune?: number
}
export type Shot = { garden: Garden; ms: number }
// Rows of [text, token] runs. A run with no token is blank.
export type Art = ReadonlyArray<ReadonlyArray<readonly [string, Tone | undefined]>>

const ME: Gardener = { x: -1, facing: 1, legs: 'stand', face: 'open', gx: 0, gy: 0, arms: 'rest', lean: 0 }
export const GARDEN: Garden = {
  me: ME,
  fern: { cut: [], fresh: [], fiddle: 0.25, grown: 0, perk: 0, sway: 0, dew: false, seeds: [], tall: 1, wilt: 0 },
  drops: [],
  rain: [],
  splashes: [],
  flies: [],
  clips: [],
  specks: [],
  steam: [],
  notes: [],
  shoot: [],
  litter: [],
  sparks: [],
  age: 0,
}

// The scene for a pane body `cells` across and `rows` down: all of it, or none when even the smallest does not fit.
export function sceneSize(cells: number, rows: number): Size | undefined {
  return cells >= SCENE.minCells && rows >= SCENE.minRows ? { cells, rows } : undefined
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

// Layers, bottom first. A braille cell takes the color of the topmost dot in it. A cell holding anything from
// `ACTOR` up shows only those dots, so the gardener, its tools and what moves always read in front of the plant.
// The crew's bodies take one layer for each of its colors, `friend` the first, under the big gardener's.
const Z = { soil: 1, stone: 2, moon: 3, mound: 4, back: 5, withered: 6, front: 7, young: 8, crozier: 9, dew: 10, seed: 11, straw: 12, ash: 13, piece: 20, dry: 21, prop: 22, pod: 23, friend: 24, body: 32, buddy: 33, leaf: 34, tool: 35, water: 36, glow: 37, fly: 38, speck: 39, steam: 40, note: 41, shoot: 42, crisp: 43, clip: 44 } as const
const LAYER_TONES: Readonly<Record<number, Tone>> = {
  [Z.soil]: MOSS,
  [Z.stone]: DIM,
  [Z.moon]: SECONDARY,
  [Z.mound]: MOSS,
  [Z.back]: MOSS,
  [Z.withered]: DIM,
  [Z.front]: FROND,
  [Z.young]: SPROUT,
  [Z.crozier]: CROZIER,
  [Z.dew]: SPROUT,
  [Z.seed]: SPROUT,
  [Z.straw]: STRAW,
  [Z.ash]: ASH,
  [Z.piece]: FROND,
  [Z.dry]: DIM,
  [Z.prop]: SECONDARY,
  [Z.pod]: BUDDY,
  ...Object.fromEntries(CREW.map((tone, i) => [Z.friend + i, tone])),
  [Z.body]: FROND,
  [Z.buddy]: BUDDY,
  [Z.leaf]: SPROUT,
  [Z.tool]: SECONDARY,
  [Z.water]: SPROUT,
  [Z.glow]: FROND,
  [Z.fly]: SPROUT,
  [Z.speck]: DIM,
  [Z.steam]: DIM,
  [Z.note]: SPROUT,
  [Z.shoot]: SECONDARY,
  [Z.crisp]: STRAW,
  [Z.clip]: ASH,
}
const TONES: ReadonlyArray<Tone | undefined> = Array.from({ length: Z.clip + 1 }, (_, z) => LAYER_TONES[z])
// The fern's own layers, which wilting turns to straw and ash.
const PLANT: ReadonlySet<number> = new Set([Z.back, Z.withered, Z.front, Z.young, Z.crozier, Z.dew])
const ACTOR = Z.piece
// Plant dots this close to the gardener or its tools are cleared, so it never melts into a frond of the same green.
const HALO = 1

// The gardener, in braille dots, facing right: `g` frond, `s` sprout leaf, `.` nothing. A round green body with a
// sprout on its head, eyes and a mouth cut out of it, two legs and arms drawn from the shoulder to wherever the
// hand is. Two sizes share every pose, so a small pane gets the small one doing the same things.
type ToolArt = { art: readonly string[]; grip: P; hot: P }
type Kit = {
  body: readonly string[]
  w: number
  eyes: readonly P[]
  faces: Readonly<Record<Face, readonly P[]>>
  mouth: P
  mouths: Readonly<Record<Face, readonly P[]>>
  legs: Readonly<Record<Legs, readonly string[]>>
  shoulder: { front: P; back: P }
  hands: Readonly<Record<Exclude<Arms, 'hold'>, { front: P; back: P }>>
  thick: number
  sprout: { art: readonly string[]; x: number }
  tools: Readonly<Record<Tool, ToolArt>>
  // A heap of swept leaves, a music note and a heart, in dots.
  pile: readonly string[]
  note: readonly string[]
  heart: readonly string[]
  // The ripe pod's radius in dots.
  pod: number
  // How far the front hand reaches ahead when it holds a tool at something, and up and down from the shoulder.
  reach: number
  up: number
  down: number
  // Where its eyes look from, where the nap's first z floats, and how many dots a fiddlehead's curl takes.
  eye: P
  zz: P
  curl: number
}

const pts = (...xy: number[]) => Array.from({ length: xy.length / 2 }, (_, i) => ({ x: xy[i * 2] ?? 0, y: xy[i * 2 + 1] ?? 0 }))
const both = (fx: number, fy: number, bx: number, by: number) => ({ front: { x: fx, y: fy }, back: { x: bx, y: by } })

// Tips a tool forward around its grip, for pouring.
function tilt(tool: ToolArt, slope: number): ToolArt {
  const shift = (x: number) => Math.round((x - tool.grip.x) * slope)
  const width = Math.max(...tool.art.map(row => row.length))
  const shifts = Array.from({ length: width }, (_, x) => shift(x))
  const lift = Math.min(0, ...shifts)
  const rows = tool.art.length + Math.max(0, ...shifts) - lift
  const out = Array.from({ length: rows }, () => Array.from({ length: width }, () => '.'))
  tool.art.forEach((row, y) => Array.from(row).forEach((char, x) => char !== '.' && (out[y + shift(x) - lift]![x] = char)))
  return { art: out.map(row => row.join('')), grip: { x: tool.grip.x, y: tool.grip.y - lift }, hot: { x: tool.hot.x, y: tool.hot.y + shift(tool.hot.x) - lift } }
}

const BIG_CAN: ToolArt = { art: ['...ttt.......', '..t...t......', '.ttttttt...tt', '.t.....t..t..', '.t.....ttt...', '.t.....t.....', '.ttttttt.....'], grip: { x: 4, y: 0 }, hot: { x: 12, y: 2 } }
const SMALL_CAN: ToolArt = { art: ['.tt....', 't..t...', 'tttt..t', 'tttt.t.', 'ttttt..'], grip: { x: 1, y: 0 }, hot: { x: 6, y: 2 } }
// The teapot is held by its handle, its spout the working end. The cup by its handle, its rim the working end.
const BIG_POT: ToolArt = { art: ['.....tt.....', '...tttttt...', 'tt.tttttt..t', 't.tttttttt.t', 't.ttttttttt.', '.ttttttttt..', '...tttttt...'], grip: { x: 0, y: 2 }, hot: { x: 11, y: 2 } }
const SMALL_POT: ToolArt = { art: ['..tt...', 't.ttt.t', 'tttttt.', '.tttt..'], grip: { x: 0, y: 1 }, hot: { x: 6, y: 1 } }

const BIG: Kit = {
  body: [
    '.......gggggg.......',
    '.....gggggggggg.....',
    '...gggggggggggggg...',
    '..gggggggggggggggg..',
    '.gggggggggggggggggg.',
    '.gggggggggggggggggg.',
    'gggggggggggggggggggg',
    'gggggggggggggggggggg',
    'gggggggggggggggggggg',
    'gggggggggggggggggggg',
    'gggggggggggggggggggg',
    'gggggggggggggggggggg',
    '.gggggggggggggggggg.',
    '.gggggggggggggggggg.',
    '..gggggggggggggggg..',
    '...gggggggggggggg...',
    '.....gggggggggg.....',
  ],
  w: 20,
  eyes: pts(9, 8, 13, 8),
  faces: {
    open: pts(0, 0, 1, 0, 0, 1, 1, 1, 0, 2, 1, 2),
    blink: pts(0, 2, 1, 2),
    happy: pts(0, 0, 1, 0, -1, 1, 2, 1),
    sleepy: pts(0, 1, 1, 1, 0, 2, 1, 2),
    asleep: pts(-1, 1, 0, 2, 1, 2, 2, 1),
    sip: pts(0, 0, 1, 0, -1, 1, 2, 1),
    worried: pts(1, 0, 0, 1, 1, 1, 0, 2, 1, 2),
  },
  mouth: { x: 10, y: 12 },
  mouths: {
    open: [],
    blink: [],
    happy: pts(0, 0, 1, 1, 2, 1, 3, 0),
    sleepy: [],
    asleep: pts(1, 1, 2, 1),
    sip: [],
    worried: pts(0, 1, 1, 0, 2, 0, 3, 1),
  },
  legs: {
    stand: ['......gg....gg......', '......gg....gg......', '......ggg...ggg.....'],
    stride: ['.....gg......gg.....', '....gg........gg....', '....ggg.......ggg...'],
    pass: ['.......gg..gg.......', '......gg...gg.......', '.....gg....gg.......', '...........ggg......'],
    reach: ['.......gg..gg.......', '.......gg...gg......', '.......gg....gg.....', '.......ggg..........'],
    sit: ['..............ggg...', '..........ggggggg...'],
    kneel: ['......gg....gggg....', '.ggggg.........gg...'],
  },
  shoulder: { front: { x: 16, y: 10 }, back: { x: 3, y: 10 } },
  hands: {
    rest: both(20, 13, -1, 13),
    swing: both(21, 11, -2, 14),
    swang: both(19, 14, 0, 11),
    up: both(17, -5, 2, -5),
    palm: both(23, 5, -1, 13),
    carry: both(21, 11, -1, 13),
    pour: both(23, -1, -1, 13),
    mist: both(22, 4, -1, 13),
    push: both(22, 12, 20, 10),
    lap: both(15, 15, 6, 15),
    sip: both(10, 12, 6, 15),
    wave: both(22, -2, -1, 13),
    wag: both(19, -4, -1, 13),
    hug: both(23, 8, 1, 12),
  },
  thick: 2,
  sprout: { art: ['.ss......ss.', 'ssss....ssss', '.ssss..ssss.', '...ssggss...', '.....gg.....', '.....gg.....'], x: 4 },
  tools: {
    shears: { art: ['.......tt', '.....tt..', 'ttt.t....', '...t.....', 'ttt.t....', '.....tt..', '.......tt'], grip: { x: 1, y: 3 }, hot: { x: 7, y: 3 } },
    snip: { art: ['.........', '.........', 'ttt......', '...tttttt', 'ttt......', '.........', '.........'], grip: { x: 1, y: 3 }, hot: { x: 7, y: 3 } },
    hedge: { art: ['...........tt', '.........tt..', '.......tt....', 'tttt.tt......', '....t........', 'tttt.tt......', '.......tt....', '.........tt..', '...........tt'], grip: { x: 1, y: 4 }, hot: { x: 9, y: 4 } },
    shut: { art: ['tttt.........', '....ttttttttt', 'tttt.........'], grip: { x: 1, y: 1 }, hot: { x: 9, y: 1 } },
    can: BIG_CAN,
    pour: tilt(BIG_CAN, 0.45),
    mister: { art: ['..tttt', '..tt..', '.tttt.', 't.tt..', '.tttt.', '.tttt.', '.tttt.'], grip: { x: 0, y: 3 }, hot: { x: 5, y: 0 } },
    pot: BIG_POT,
    tip: tilt(BIG_POT, 0.5),
    cup: { art: ['..t...t', 'tt.t..t', 't..t..t', '.tt.tt.'], grip: { x: 0, y: 1 }, hot: { x: 5, y: 0 } },
    full: { art: ['..ttttt', 'tt.tttt', 't..tttt', '.tt.tt.'], grip: { x: 0, y: 1 }, hot: { x: 5, y: 0 } },
    book: { art: ['ttt...ttt', 'tttt.tttt', 'tttt.tttt', '.ttt.ttt.'], grip: { x: 4, y: 3 }, hot: { x: 4, y: 0 } },
    page: { art: ['.....t...', '.....tt..', 'tttt.ttt.', '.ttt.ttt.'], grip: { x: 4, y: 3 }, hot: { x: 4, y: 0 } },
    closed: { art: ['.tttt.', 'tttttt', 'tttttt', 'tttttt'], grip: { x: 3, y: 3 }, hot: { x: 3, y: 0 } },
    broom: { art: ['t.......', '.t......', '..t.....', '...t....', '....t...', '....tt..', '...tttt.', '..tttttt', '.t.t.t.t'], grip: { x: 1, y: 1 }, hot: { x: 5, y: 8 } },
  },
  pile: ['...g.g...', '.ggggggg.', 'ggggggggg'],
  note: ['.tt', '.t.', 'tt.', 'tt.'],
  heart: ['.tt.tt.', 'ttttttt', 'ttttttt', '.ttttt.', '..ttt..', '...t...'],
  pod: 4,
  reach: 21,
  up: 18,
  down: 7,
  eye: { x: 11, y: 9 },
  zz: { x: 19, y: -4 },
  curl: 18,
}

const SMALL: Kit = {
  body: ['..gggggg..', '.gggggggg.', 'gggggggggg', 'gggggggggg', 'gggggggggg', '.gggggggg.', '..gggggg..'],
  w: 10,
  eyes: pts(4, 3, 6, 3),
  faces: { open: pts(0, 0, 0, 1), blink: pts(0, 1), happy: pts(0, 0), sleepy: pts(0, 1), asleep: pts(0, 1), sip: pts(0, 0), worried: pts(0, 1) },
  mouth: { x: 5, y: 5 },
  mouths: { open: [], blink: [], happy: pts(0, 0), sleepy: [], asleep: [], sip: [], worried: [] },
  legs: {
    stand: ['..g....g..', '..gg...gg.'],
    stride: ['.g.....g..', '.gg.....gg'],
    pass: ['...g..g...', '..g...g...', '......gg..'],
    reach: ['...g..g...', '...g...g..', '...gg.....'],
    sit: ['.....gggg.'],
    kneel: ['.ggg..gg..'],
  },
  shoulder: { front: { x: 8, y: 3 }, back: { x: 1, y: 3 } },
  hands: {
    rest: both(10, 5, -1, 5),
    swing: both(11, 4, -2, 5),
    swang: both(10, 6, -1, 4),
    up: both(9, -3, 0, -3),
    palm: both(12, 1, -1, 5),
    carry: both(11, 4, -1, 5),
    pour: both(11, 1, -1, 5),
    mist: both(11, 1, -1, 5),
    push: both(11, 5, 10, 4),
    lap: both(7, 6, 3, 6),
    sip: both(5, 4, 3, 6),
    wave: both(11, -2, -1, 5),
    wag: both(10, -3, -1, 5),
    hug: both(12, 3, 0, 5),
  },
  thick: 1,
  sprout: { art: ['s...s', 'ss.ss', '..g..'], x: 2 },
  tools: {
    shears: { art: ['..t', 'tt.', '..t'], grip: { x: 0, y: 1 }, hot: { x: 2, y: 1 } },
    snip: { art: ['...', 'ttt', '...'], grip: { x: 0, y: 1 }, hot: { x: 2, y: 1 } },
    hedge: { art: ['....tt', '..tt..', 'tt....', '..tt..', '....tt'], grip: { x: 0, y: 2 }, hot: { x: 4, y: 2 } },
    shut: { art: ['tttttt'], grip: { x: 0, y: 0 }, hot: { x: 4, y: 0 } },
    can: SMALL_CAN,
    pour: tilt(SMALL_CAN, 0.5),
    mister: { art: ['.tt', 'tt.', 'tt.'], grip: { x: 0, y: 1 }, hot: { x: 2, y: 0 } },
    pot: SMALL_POT,
    tip: tilt(SMALL_POT, 0.5),
    cup: { art: ['.t.t', 'tttt', '.tt.'], grip: { x: 0, y: 1 }, hot: { x: 2, y: 0 } },
    full: { art: ['.ttt', 'tttt', '.tt.'], grip: { x: 0, y: 1 }, hot: { x: 2, y: 0 } },
    book: { art: ['tt.tt', 'tt.tt'], grip: { x: 2, y: 1 }, hot: { x: 2, y: 0 } },
    page: { art: ['..t..', 'tt.tt'], grip: { x: 2, y: 1 }, hot: { x: 2, y: 0 } },
    closed: { art: ['ttt', 'ttt'], grip: { x: 1, y: 1 }, hot: { x: 1, y: 0 } },
    broom: { art: ['t...', '.t..', '..t.', '.ttt'], grip: { x: 0, y: 0 }, hot: { x: 2, y: 3 } },
  },
  pile: ['.g.g.', 'ggggg'],
  note: ['.t', '.t', 'tt'],
  heart: ['t.t', 'ttt', '.t.'],
  pod: 2,
  reach: 10,
  up: 6,
  down: 3,
  eye: { x: 5, y: 4 },
  zz: { x: 9, y: -2 },
  curl: 8,
}

// The gardener at its smallest, as the tip gardener `⢞⡳` draws it: a two dot sprout, a row of head, two eyes cut
// out of the row under it, two feet. A friend in a small pane is drawn with it. Its arms are a dot or two that show
// only when raised or reaching.
const TINY: Kit = {
  body: ['gggg', 'gggg'],
  w: 4,
  eyes: pts(1, 1, 2, 1),
  faces: { open: pts(0, 0), blink: [], happy: pts(0, 0), sleepy: [], asleep: [], sip: [], worried: pts(0, 0) },
  mouth: { x: 0, y: 0 },
  mouths: { open: [], blink: [], happy: [], sleepy: [], asleep: [], sip: [], worried: [] },
  legs: { stand: ['.gg.'], stride: ['g.g.'], pass: ['.g.g'], reach: ['.gg.'], sit: [], kneel: ['g..g'] },
  shoulder: { front: { x: 3, y: 1 }, back: { x: 0, y: 1 } },
  hands: {
    rest: both(3, 1, 0, 1),
    swing: both(3, 1, 0, 1),
    swang: both(3, 1, 0, 1),
    up: both(3, -1, 0, -1),
    palm: both(4, 0, 0, 1),
    carry: both(3, 1, 0, 1),
    pour: both(3, 1, 0, 1),
    mist: both(3, 1, 0, 1),
    push: both(4, 1, 0, 1),
    lap: both(3, 1, 0, 1),
    sip: both(3, 1, 0, 1),
    wave: both(4, -1, 0, 1),
    wag: both(4, 0, 0, 1),
    hug: both(4, 1, -1, 1),
  },
  thick: 1,
  sprout: { art: ['ss'], x: 1 },
  tools: SMALL.tools,
  pile: SMALL.pile,
  note: SMALL.note,
  heart: SMALL.heart,
  pod: 1,
  reach: 4,
  up: 2,
  down: 2,
  eye: { x: 1, y: 1 },
  zz: { x: 3, y: -1 },
  curl: 2,
}

// A friend is the gardener a size down: the small one beside the big gardener, the tiny one beside the small.
const FRIEND_KITS: Readonly<Record<Build, Kit>> = { mini: SMALL, tiny: TINY }
// Friends stand at least this many dots apart, room for the sprig each carries behind it, and at most this many
// work in a scene.
const STATION_GAP: Readonly<Record<Build, number>> = { mini: 4, tiny: 4 }
const FRIEND_LIMIT = 8
export type Station = { x: number; facing: 1 | -1 }

// The fern, as fronds from one crown: start angle in degrees (-90 is straight up), the total bend along it, its
// length as a share of the fern's height, its pinnae's size and where it leaves the crown. Back fronds are moss,
// front ones frond with new growth in sprout at the tips. Fiddleheads unroll into the slots, one after another.
// A narrow pane stands the fronds up, the low ones only `give` as much, so they still arch out near the ground.
type Spec = { isBack: boolean; angle: number; share: number; bend: number; pinnae: number; dx: number; give: number }
const spec = (isBack: boolean, angle: number, share: number, bend: number, pinnae: number, dx: number, give = 1): Spec => ({ isBack, angle, share, bend, pinnae, dx, give })
const FRONDS: readonly Spec[] = [
  spec(true, -128, 0.9, -84, 0.9, -1),
  spec(true, -52, 0.92, 84, 0.9, 1),
  spec(true, -106, 0.98, -60, 0.85, -0.4),
  spec(true, -76, 0.96, 58, 0.85, 0.4),
  spec(false, -160, 0.56, -66, 0.8, -1.2, 0.3),
  spec(false, -20, 0.58, 68, 0.8, 1.2, 0.3),
  spec(false, -118, 0.88, -80, 0.95, -0.6),
  spec(false, -62, 0.9, 78, 0.95, 0.6),
  spec(false, -96, 1, -46, 1, 0),
]
const SLOTS: readonly Spec[] = [
  spec(false, -82, 0.78, 40, 0.85, 0.2),
  spec(false, -108, 0.72, -50, 0.85, -0.2),
  spec(false, -70, 0.62, 60, 0.8, 0.5),
  spec(false, -122, 0.54, -64, 0.8, -0.6),
  spec(false, -92, 0.66, 18, 0.8, 0.1),
]
// Two croziers that stay curled by the crown, for the look of a fern still growing.
const CROZIERS: readonly Spec[] = [spec(false, -76, 0.16, 10, 0, 0.9), spec(false, -116, 0.11, -10, 0, -0.8)]
// Pinnae: every `gap` dots from `from` to `to` of the way along, alternating sides `spread` degrees off the rachis
// and sweeping toward the tip, longest `longest` of the fern's height a third of the way up.
const PINNA = { from: 0.18, to: 0.94, spread: 58, sweep: 0.08, longest: 0.13, gap: 3 }
// New growth: past these shares of a frond its rachis and pinnae are sprout.
const YOUNG = { front: 0.8, grown: 0.6, fresh: 0.5 }
// Wilting at full: a frond leaning a full right angle out bends this much more and leans out this many degrees
// more, an upright one hardly at all, so the outer fronds slump while the tallest stays up. Each is this much
// shorter, its pinnae this much shorter and curled in this much more, and this share of them crisped and fallen.
const DROOP = { bend: 0.8, lean: 18, shrink: 0.03, pinna: 0.3, curl: 0.1, fall: 0.45 }

type Line = P[]
type Shape = { spec: Spec; rachis: Line; pinnae: Array<{ at: number; line: Line }>; isGrown: boolean }
type Fiddle = { stem: Line; curl: Line; pinnae: Line[] }
type Layout = {
  key: string
  w: number
  h: number
  cells: number
  rows: number
  ground: number
  kit: Kit
  base: P
  fern: number
  crown: number
  mound: { w: number; h: number }
  // How upright the fronds stand (1 as drawn, less in a narrow pane) and how far x is pressed after that.
  k: number
  fx: number
  span: number
}

const rad = (deg: number) => (deg * Math.PI) / 180
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v))

function hash(x: number, y: number, salt: number) {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(salt, 982451653)) | 0
  n = Math.imul(n ^ (n >>> 13), 1274126177)
  return ((n ^ (n >>> 16)) >>> 0) / 2 ** 32
}

// The dots from a to b, rounded, with no gaps.
function segment(a: P, b: P): P[] {
  let [x, y] = [Math.round(a.x), Math.round(a.y)]
  const [x1, y1] = [Math.round(b.x), Math.round(b.y)]
  const [dx, dy] = [Math.abs(x1 - x), -Math.abs(y1 - y)]
  const [sx, sy] = [x < x1 ? 1 : -1, y < y1 ? 1 : -1]
  let err = dx + dy
  const out: P[] = []
  while (true) {
    out.push({ x, y })
    if (x === x1 && y === y1) return out
    const e2 = 2 * err
    if (e2 >= dy) {
      err += dy
      x += sx
    }
    if (e2 <= dx) {
      err += dx
      y += sy
    }
  }
}

function polyline(line: readonly P[]): P[] {
  if (line.length === 1) return [{ x: Math.round(line[0]!.x), y: Math.round(line[0]!.y) }]
  return line.slice(1).flatMap((p, i) => segment(line[i]!, p))
}

function profile(t: number) {
  return t < 0.3 ? 0.6 + (0.4 * t) / 0.3 : ((1 - t) / 0.7) ** 0.85
}

// A frond's rachis from the crown: one point a dot, the bend growing toward the tip. Perked up it stands taller
// and straighter, swayed it leans a little, and wilting it leans out and droops, its tip down to the soil at worst.
// Its x is pressed by the layout's `fx` so the fern fits the pane.
function grow(L: Layout, one: Spec, length: number, bend: number, perk: number, sway: number, wilt = 0): Line {
  const start = { x: L.base.x + one.dx * L.crown, y: L.base.y }
  const k = 1 - (1 - L.k) * one.give
  const side = one.angle < -90 ? -1 : 1
  const slump = wilt * Math.min(1, Math.abs(one.angle + 90) / 90)
  const total = bend * Math.sqrt(k) * (1 - 0.45 * perk) * (1 + DROOP.bend * slump) + sway * 7 * one.share
  const angle = -90 + (one.angle + 90) * k + side * DROOP.lean * slump
  let a = angle + (-90 - angle) * 0.1 * perk + sway * 2.5
  let [x, y] = [start.x, start.y]
  const out: Line = [{ ...start }]
  for (let i = 1; i <= length; i++) {
    a += total * (0.5 / length + i / (length * length))
    x += Math.cos(rad(a))
    y += Math.sin(rad(a))
    out.push({ x: start.x + (x - start.x) * L.fx, y: Math.min(y, L.ground - 1) })
  }
  return out
}

// Pinnae along a rachis for a fern `tall` dots high. Wilting they shorten and curl in, and some crisp and fall,
// which ones set by the frond's `salt`.
function pinnaeOf(rachis: Line, size: number, tall: number, wilt = 0, salt = 0, from = PINNA.from, to = PINNA.to) {
  const n = rachis.length - 1
  const longest = Math.max(1.5, tall * PINNA.longest * size) * (1 - DROOP.pinna * wilt)
  const out: Array<{ at: number; line: Line }> = []
  for (let i = PINNA.gap; i < n; i += PINNA.gap) {
    const t = i / n
    const length = Math.round(longest * profile(t))
    if (t < from || t > to || length < 1 || hash(salt, i, 31) < wilt * DROOP.fall) continue
    const [a, b, at] = [rachis[i - 1]!, rachis[i + 1]!, rachis[i]!]
    const tangent = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI
    let angle = tangent + ((i / PINNA.gap) % 2 === 0 ? -1 : 1) * PINNA.spread
    let [x, y] = [at.x, at.y]
    const line: Line = [{ x, y }]
    for (let k = 0; k < length; k++) {
      x += Math.cos(rad(angle))
      y += Math.sin(rad(angle))
      line.push({ x, y })
      angle += (tangent - angle) * (PINNA.sweep + DROOP.curl * wilt)
    }
    out.push({ at: i, line })
  }
  return out
}

function frondOf(L: Layout, one: Spec, tall: number, perk: number, sway: number, wilt: number, salt: number, isGrown = false): Shape {
  const length = Math.max(4, Math.round(one.share * tall * (1 + 0.04 * perk) * (1 - DROOP.shrink * wilt)))
  const rachis = grow(L, one, length, one.bend, perk, sway, wilt)
  return { spec: one, rachis, pinnae: pinnaeOf(rachis, one.pinnae, tall, wilt, salt), isGrown }
}

// A fiddlehead at a stage of unrolling: its stem lengthens and straightens, its crozier curl at the top winds
// looser and shorter, and past halfway young pinnae open along it. At 1 it is a young frond with no curl left.
function fiddleOf(L: Layout, one: Spec, stage: number, tall: number): Fiddle {
  const length = Math.max(2, Math.round(one.share * tall * (0.12 + 0.88 * stage ** 1.5)))
  const stem = grow(L, one, length, one.bend * stage, 0, 0)
  const dots = Math.round(L.kit.curl * (1 - stage))
  const curl: Line = []
  if (dots > 1) {
    const [tail, before] = [stem.at(-1)!, stem.at(-2) ?? stem.at(-1)!]
    let a = (Math.atan2(tail.y - before.y, tail.x - before.x) * 180) / Math.PI
    const sign = one.angle >= -90 ? 1 : -1
    let [x, y] = [tail.x, tail.y]
    for (let j = 0; j < dots; j++) {
      a += sign * (18 + (40 * j) / dots)
      x += Math.cos(rad(a))
      y += Math.sin(rad(a))
      curl.push({ x, y })
    }
  }
  const pinnae = stage > 0.45 ? pinnaeOf(stem, (0.75 * (stage - 0.45)) / 0.55, tall, 0, 0, 0.15, 0.9).map(one => one.line) : []
  return { stem, curl, pinnae }
}

const layouts = new Map<string, Layout>()

// Where everything sits for a scene: the ground two cell rows above the bottom (the caption's row), the fern on a
// mossy mound right of center, as tall as the sky allows and pressed across to fit.
function layoutOf(size: Size): Layout {
  const key = `${size.cells}x${size.rows}`
  const known = layouts.get(key)
  if (known !== undefined) return known
  const [w, h] = [size.cells * 2, size.rows * 4]
  const kit = size.cells >= SCENE.bigCells && size.rows >= SCENE.bigRows ? BIG : SMALL
  const ground = h - 4 - 4 * clamp(Math.round(size.rows / 16), 1, 2)
  const mound = { w: Math.max(8, Math.round(w * 0.2)), h: kit === BIG ? 5 : 2 }
  const base = { x: Math.round(w * 0.56), y: ground - mound.h }
  const sky = Math.max(2, Math.round(h * 0.06))
  const fern = Math.max(8, Math.round(Math.min(base.y - sky, w * 0.95)))
  const L: Layout = { key, w, h, cells: size.cells, rows: size.rows, ground, kit, base, fern, crown: mound.w * 0.12, mound, k: 1, fx: 1, span: 0 }
  // Stand the fronds up in a narrow pane, then press what is still too wide, so the widest fronds keep a little
  // ground clear at each side.
  const room = (side: number) => (side < 0 ? base.x : w - 1 - base.x) - w * 0.04
  const reach = (side: number) => {
    const all = [...FRONDS, ...SLOTS].map(one => frondOf(L, one, L.fern, 0, 0, 0, 0)).flatMap(one => [...one.rachis, ...one.pinnae.flatMap(p => p.line)])
    return Math.max(1, ...all.map(p => side * (p.x - base.x)))
  }
  const fits = () => reach(-1) <= room(-1) && reach(1) <= room(1)
  while (L.k > 0.4 && !fits()) L.k = Math.round((L.k - 0.05) * 100) / 100
  L.fx = Math.min(1, room(-1) / reach(-1), room(1) / reach(1))
  L.span = reach(-1) * L.fx
  layouts.set(key, L)
  return L
}

function bounds(L: Layout) {
  return { min: 2, max: Math.max(2, L.w - L.kit.w - 2) }
}

// Its spot: on the ground left of the fern, facing it.
function home(L: Layout) {
  const { min, max } = bounds(L)
  return clamp(Math.round(L.base.x - L.span * 0.5 - L.kit.w), min, max)
}

// The top of the soil where x stands: the ground, or the mound by the crown.
function surfaceAt(L: Layout, x: number) {
  const half = L.mound.w / 2
  const dx = x - L.base.x
  return Math.abs(dx) > half ? L.ground : L.ground - Math.round(L.mound.h * Math.sqrt(Math.max(0, 1 - (dx / half) ** 2)))
}

type FernShape = { fronds: Shape[]; fiddles: Array<{ fiddle: Fiddle; isGrowing: boolean }> }
const shapes = new Map<string, FernShape>()

// How tall the fern stands, in dots.
function tallOf(L: Layout, fern: Fern) {
  return Math.max(SHRUB_DOTS, Math.round(L.fern * fern.tall))
}

// The fern's lines for a state, kept for the few states a behavior passes through. Perk and sway are the fern's
// own unless a behavior asks for the fern at ease.
function fernShape(L: Layout, fern: Fern, perk = fern.perk, sway = fern.sway): FernShape {
  const { grown, fiddle, wilt } = fern
  const tall = tallOf(L, fern)
  const key = `${L.key}|${perk}|${sway}|${grown}|${fiddle}|${tall}|${wilt}`
  const known = shapes.get(key)
  if (known !== undefined) return known
  const slots = Math.min(grown, SLOTS.length)
  const fronds = [...FRONDS.map((one, i) => frondOf(L, one, tall, perk, sway, wilt, i)), ...SLOTS.slice(0, slots).map((one, i) => frondOf(L, one, tall, perk, sway, wilt, FRONDS.length + i, true))]
  const fiddles = [...CROZIERS.map(one => ({ fiddle: fiddleOf(L, one, 0.05, tall), isGrowing: false }))]
  const next = SLOTS[slots]
  if (next !== undefined) fiddles.push({ fiddle: fiddleOf(L, next, fiddle, tall), isGrowing: true })
  const shape = { fronds, fiddles }
  remember(shapes, key, shape, 24)
  return shape
}

function remember<T>(map: Map<string, T>, key: string, value: T, limit: number) {
  if (map.size >= limit) map.delete(map.keys().next().value as string)
  map.set(key, value)
}

type Grid = { w: number; h: number; z: Uint8Array }
function put(grid: Grid, x: number, y: number, z: number) {
  const [rx, ry] = [Math.round(x), Math.round(y)]
  if (rx < 0 || ry < 0 || rx >= grid.w || ry >= grid.h) return
  const at = ry * grid.w + rx
  if (grid.z[at]! < z) grid.z[at] = z
}

function stamp(grid: Grid, art: readonly string[], left: number, top: number, z: Readonly<Record<string, number>>) {
  art.forEach((row, y) => Array.from(row).forEach((char, x) => z[char] !== undefined && put(grid, left + x, top + y, z[char]!)))
}

const grounds = new Map<string, Uint8Array>()

// The moon's middle and size, and how deep the sky is, or nothing when the fern leaves no sky for it.
function moonOf(L: Layout) {
  const sky = L.base.y - L.fern - 2
  return sky >= 10 ? { x: Math.round(L.w * 0.16), y: Math.round(sky / 2), r: L.kit === BIG ? 5 : 3, sky } : undefined
}

// The ground: a moss line with tufts, a mossy mound under the fern, a stone and pebbles, specks of soil below, and
// any seedlings the gardener patted in.
function groundOf(L: Layout, seeds: readonly number[]) {
  const key = `${L.key}|${seeds.join(',')}`
  const known = grounds.get(key)
  if (known !== undefined) return known
  const { w, h, ground } = L
  const grid: Grid = { w, h, z: new Uint8Array(w * h) }
  const isBig = L.kit === BIG
  for (let x = 0; x < w; x++) {
    if (hash(x, ground, 1) > 0.06) put(grid, x, ground, Z.soil)
    const tuft = hash(x, 0, 2)
    if (tuft < 0.17) {
      const tall = 1 + Math.floor(hash(x, 1, 3) * (isBig ? 3 : 2))
      const lean = hash(x, 2, 4) < 0.5 ? -1 : 1
      for (let k = 1; k <= tall; k++) put(grid, x + (k === tall && tall > 1 ? lean : 0), ground - k, Z.soil)
    }
    for (let y = ground + 1; y < h; y++) {
      const isCaption = y >= h - 4
      if (hash(x, y, 5) < (isCaption ? 0.035 : 0.1)) put(grid, x, y, Z.soil)
      else if (!isCaption && hash(x, y, 6) < 0.008) stamp(grid, ['dd'], x, y, { d: Z.stone })
    }
  }
  const half = Math.round(L.mound.w / 2)
  for (let dx = -half; dx <= half; dx++) {
    const x = L.base.x + dx
    const top = surfaceAt(L, x)
    put(grid, x, top, Z.mound)
    for (let y = top + 1; y < ground; y++) if ((x + y) % 2 === 0 && hash(x, y, 7) < 0.75) put(grid, x, y, Z.mound)
  }
  const stone = isBig ? ['..ddd..', '.d...d.', 'd.....d'] : ['.dd.', 'd..d']
  const pebble = isBig ? ['.dd.', 'd..d'] : ['dd']
  stamp(grid, stone, Math.round(w * 0.08), ground - stone.length, { d: Z.stone })
  stamp(grid, pebble, Math.round(w * 0.9), ground - pebble.length, { d: Z.stone })
  if (isBig) stamp(grid, ['dd'], Math.round(w * 0.3), ground - 1, { d: Z.stone })
  for (const x of seeds) stamp(grid, isBig ? ['s.s', 'sgs', '.g.'] : ['s.s', '.s.'], x - 1, ground - (isBig ? 3 : 2), { s: Z.seed, g: Z.seed })
  // The sky over the fern: a thin crescent moon and a few faint stars, where there is room for them.
  const moon = moonOf(L)
  if (moon !== undefined) {
    const { r, sky } = moon
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const isIn = dx * dx + dy * dy <= r * r
        const isShadow = (dx - r * 0.55) ** 2 + (dy + r * 0.35) ** 2 <= r * r
        if (isIn && !isShadow) put(grid, moon.x + dx, moon.y + dy, Z.moon)
      }
    }
    for (let i = 0; i < Math.round((w * sky) / 220); i++) {
      const [x, y] = [Math.floor(hash(i, 1, 8) * w), 1 + Math.floor(hash(i, 2, 9) * (sky - 2))]
      if (Math.abs(x - moon.x) > r + 3 || Math.abs(y - moon.y) > r + 3) put(grid, x, y, Z.stone)
    }
  }
  remember(grounds, key, grid.z, 8)
  return grid.z
}

const stills = new Map<string, Uint8Array>()

// The still scene for a fern state: the ground, then the fern by layer, back fronds first.
function stillOf(L: Layout, fern: Fern) {
  const key = `${L.key}|${JSON.stringify(fern)}`
  const known = stills.get(key)
  if (known !== undefined) return known
  const grid: Grid = { w: L.w, h: L.h, z: groundOf(L, fern.seeds).slice() }
  const shape = fernShape(L, fern)
  const order = shape.fronds.map((_, i) => i).sort((a, b) => Number(shape.fronds[b]!.spec.isBack) - Number(shape.fronds[a]!.spec.isBack))
  for (const index of order) {
    const frond = shape.fronds[index]!
    const n = frond.rachis.length - 1
    const keep = fern.cut.find(([one]) => one === index)?.[1] ?? n + 1
    const dry = fern.dry?.[0] === index ? fern.dry[1] : n + 1
    const young = fern.fresh.includes(index) ? YOUNG.fresh : frond.isGrown ? YOUNG.grown : YOUNG.front
    const zOf = (i: number) => (i >= dry ? Z.withered : frond.spec.isBack ? Z.back : i / n > young ? Z.young : Z.front)
    const kept = frond.rachis.slice(0, Math.min(keep, n + 1))
    polyline(kept).forEach((p, i) => put(grid, p.x, p.y, zOf(Math.min(n, Math.round((i / Math.max(1, kept.length)) * kept.length)))))
    for (const pinna of frond.pinnae) {
      if (pinna.at >= keep) continue
      const z = zOf(pinna.at)
      for (const p of polyline(pinna.line).slice(1)) put(grid, p.x, p.y, z)
      if (fern.dew && !frond.spec.isBack && (pinna.at / PINNA.gap) % 3 === 1) put(grid, pinna.line.at(-1)!.x, pinna.line.at(-1)!.y + 1, Z.dew)
    }
  }
  for (const { fiddle } of shape.fiddles) {
    for (const p of polyline(fiddle.stem)) put(grid, p.x, p.y, Z.young)
    for (const line of fiddle.pinnae) for (const p of polyline(line).slice(1)) put(grid, p.x, p.y, Z.young)
    if (fiddle.curl.length > 0) for (const p of polyline([fiddle.stem.at(-1)!, ...fiddle.curl])) put(grid, p.x, p.y, Z.crozier)
  }
  if (fern.wilt > 0) dried(grid, fern.wilt)
  remember(stills, key, grid.z, 12)
  return grid.z
}

// A wilting fern dries a cell at a time, each cell at its own point: to straw first, then to ash, and at full wilt
// every cell of it is ash.
function dried(grid: Grid, wilt: number) {
  for (let y = 0; y < grid.h; y++) {
    for (let x = 0; x < grid.w; x++) {
      const at = y * grid.w + x
      if (!PLANT.has(grid.z[at]!)) continue
      const h = hash(x >> 1, y >> 2, 23)
      if (h < 1.5 * wilt - 0.5) grid.z[at] = Z.ash
      else if (h < 1.5 * wilt) grid.z[at] = Z.straw
    }
  }
}

type Mark = { x: number; y: number; z: number }
type Sprite = { marks: Mark[]; holes: P[]; ring: P[] }
const sprites = new Map<string, Sprite>()

function arm(from: P, to: P, thick: number): P[] {
  const isFlat = Math.abs(to.x - from.x) >= Math.abs(to.y - from.y)
  return segment(from, to).flatMap(p => (thick === 1 ? [p] : isFlat ? [p, { x: p.x, y: p.y + 1 }] : [p, { x: p.x + 1, y: p.y }]))
}

// The gardener drawn facing right, relative to its body's top left corner, with the front hand at `hand`.
function spriteOf(kit: Kit, me: Gardener, hand: P) {
  const key = `${kit.w}|${me.legs}|${me.face}|${me.gx}|${me.gy}|${me.arms}|${me.tool}|${me.lean}|${hand.x},${hand.y}`
  const known = sprites.get(key)
  if (known !== undefined) return known
  const marks: Mark[] = []
  const add = (art: readonly string[], left: number, top: number, shift = (_: number) => 0) =>
    art.forEach((row, y) => Array.from(row).forEach((char, x) => char !== '.' && marks.push({ x: left + x + shift(y), y: top + y, z: char === 's' ? Z.leaf : char === 't' ? Z.tool : Z.body })))
  const height = kit.body.length
  add(kit.legs[me.legs], 0, height)
  add(kit.body, 0, 0)
  const sprout = kit.sprout.art
  add(sprout, kit.sprout.x, -sprout.length, y => Math.round(me.lean * (sprout.length - 1 - y) * 0.5))
  const pose = kit.hands[me.arms === 'hold' ? 'rest' : me.arms]
  for (const p of arm(kit.shoulder.back, pose.back, kit.thick)) marks.push({ ...p, z: Z.body })
  for (const p of arm(kit.shoulder.front, hand, kit.thick)) marks.push({ ...p, z: Z.body })
  if (me.tool !== undefined) {
    const tool = kit.tools[me.tool]
    add(tool.art, hand.x - tool.grip.x, hand.y - tool.grip.y)
  }
  const look = me.face === 'open' || me.face === 'sleepy' || me.face === 'worried' ? { x: me.gx, y: me.gy } : { x: 0, y: 0 }
  const holes = [
    ...kit.eyes.flatMap(eye => kit.faces[me.face].map(p => ({ x: eye.x + p.x + look.x, y: eye.y + p.y + look.y }))),
    ...kit.mouths[me.face].map(p => ({ x: kit.mouth.x + p.x, y: kit.mouth.y + p.y })),
  ]
  // The dots just around it, worked out once: what the plant clears so the gardener keeps its outline.
  const taken = new Set(marks.map(m => `${m.x},${m.y}`))
  const ring = new Map<string, P>()
  for (const m of marks) {
    for (let dy = -HALO; dy <= HALO; dy++) {
      for (let dx = -HALO; dx <= HALO; dx++) {
        const key = `${m.x + dx},${m.y + dy}`
        if (!taken.has(key)) ring.set(key, { x: m.x + dx, y: m.y + dy })
      }
    }
  }
  const sprite = { marks, holes, ring: [...ring.values()] }
  remember(sprites, key, sprite, 160)
  return sprite
}

// Where a gardener stands: its body's top row in the scene, and how its own dots map to the scene's and back. A
// friend stands on its own bed's ground in its own size.
function placeOf(L: Layout, me: Gardener, kit = L.kit, ground = L.ground) {
  const top = ground - kit.legs[me.legs].length - kit.body.length - (me.hop ?? 0)
  const left = me.x < 0 ? home(L) : me.x
  const sx = (lx: number) => (me.facing === 1 ? left + lx : left + kit.w - 1 - lx)
  const lx = (x: number) => (me.facing === 1 ? x - left : left + kit.w - 1 - x)
  return { top, left, sx, lx }
}

function toolOffset(kit: Kit, tool: Tool | undefined) {
  const art = tool === undefined ? undefined : kit.tools[tool]
  return art === undefined ? { x: 0, y: 0 } : { x: art.hot.x - art.grip.x, y: art.hot.y - art.grip.y }
}

// The front hand in the gardener's own dots: where its arms' pose puts it, or holding the tool's end at `hand`.
function handOf(L: Layout, me: Gardener, kit = L.kit) {
  if (me.arms !== 'hold' || me.hand === undefined) return kit.hands[me.arms === 'hold' ? 'rest' : me.arms].front
  const place = placeOf(L, me)
  const off = toolOffset(kit, me.tool)
  return { x: Math.round(place.lx(me.hand.x) - off.x), y: Math.round(me.hand.y - place.top - off.y) }
}

// The scene point the held tool works at: shear blades, spout or nozzle, or the bare hand.
function hotOf(L: Layout, me: Gardener): P {
  const place = placeOf(L, me)
  const hand = handOf(L, me)
  const off = toolOffset(L.kit, me.tool)
  return { x: place.sx(hand.x + off.x), y: place.top + hand.y + off.y }
}

function eyeOf(L: Layout, me: Gardener): P {
  const place = placeOf(L, me)
  return { x: place.sx(L.kit.eye.x), y: place.top + L.kit.eye.y }
}

function sproutTipOf(L: Layout, me: Gardener): P {
  const place = placeOf(L, me)
  const art = L.kit.sprout
  return { x: place.sx(art.x + Math.floor(art.art[0]!.length / 2)), y: place.top - art.art.length }
}

// Where the body stands so the tool's working end, held at arm's reach, is at `hot`.
function stanceFor(L: Layout, hot: P, tool: Tool | undefined, facing: 1 | -1) {
  const lx = L.kit.reach + toolOffset(L.kit, tool).x
  return Math.round(facing === 1 ? hot.x - lx : hot.x - (L.kit.w - 1 - lx))
}

function canHold(L: Layout, hot: P, tool: Tool | undefined, legs: Legs = 'stand') {
  const kit = L.kit
  const top = L.ground - kit.legs[legs].length - kit.body.length
  const y = hot.y - top - toolOffset(kit, tool).y
  return y >= kit.shoulder.front.y - kit.up && y <= kit.shoulder.front.y + kit.down
}

// A cut frond's lines, relative to where it was cut.
function pieceLines(L: Layout, fern: Fern, frond: number, from: number): Line[] {
  const shape = fernShape(L, fern, 0, 0).fronds[frond]
  if (shape === undefined) return []
  const origin = shape.rachis[from] ?? shape.rachis.at(-1)!
  const rel = (line: Line) => line.map(p => ({ x: p.x - origin.x, y: p.y - origin.y }))
  return [rel(shape.rachis.slice(from)), ...shape.pinnae.filter(one => one.at >= from).map(one => rel(one.line))]
}

function turned(lines: readonly Line[], turn: number) {
  const [c, s] = [Math.cos(rad(turn)), Math.sin(rad(turn))]
  return lines.map(line => line.map(p => ({ x: p.x * c - p.y * s, y: p.x * s + p.y * c })))
}

const LEAFLETS = [pts(0, 0, 1, 0, 2, -1), pts(0, 0, 1, 1, 2, 1), pts(0, 0, 1, -1, 1, -2), pts(0, 0, -1, 1, -1, 2)]
const SPLASH = pts(-1, -1, 1, -1, -2, -2, 2, -2)

let lastDrawn: { garden: Garden; key: string; art: Art } | undefined

// Words laid over cells, by cell index: the nap's z, the caption and the count of friends out of view.
type Over = Map<number, readonly [string, Tone | undefined]>

// One frame of the scene as rows of braille runs, exactly `size` cells across and down, with `caption` centered
// on the bottom row under the soil.
export function drawGarden(garden: Garden, size: Size, caption = ''): Art {
  const L = layoutOf(size)
  const key = `${L.key}|${caption}`
  if (lastDrawn !== undefined && lastDrawn.garden === garden && lastDrawn.key === key) return lastDrawn.art
  const grid: Grid = { w: L.w, h: L.h, z: stillOf(L, garden.fern).slice() }
  const over: Over = new Map()
  paint(grid, L, garden, over)
  centered(over, L.cells, L.rows - 1, fit(caption, L.cells - 2), DIM)
  const art = encode(grid, L.cells, L.rows, over)
  lastDrawn = { garden, key, art }
  return art
}

// `text` centered on a row, a blank cell kept at each side of it.
function centered(over: Over, cells: number, row: number, text: string, tone: Tone) {
  const chars = Array.from(text)
  if (chars.length === 0) return
  const start = Math.floor((cells - chars.length) / 2)
  write(over, cells, start - 1, row, ' ', undefined)
  write(over, cells, start + chars.length, row, ' ', undefined)
  chars.forEach((char, i) => write(over, cells, start + i, row, char, tone))
}

function write(over: Over, cells: number, cx: number, cy: number, char: string, tone: Tone | undefined) {
  if (cx >= 0 && cy >= 0 && cx < cells) over.set(cy * cells + cx, [char, tone])
}

// The gardener and everything that moves in its scene, drawn over the still scene already in `grid`.
function paint(grid: Grid, L: Layout, garden: Garden, over: Over) {
  const kit = L.kit
  const me = garden.me
  const place = placeOf(L, me)
  stampActor(grid, L, me, Z.body)
  if (garden.buddy !== undefined) stampActor(grid, L, garden.buddy, Z.buddy)
  const pod = podAt(L, garden)
  if (pod !== undefined && garden.pod !== undefined) for (const p of podDots(kit, garden.pod)) put(grid, pod.x + p.x, pod.y + p.y, Z.pod)
  for (const p of garden.sparks) for (const s of kit === BIG ? SPARK : pts(0, 0)) put(grid, p.x + s.x, p.y + s.y, Z.note)
  if (garden.heart !== undefined) stamp(grid, kit.heart, garden.heart.x, garden.heart.y, { t: Z.note })
  if (garden.piece !== undefined) {
    const piece = garden.piece
    const lines = turned(pieceLines(L, garden.fern, piece.frond, piece.from), piece.turn)
    for (const line of lines) for (const p of polyline(line)) put(grid, p.x + piece.x, p.y + piece.y, piece.isDry ? Z.dry : Z.piece)
  }
  for (const one of [...(garden.leaf === undefined ? [] : [garden.leaf]), ...garden.litter, ...garden.clips]) {
    const z = one.tone === 'ash' ? Z.clip : one.tone === 'straw' ? Z.crisp : Z.piece
    for (const p of LEAFLETS[one.turn % LEAFLETS.length]!) put(grid, one.x + p.x, one.y + p.y, z)
  }
  if (garden.pile !== undefined) stamp(grid, kit.pile, garden.pile.x - Math.floor(kit.pile[0]!.length / 2), garden.pile.y - kit.pile.length + 1, { g: Z.dry })
  if (garden.pot !== undefined) propAt(grid, kit.tools.pot.art, garden.pot)
  if (garden.cup !== undefined) propAt(grid, kit.tools[garden.cup.isFull ? 'full' : 'cup'].art, garden.cup)
  for (const p of garden.steam) put(grid, p.x, p.y, Z.steam)
  for (const p of garden.notes) stamp(grid, kit.note, p.x, p.y, { t: Z.note })
  garden.shoot.forEach((p, i) => put(grid, p.x, p.y, i === garden.shoot.length - 1 ? Z.shoot : Z.steam))
  for (const p of garden.drops) put(grid, p.x, p.y, Z.water)
  for (const p of garden.rain) {
    put(grid, p.x, p.y, Z.water)
    put(grid, p.x, p.y + 1, Z.water)
  }
  for (const p of garden.splashes) for (const s of SPLASH) put(grid, p.x + s.x, p.y + s.y, Z.water)
  for (const p of garden.specks) put(grid, p.x, p.y, Z.speck)
  for (const fly of garden.flies) {
    put(grid, fly.x, fly.y, fly.glow === 0 ? Z.glow : Z.fly)
    if (fly.glow === 2) for (const s of pts(-1, 0, 1, 0, 0, -1, 0, 1)) put(grid, fly.x + s.x, fly.y + s.y, Z.fly)
  }
  // The nap's z rising from the head.
  if (garden.zz !== undefined) {
    const at = { x: place.sx(kit.zz.x), y: place.top + kit.zz.y }
    for (let k = 0; k < 3; k++) {
      if (k > garden.zz % 4 || garden.zz % 4 === 3) continue
      const [cx, cy] = [Math.floor(at.x / 2) + k * me.facing, Math.floor(at.y / 4) - k]
      if (cy < L.rows) write(over, L.cells, cx, cy, 'z', SPROUT)
    }
  }
}

// A gardener drawn into the scene, its body in `body`'s color. What stands in front of the plant clears it, one
// dot around, so it keeps its outline. A friend is drawn in its own kit on its own bed's ground, and the tiny one
// all in its color, sprout too, as the tip gardener is, since its sprout shares a cell with its head.
function stampActor(grid: Grid, L: Layout, who: Gardener, body: number, kit = L.kit, ground = L.ground) {
  const leaf = kit === TINY ? body : Z.leaf
  const { w, h } = grid
  const place = placeOf(L, who, kit, ground)
  const sprite = spriteOf(kit, who, handOf(L, who, kit))
  const clear = (x: number, y: number) => {
    const z = grid.z[y * w + x]!
    if (z >= Z.mound && z < ACTOR) grid.z[y * w + x] = 0
  }
  for (const p of sprite.ring) {
    const [x, y] = [place.sx(p.x), place.top + p.y]
    if (x >= 0 && y >= 0 && x < w && y < h) clear(x, y)
  }
  for (const m of sprite.marks) {
    const [x, y] = [place.sx(m.x), place.top + m.y]
    if (x < 0 || y < 0 || x >= w || y >= h) continue
    clear(x, y)
    put(grid, x, y, m.z === Z.body ? body : m.z === Z.leaf ? leaf : m.z)
  }
  for (const hole of sprite.holes) {
    const [x, y] = [place.sx(hole.x), place.top + hole.y]
    if (x >= 0 && y >= 0 && x < w && y < h) grid.z[y * w + x] = 0
  }
}

// Where friends of a build may stand to work in a scene, in the order they are taken: on the ground either side
// of the crown, nearest first, and in front of it only last, so even a shrub stays in view, clear of the big
// gardener's own spot and a friend and a gap apart, each on an even dot so it sits square in its cells and facing the fern. At most eight.
export function stationsIn(size: Size, build: Build): Station[] {
  const L = layoutOf(size)
  const w = FRIEND_KITS[build].w
  const gap = STATION_GAP[build]
  const pitch = w + gap
  const reach = -SPRIG_REACH[build]
  const me = home(L)
  const out: Array<Station & { rank: number }> = []
  for (let k = -Math.ceil(L.w / pitch); k <= Math.ceil(L.w / pitch); k++) {
    const x = 2 * Math.round((L.base.x - w / 2 + k * pitch) / 2)
    const facing = x + w / 2 <= L.base.x ? 1 : -1
    // Its sprig is behind it, so it needs that much more room on the side away from the fern.
    const [min, max] = facing === 1 ? [2 + reach, L.w - w - 2] : [2, L.w - w - 2 - reach]
    const isClear = x + w + (facing === 1 ? 0 : reach) <= me - gap || x - (facing === 1 ? reach : 0) >= me + L.kit.w + gap
    if (x < min || x > max || !isClear) continue
    out.push({ x, facing, rank: k === 0 ? Infinity : Math.abs(k) * 2 + (k < 0 ? 1 : 0) })
  }
  return out
    .sort((a, b) => a.rank - b.rank)
    .slice(0, FRIEND_LIMIT)
    .map(({ x, facing }) => ({ x, facing }))
}

// The crew's scene: the big gardener's garden with his friends at work in it on the same ground, each behind him,
// a sprig beside each and a thought bubble over each that has room, and the count of friends out of view on the
// bottom row. Where they work the fern answers: new growth greens the tips of the fronds nearest them, dew beads
// where they mist and it perks up while they water or prop it.
export function drawCrew(garden: Garden, crew: Crew): Art {
  const laid = layCrew(garden, crew)
  if (laid === undefined) return []
  const { L, grid, over, bubbles } = laid
  for (const { bubble, mate } of bubbles) {
    const edge = mate.state === 'failed' ? DIM : CREW[mate.color]
    const words = mate.state === 'failed' ? EMBER : mate.thought === undefined && mate.state !== 'done' ? DIM : CREW[mate.color]
    const cloud = cloudOf(bubble.text)
    text(over, L.cells, bubble.left, bubble.row - 1, cloud.top, edge)
    text(over, L.cells, bubble.left, bubble.row, cloud.middle, edge)
    text(over, L.cells, bubble.left + 2, bubble.row, bubble.text, words)
    text(over, L.cells, bubble.left, bubble.row + 1, cloud.bottom, edge)
    for (const round of bubble.trail) if (round.glyph !== undefined) write(over, L.cells, round.col, round.row, round.glyph, edge)
  }
  if (crew.plan.more > 0) centered(over, L.cells, L.rows - 1, `+${crew.plan.more}`, DIM)
  return encode(grid, L.cells, L.rows, over)
}

// The thought bubbles in a crew's scene, each with its friend's id, and the boxes they keep clear of: the big
// gardener, his buddy, and every friend with its sprig.
export function bubblesOf(garden: Garden, crew: Crew) {
  const laid = layCrew(garden, crew)
  return { bubbles: laid?.bubbles.map(({ bubble, mate }) => ({ ...bubble, id: mate.id })) ?? [], blocked: laid?.blocked ?? [] }
}

// The crew's scene laid out: everyone stamped in the grid, and a bubble for each friend at its station that has room.
function layCrew(garden: Garden, crew: Crew) {
  const { plan } = crew
  if (plan.main === undefined) return undefined
  const L = layoutOf(plan.main)
  const kit = FRIEND_KITS[plan.build]
  const [now, isStill] = [crew.now ?? 0, crew.isStill ?? true]
  const poses = crew.poses.map(pose => (pose === undefined || kit !== TINY ? pose : { ...pose, tool: undefined }))
  const g = helped(L, garden, poses, kit)
  const grid: Grid = { w: L.w, h: L.h, z: stillOf(L, g.fern).slice() }
  const over: Over = new Map()
  const askers: Asker[] = []
  const owners: Mate[] = []
  const blocked: Box[] = [actorBox(L, g.me, L.kit), ...(g.buddy === undefined ? [] : [actorBox(L, g.buddy, L.kit)])]
  poses.forEach((pose, i) => {
    const mate = crew.mates[i]
    if (pose === undefined || mate === undefined) return
    stampActor(grid, L, pose, Z.friend + mate.color, kit)
    choreAt(grid, L, pose, kit)
    const box = friendBox(L, pose, kit, sprigAt(grid, L, pose, mate, kit, now, isStill))
    blocked.push(box)
    if (pose.x !== plan.slots[i]?.x) return
    askers.push({ col: Math.floor((placeOf(L, pose, kit).left + kit.w / 2) / 2), top: box.top, text: mate.thought ?? mate.label, least: mate.thought === undefined ? 2 : 1, activeAt: mate.activeAt })
    owners.push(mate)
  })
  paint(grid, L, g, over)
  const bubbles = placeBubbles(L.cells, askers, blocked).map(bubble => ({ bubble, mate: owners[bubble.index]! }))
  return { L, grid, over, bubbles, blocked }
}

// Words laid over a row from cell `cx`, a wide glyph taking the cell after it too.
function text(over: Over, cells: number, cx: number, cy: number, words: string, tone: Tone | undefined) {
  let at = cx
  for (const char of Array.from(words)) {
    write(over, cells, at, cy, char, tone)
    if (cellsOf(char) === 2) write(over, cells, ++at, cy, '', tone)
    at += 1
  }
}

// The cells a gardener takes up this frame, arms and tools included.
function actorBox(L: Layout, who: Gardener, kit: Kit): Box {
  const place = placeOf(L, who, kit)
  const marks = spriteOf(kit, who, handOf(L, who, kit)).marks
  const xs = marks.map(m => place.sx(m.x))
  const ys = marks.map(m => place.top + m.y)
  return { left: Math.floor(Math.min(...xs) / 2), right: Math.floor(Math.max(...xs) / 2), top: Math.floor(Math.min(...ys) / 4), bottom: Math.floor(Math.max(...ys) / 4) }
}

// The cells a friend and its sprig take up this frame, from its sprig's tip to its front hand.
function friendBox(L: Layout, pose: Pose, kit: Kit, sprig: readonly P[]): Box {
  const place = placeOf(L, pose, kit)
  const xs = [place.sx(SPRIG_REACH[kit === TINY ? 'tiny' : 'mini']), place.sx(kit.w + 1), ...sprig.map(p => p.x)]
  const ys = [place.top - kit.sprout.art.length, ...sprig.map(p => p.y)]
  return { left: Math.floor(Math.max(0, Math.min(...xs)) / 2), right: Math.floor(Math.max(...xs) / 2), top: Math.floor(Math.max(0, Math.min(...ys)) / 4), bottom: Math.floor((L.ground - 1) / 4) }
}

// How far behind a friend its sprig reaches, in its own dots.
const SPRIG_REACH: Readonly<Record<Build, number>> = { mini: -3, tiny: -2 }
// A sprig with no milestones is a bud that sways a step every SWAY_MS, out and back.
export const SWAY_MS = 600
const SWAY: ReadonlyArray<readonly [number, number]> = [[0, 0], [0, -1], [-1, -1], [0, -1]]
// The tiny friend's sprig shows its milestones on this many nodes at most, scaled.
export const TINY_NODES = 4

// A friend's sprig in its own dots, facing right, from the dot row under its feet up: held in its back hand, a node
// every other dot up the stem, each node a leaf out and up once its milestone is reached, else a bud. With no
// milestones, a bud that sways. Wilted, gray, the leaves hanging and the tip bent over. The tiny friend's is one cell:
// a node a dot, a leaf a dot beside it, at most TINY_NODES.
export function sprigOf(build: Build, mate: Pick<Mate, 'reached' | 'total' | 'state'>, now: number, isStill: boolean) {
  const isWilted = mate.state === 'failed'
  const sway = SWAY[isStill || isWilted ? 0 : Math.floor(now / SWAY_MS) % SWAY.length]!
  const stem: P[] = []
  const leaves: P[] = []
  const buds: P[] = []
  if (build === 'tiny') {
    const nodes = Math.min(mate.total, TINY_NODES)
    const full = mate.total === 0 ? 0 : mate.reached >= mate.total ? nodes : Math.min(nodes - 1, Math.ceil((mate.reached * nodes) / mate.total))
    if (nodes === 0) return { stem: pts(-1, -1, -1, -2), leaves, buds: [{ x: -1 + sway[1], y: -3 }], tip: { x: -1, y: -3 } }
    for (let k = 0; k < nodes; k++) stem.push({ x: -1, y: -1 - k })
    for (let k = 0; k < full; k++) leaves.push({ x: -2, y: -1 - k })
    return { stem, leaves, buds, tip: { x: -2, y: -full } }
  }
  if (mate.total === 0) {
    stem.push(...pts(-1, -1, -1, -2, -1, -3))
    const [low, high] = isWilted ? [-1, -2] : sway
    buds.push({ x: -1 + low, y: -4 }, { x: -2 + low, y: -4 }, { x: -1 + high, y: isWilted ? -3 : -5 }, { x: -2 + high, y: isWilted ? -3 : -5 })
    return { stem, leaves, buds, tip: { x: -2, y: -5 } }
  }
  const top = -2 * mate.total - 1
  for (let y = -1; y >= top + (isWilted ? 2 : 0); y--) stem.push({ x: -1, y })
  if (isWilted) stem.push({ x: -2, y: top + 1 }, { x: -3, y: top + 2 })
  for (let k = 0; k < mate.total; k++) {
    const y = -2 - 2 * k
    if (k < mate.reached) leaves.push({ x: -2, y }, { x: -3, y: isWilted ? y + 1 : y - 1 })
    else buds.push({ x: -2, y })
  }
  return { stem, leaves, buds, tip: { x: -3, y: -3 - 2 * Math.max(0, mate.reached - 1) } }
}

// A friend's sprig drawn behind it in the green of a new leaf, or gray once wilted, clear of the plant around it,
// the newest leaf sparkling in the friend's color while it cheers. Returns the scene dots it took.
function sprigAt(grid: Grid, L: Layout, pose: Pose, mate: Mate, kit: Kit, now: number, isStill: boolean): P[] {
  const build: Build = kit === TINY ? 'tiny' : 'mini'
  const sprig = sprigOf(build, mate, now, isStill)
  const place = placeOf(L, pose, kit)
  const foot = place.top + kit.body.length + kit.legs[pose.legs].length
  const at = (p: P) => ({ x: place.sx(p.x), y: foot + p.y })
  const z = mate.state === 'failed' ? Z.dry : Z.leaf
  const dots = [...sprig.stem, ...sprig.leaves, ...sprig.buds].map(at)
  for (const p of dots) {
    for (let dy = -HALO; dy <= HALO; dy++) {
      for (let dx = -HALO; dx <= HALO; dx++) {
        const [x, y] = [p.x + dx, p.y + dy]
        if (x < 0 || y < 0 || x >= grid.w || y >= grid.h) continue
        const one = grid.z[y * grid.w + x]!
        if (one >= Z.mound && one < ACTOR) grid.z[y * grid.w + x] = 0
      }
    }
  }
  for (const p of dots) put(grid, p.x, p.y, z)
  const since = mate.grewAt === undefined ? Infinity : now - mate.grewAt
  if (!isStill && mate.reached > 0 && since >= 0 && since < LEAF_CHEER_MS) {
    const beat = Math.floor(now / CREW_MS) % 2
    for (const p of beat === 0 ? pts(-1, -1, -2, -2, 1, -2) : pts(-2, -1, -1, -2, -1, 0)) {
      const spark = at({ x: sprig.tip.x + p.x, y: sprig.tip.y + p.y })
      put(grid, spark.x, spark.y, Z.friend + mate.color)
    }
  }
  return dots
}

// The fern as the crew's work leaves it this frame.
function helped(L: Layout, garden: Garden, poses: ReadonlyArray<Pose | undefined>, kit: Kit): Garden {
  const working = poses.filter((pose): pose is Pose => pose?.chore !== undefined && pose.chore !== 'sweep')
  if (working.length === 0) return garden
  const fronds = fernShape(L, garden.fern, 0, 0).fronds.flatMap((one, i) => (one.spec.isBack ? [] : [{ i, x: one.rachis[Math.floor(one.rachis.length / 2)]!.x }]))
  const nearest = (x: number) => fronds.reduce((best, one) => (Math.abs(one.x - x) < Math.abs(best.x - x) ? one : best)).i
  const tended = working.map(pose => nearest(placeOf(L, pose, kit).left + kit.w / 2))
  const fresh = [...new Set([...garden.fern.fresh, ...tended])].sort((a, b) => a - b)
  const dew = garden.fern.dew || working.some(pose => pose.chore === 'mist')
  const perk = working.some(pose => pose.chore === 'water' || pose.chore === 'tie') ? Math.max(garden.fern.perk, 0.5) : garden.fern.perk
  return { ...garden, fern: { ...garden.fern, fresh, dew, perk } }
}

// What a friend's chore puts in the air: water falling from its can to the roots, a fine mist off the sprayer,
// soil or dust jumping where it pats or sweeps, and the stake it ties a stem to.
function choreAt(grid: Grid, L: Layout, pose: Pose, kit: Kit) {
  if (pose.chore === undefined) return
  const place = placeOf(L, pose, kit)
  const hand = kit.hands[pose.arms === 'hold' ? 'rest' : pose.arms].front
  const off = toolOffset(kit, pose.tool)
  const hot = { x: place.sx(hand.x + off.x), y: place.top + hand.y + off.y }
  const [beat, facing, soil] = [pose.beat ?? 0, pose.facing, L.ground - 1]
  if (pose.chore === 'water') {
    const fall = soil - hot.y
    for (let j = 0; j < 3 && fall > 1; j++) put(grid, hot.x + facing, hot.y + 1 + ((beat * 2 + j * Math.ceil(fall / 3)) % fall), Z.water)
  }
  if (pose.chore === 'mist') for (let j = 0; j < 4; j++) put(grid, hot.x + facing * (1 + ((beat + j * 2) % 6)), hot.y + ((j + beat) % 3) - 1, Z.water)
  if ((pose.chore === 'soil' || pose.chore === 'sweep') && beat % 2 === 0) for (const p of pts(1, -1, 3, -2, 2, -3)) put(grid, hot.x + facing * p.x, soil + p.y, Z.speck)
  if (pose.chore === 'tie') {
    const x = place.sx(kit.w) + facing
    for (let y = place.top - 1; y < L.ground; y++) put(grid, x, y, Z.tool)
  }
}

const SPARK = pts(0, 0, -1, 0, 1, 0, 0, -1, 0, 1)

function podRadius(kit: Kit, stage: number) {
  return Math.max(1, Math.round((kit.pod * Math.min(stage, RIPE)) / RIPE))
}

// The pod's dots around its middle: round, wider and flatter while it lands, and in two halves as it cracks.
function podDots(kit: Kit, pod: Pod): P[] {
  const r = podRadius(kit, pod.stage)
  const [rx, ry] = pod.isSquashed === true ? [r + 1, Math.max(1, r - 1)] : [r, r]
  const open = pod.open ?? 0
  const out: P[] = []
  for (let dy = -ry; dy <= ry; dy++) {
    for (let dx = -rx; dx <= rx; dx++) {
      if ((dx * dx) / (rx * rx + rx * 0.6) + (dy * dy) / (ry * ry + ry * 0.6) > 1) continue
      if (open > 0 && dx === 0) continue
      out.push({ x: dx + Math.sign(dx) * open, y: dy })
    }
  }
  return out
}

// Where the pod's middle is: hanging just under its frond's rachis, swung by its wobble, or wherever it fell.
function podAt(L: Layout, g: Garden): P | undefined {
  const pod = g.pod
  if (pod === undefined) return undefined
  if (pod.fall !== undefined) return pod.fall
  const rachis = fernShape(L, g.fern).fronds[pod.frond]?.rachis
  const p = rachis?.[Math.round((rachis.length - 1) * pod.at)]
  return p === undefined ? undefined : { x: Math.round(p.x) + pod.wobble, y: Math.round(p.y) + 1 + podRadius(L.kit, pod.stage) }
}

// A pod just set: on a whole front frond, over the gardener's head so it is never hidden behind it, where it hangs
// most in the clear so it reads against the fern, over ground with room for a gardener to stand.
function podOf(L: Layout, fern: Fern): Pod | undefined {
  if (fern.wilt > 0 || fern.tall < POD_TALL) return undefined
  const shape = fernShape(L, fern, 0, 0)
  const still = stillOf(L, fern)
  const { min, max } = bounds(L)
  const r = L.kit.pod
  const head = L.ground - L.kit.legs.stand.length - L.kit.body.length - L.kit.sprout.art.length
  let best: { pod: Pod; cost: number } | undefined
  POD_FRONDS.forEach((frond, rank) => {
    if (fern.cut.some(([one]) => one === frond) || fern.dry?.[0] === frond) return
    const rachis = shape.fronds[frond]?.rachis
    if (rachis === undefined) return
    for (const share of [0.4, 0.5, 0.6, 0.7, 0.8]) {
      const at = Math.round((rachis.length - 1) * share)
      const p = { x: Math.round(rachis[at]!.x), y: Math.round(rachis[at]!.y) + 1 + r }
      if (p.x - L.kit.w / 2 < min || p.x - L.kit.w / 2 > max || p.y + r + 2 >= L.ground) continue
      const isHome = Math.abs(p.x - home(L) - L.kit.w / 2) <= L.kit.w / 2 + r
      let cost = rank + (p.y + r >= head ? (isHome ? 200 : 100) : 0)
      for (let dy = -r; dy <= r + 1; dy++) for (let dx = -r - 1; dx <= r + 1; dx++) if ((still[(p.y + dy) * L.w + p.x + dx] ?? 0) >= Z.back) cost += 1
      if (best === undefined || cost < best.cost) best = { pod: { frond, at: share, stage: 1, wobble: 0 }, cost }
    }
  })
  return best?.pod
}

// The front fronds a pod may set on, the gardener's side first.
const POD_FRONDS = [6, 4, 7, 5, 8]

// A prop on the ground, its art drawn the way it faces, as a held tool is.
function propAt(grid: Grid, art: readonly string[], prop: Prop) {
  art.forEach((row, y) => Array.from(row).forEach((char, x) => char !== '.' && put(grid, prop.x + prop.facing * x, prop.y + y, Z.prop)))
}

const BRAILLE = 0x2800
const BITS = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
]

function encode(grid: Grid, cells: number, rows: number, over: Over): Art {
  const out: Array<Array<[string, Tone | undefined]>> = []
  const z = grid.z
  for (let cy = 0; cy < rows; cy++) {
    const runs: Array<[string, Tone | undefined]> = []
    for (let cx = 0; cx < cells; cx++) {
      let cell = over.get(cy * cells + cx)
      if (cell === undefined) {
        let [top, all, front] = [0, 0, 0]
        for (let dot = 0; dot < 4; dot++) {
          const at = (cy * 4 + dot) * grid.w + cx * 2
          for (let col = 0; col < 2; col++) {
            const one = z[at + col]!
            if (one === 0) continue
            const bit = BITS[col]![dot]!
            all |= bit
            if (one >= ACTOR) front |= bit
            if (one > top) top = one
          }
        }
        const bits = top >= ACTOR ? front : all
        cell = bits === 0 ? BLANK : [String.fromCharCode(BRAILLE + bits), TONES[top]]
      }
      const last = runs.at(-1)
      if (last !== undefined && last[1] === cell[1]) last[0] += cell[0]
      else runs.push([cell[0], cell[1]])
    }
    out.push(runs)
  }
  return out
}

const BLANK = [' ', undefined] as const

function between(range: readonly number[], random: () => number) {
  const [low = 0, high = low] = range
  return Math.round(low + (high - low) * random())
}

const GAIT: readonly Legs[] = ['stride', 'pass', 'stride', 'reach']
const SWING: readonly Arms[] = ['swing', 'rest', 'swang', 'rest']
const STILL_EFFECTS = { drops: [], rain: [], splashes: [], flies: [], specks: [], steam: [], notes: [], shoot: [], sparks: [], clips: [], piece: undefined, leaf: undefined, zz: undefined, heart: undefined }

// A behavior being filmed: each change becomes the next shot, shown for `ms`.
class Reel {
  shots: Shot[] = []
  // How long the garden has been on screen once the last shot has shown, in ms.
  clock: number
  constructor(
    public g: Garden,
    readonly L: Layout,
    readonly random: () => number,
  ) {
    this.clock = g.age
  }

  set(change: Partial<Garden>, ms = FRAME_MS) {
    const shown = Math.max(FRAME_MS, Math.round(ms))
    this.clock += shown
    this.g = { ...this.g, ...change, age: this.clock }
    this.shots.push({ garden: this.g, ms: shown })
    return this
  }

  me(change: Partial<Gardener>, ms = FRAME_MS) {
    return this.set({ me: { ...this.g.me, ...change } }, ms)
  }

  // The buddy, and the two of them at once.
  pal(change: Partial<Gardener>, ms = FRAME_MS) {
    return this.g.buddy === undefined ? this : this.set({ buddy: { ...this.g.buddy, ...change } }, ms)
  }

  both(me: Partial<Gardener>, pal: Partial<Gardener>, ms = FRAME_MS) {
    return this.set({ me: { ...this.g.me, ...me }, ...(this.g.buddy === undefined ? {} : { buddy: { ...this.g.buddy, ...pal } }) }, ms)
  }

  fern(change: Partial<Fern>, ms = FRAME_MS, me: Partial<Gardener> = {}) {
    return this.set({ fern: { ...this.g.fern, ...change }, me: { ...this.g.me, ...me } }, ms)
  }

  // Walks one dot a frame to `target`, facing the way it goes: legs stride and pass in turn, the body bobs on
  // each pass, arms swing (or carry a tool) and the head sprout trails a step behind.
  walk(target: number, carry?: Tool) {
    const { min, max } = bounds(this.L)
    const to = clamp(Math.round(target), min, max)
    const facing = to < this.g.me.x ? -1 : 1
    for (let i = 0; this.g.me.x !== to; i++) {
      this.me({ x: this.g.me.x + facing, facing, legs: GAIT[i % 4]!, arms: carry === undefined ? SWING[i % 4]! : 'carry', tool: carry, lean: i % 2 === 0 ? -1 : 0, face: 'open', gx: 0, gy: 0, hand: undefined })
    }
    return this.me({ legs: 'stand', arms: carry === undefined ? 'rest' : 'carry', lean: 0 })
  }

  face(facing: 1 | -1) {
    return this.g.me.facing === facing ? this : this.me({ facing })
  }

  // Eyes on a point: ahead or back, up or down, turning round when it is well behind.
  watch(p: P) {
    const me = this.g.me
    const eye = eyeOf(this.L, me)
    const dx = p.x - eye.x
    const facing = dx * me.facing < -this.L.kit.w ? (me.facing === 1 ? -1 : 1) : me.facing
    return { facing, gx: Math.abs(dx) < 3 ? 0 : Math.sign(dx) * facing, gy: p.y < eye.y - 4 ? -1 : p.y > eye.y + 4 ? 1 : 0 } as const
  }
}

function pick<T>(list: readonly T[], random: () => number): T | undefined {
  return list[Math.floor(random() * list.length)]
}

type Cut = { frond: number; at: number; point: P; facing: 1 | -1; x: number; isDry: boolean }

// Spots along the fronds the shears can reach from the ground: half to four fifths of the way out, at arm's
// height, with room to stand. A dried frond is cut where it dries.
function cutsOf(L: Layout, g: Garden): Cut[] {
  const shape = fernShape(L, g.fern, 0, 0)
  const { min, max } = bounds(L)
  const out: Cut[] = []
  shape.fronds.forEach((frond, index) => {
    if (g.fern.cut.some(([one]) => one === index) || g.pod?.frond === index) return
    const n = frond.rachis.length - 1
    const dry = g.fern.dry?.[0] === index ? g.fern.dry[1] : undefined
    const spots = dry === undefined ? Array.from({ length: Math.round(n * 0.45) }, (_, k) => Math.round(n * 0.45) + k) : [dry]
    for (const at of spots) {
      const p = frond.rachis[at]
      if (p === undefined || !canHold(L, p, 'shears')) continue
      const toward: 1 | -1 = p.x < L.base.x ? 1 : -1
      for (const facing of [toward, toward === 1 ? -1 : 1] as const) {
        const x = stanceFor(L, p, 'shears', facing)
        if (x < min || x > max) continue
        out.push({ frond: index, at, point: { x: Math.round(p.x), y: Math.round(p.y) }, facing, x, isDry: dry !== undefined })
        return
      }
    }
  })
  return out
}

function stroll(r: Reel) {
  const { min, max } = bounds(r.L)
  const x = r.g.me.x
  let target = clamp(Math.round(min + (max - min) * r.random()), x - 40, x + 40)
  if (Math.abs(target - x) < 10) target = clamp(x + (x > (min + max) / 2 ? -16 : 16), min, max)
  r.walk(target)
  if (r.random() < 0.5) r.me({ gx: 1, gy: -1 }, between(LOOK_MS, r.random)).me({ gx: 0, gy: 0 })
}

function look(r: Reel) {
  const facing = r.g.me.facing
  r.me({ facing: facing === 1 ? -1 : 1, gx: 1 }, between(LOOK_MS, r.random))
  r.me({ gx: 0, gy: -1 }, 900)
  r.me({ face: 'blink', gy: 0 }, BLINK_MS)
  r.me({ facing, face: 'open', gx: 1 }, between(LOOK_MS, r.random))
  r.me({ gx: 0 })
}

// Walks up to a frond with the shears shut, raises them to it, snips twice, and the cut piece tumbles down,
// turning as it falls, and lies on the ground a while before it is gone.
function trim(r: Reel) {
  const all = cutsOf(r.L, r.g)
  const dry = all.filter(one => one.isDry)
  const cut = pick(dry.length > 0 ? dry : all, r.random)
  if (cut === undefined) return stroll(r)
  r.walk(cut.x, 'snip').face(cut.facing)
  const from = hotOf(r.L, r.g.me)
  for (let k = 1; k <= 3; k++) {
    const hand = { x: Math.round(from.x + ((cut.point.x - from.x) * k) / 3), y: Math.round(from.y + ((cut.point.y - from.y) * k) / 3) }
    r.me({ arms: 'hold', tool: 'snip', hand, gy: cut.point.y < eyeOf(r.L, r.g.me).y - 4 ? -1 : 0 })
  }
  for (let k = 0; k < 2; k++) r.me({ tool: 'shears' }, SNIP_MS).me({ tool: 'snip' }, SNIP_MS)
  const fern = { ...r.g.fern, cut: [...r.g.fern.cut, [cut.frond, cut.at] as [number, number]], dry: cut.isDry ? undefined : r.g.fern.dry }
  const lines = pieceLines(r.L, fern, cut.frond, cut.at)
  const tip = lines[0]?.at(-1) ?? { x: 1, y: 0 }
  const angle = (Math.atan2(tip.y, tip.x) * 180) / Math.PI
  const flat = Math.abs(angle) < 90 ? -angle : 180 - angle
  const lowest = (turn: number) => Math.max(0, ...turned(lines, turn).flatMap(line => line.map(p => p.y)))
  const spin = cut.facing
  const end = r.L.ground - 1 - lowest(flat)
  const steps = clamp(Math.round(Math.sqrt(Math.max(1, end - cut.point.y)) * 1.8), 5, 12)
  const turnAt = (k: number) => flat - (steps - k) * 32 * spin
  // The lowest it may be at each step and every step after, so it only ever falls and never sinks into the soil.
  const floors = Array.from({ length: steps + 1 }, (_, k) => r.L.ground - 1 - lowest(turnAt(k)))
  for (let k = steps - 1; k >= 0; k--) floors[k] = Math.min(floors[k]!, floors[k + 1]!)
  for (let k = 1; k <= steps; k++) {
    const turn = turnAt(k)
    const y = Math.min(cut.point.y + (end - cut.point.y) * (k / steps) ** 1.5, floors[k]!)
    const piece = { frond: cut.frond, from: cut.at, x: Math.round(cut.point.x + spin * k * 0.8), y: Math.round(y), turn, isDry: cut.isDry }
    r.set({ fern, piece, me: { ...r.g.me, ...(k === 1 ? {} : { arms: 'carry', hand: undefined, tool: 'snip' }), ...r.watch(piece) } })
  }
  r.me({ face: 'happy', gy: 1 }, LAND_MS)
  r.set({ piece: undefined, me: { ...r.g.me, tool: undefined, arms: 'rest', face: 'open', gx: 0, gy: 0 } })
}

// How a drop poured from `from` falls: a short arc toward where the gardener faces, down to the soil.
function arcOf(L: Layout, from: P, facing: number): P[] {
  const out: P[] = []
  for (let j = 0; j < 80; j++) {
    const x = from.x + facing * 1.3 * j
    const y = from.y - j * 0.3 + (0.32 * j * (j + 1)) / 2
    const floor = surfaceAt(L, Math.round(x)) - 1
    if (y >= floor) return [...out, { x: Math.round(x), y: floor }]
    out.push({ x: Math.round(x), y: Math.round(y) })
  }
  return out
}

// The fern answers a drink: cut fronds grow back in sprout, else the young fiddlehead unrolls a stage, else it
// opens into a new frond and the next fiddlehead starts, else the whole fern perks up a while.
function answer(r: Reel) {
  const fern = r.g.fern
  const shape = fernShape(r.L, fern, 0, 0)
  if (fern.cut.length > 0) {
    const fronds = fern.cut.map(([one]) => one)
    for (let k = 1; k <= 6; k++) {
      const cut = fern.cut.map(([one, keep]): [number, number] => [one, Math.round(keep + ((shape.fronds[one]!.rachis.length - keep) * k) / 6)])
      r.fern({ cut: k === 6 ? [] : cut, fresh: fronds })
    }
    return
  }
  if (fern.grown < SLOTS.length && fern.fiddle < 1) return unrollFrames(r)
  if (fern.grown < SLOTS.length) {
    r.fern({ grown: fern.grown + 1, fiddle: 0, fresh: [FRONDS.length + fern.grown] }, 400)
    r.fern({ fiddle: 0.05 }, 300)
    return
  }
  r.fern({ perk: 0.5 }).fern({ perk: 1 }, PERK_MS).fern({ perk: 0.5 }).fern({ perk: 0 })
}

// The young fiddlehead uncurls a quarter of its way in five steps.
function unrollFrames(r: Reel, ms = FRAME_MS * 2, me: Partial<Gardener> = {}) {
  const from = r.g.fern.fiddle
  const to = Math.min(1, Math.round((from + 0.25) * 4) / 4)
  for (let k = 1; k <= 5; k++) r.fern({ fiddle: Math.round((from + ((to - from) * k) / 5) * 100) / 100 }, ms, me)
}

// Walks to the fern with the can, tips it, and a stream of drops arcs down onto the soil by the crown, each one
// splashing where it lands. Then the fern answers.
function water(r: Reel) {
  const L = r.L
  const facing = sideOf(L, r.g.me)
  const land = L.base.x - facing * Math.round(L.mound.w * 0.2)
  const probe = { ...r.g.me, x: 0, facing, arms: 'pour' as const, tool: 'pour' as const }
  const spout = hotOf(L, probe)
  const arc = arcOf(L, spout, facing)
  const reach = (arc.at(-1)?.x ?? spout.x) - spout.x
  const x = Math.round(land - reach - spout.x)
  r.walk(x, 'can').face(facing).me({ arms: 'pour', tool: 'pour', gy: 1 })
  const stream = arcOf(L, hotOf(L, r.g.me), facing)
  const pours = 16
  for (let k = 0; k < pours + stream.length; k++) {
    const drops: P[] = []
    const splashes: P[] = []
    for (let e = 0; e < pours && e <= k; e++) {
      const j = k - e
      if (j < stream.length - 1) drops.push(stream[j]!)
      else if (j === stream.length - 1 && e % 2 === 0) splashes.push(stream[j]!)
    }
    if (drops.length === 0 && splashes.length === 0) break
    r.set({ rain: drops, splashes, me: { ...r.g.me, arms: k < pours ? 'pour' : 'carry', tool: k < pours ? 'pour' : 'can' } })
  }
  r.set({ rain: [], splashes: [], me: { ...r.g.me, arms: 'carry', tool: 'can', gy: 0 } })
  answer(r)
  r.me({ face: 'happy' }, HAPPY_MS).me({ face: 'open', tool: undefined, arms: 'rest' })
}

// Mists the fronds from a little spray bottle: three puffs of fine drops fan out, dew beads on the pinnae and the
// fronds shiver.
function mist(r: Reel) {
  const L = r.L
  const facing = sideOf(L, r.g.me)
  const spot = { x: L.base.x - facing * Math.round(L.span * 0.45), y: L.base.y - Math.round(tallOf(L, r.g.fern) * 0.35) }
  r.walk(stanceFor(L, { x: spot.x - facing * 6, y: spot.y }, 'mister', facing), 'mister').face(facing).me({ arms: 'mist', tool: 'mister', gy: -1 })
  const nozzle = hotOf(L, r.g.me)
  for (let puff = 0; puff < 3; puff++) {
    for (let k = 0; k < 4; k++) {
      const drops = Array.from({ length: 6 + 3 * k }, () => {
        const d = 2 + 2 * k + 4 * r.random()
        const a = rad(-12 + (r.random() - 0.5) * 50)
        return { x: Math.round(nozzle.x + facing * d * Math.cos(a)), y: Math.round(nozzle.y + d * Math.sin(a)) }
      })
      r.set({ drops })
    }
    r.set({ drops: [] }, 250)
  }
  r.fern({ dew: true, sway: facing }, 160).fern({ sway: -facing }, 160).fern({ sway: 0 })
  r.me({ face: 'happy', arms: 'carry', gy: 0 }, HAPPY_MS).me({ face: 'open', tool: undefined, arms: 'rest' })
}

// Kneels by the young fiddlehead and, with both hands, gently rolls its curl open a notch, as the small
// gardener at a frond's tip does with every milestone, then sits back to look.
function curlSpot(L: Layout, g: Garden, facing: 1 | -1): P | undefined {
  if (g.fern.grown >= SLOTS.length || g.fern.fiddle >= 1) return undefined
  const young = fernShape(L, g.fern, 0, 0).fiddles.find(one => one.isGrowing)?.fiddle
  const top = young?.curl.at(-1) ?? young?.stem.at(-1)
  if (top === undefined) return undefined
  const spot = { x: Math.round(top.x - facing * 2), y: Math.round(top.y) }
  const x = stanceFor(L, spot, undefined, facing)
  const { min, max } = bounds(L)
  return canHold(L, spot, undefined) && x >= min && x <= max ? spot : undefined
}

function sideOf(L: Layout, me: Gardener): 1 | -1 {
  return me.x + L.kit.w / 2 < L.base.x ? 1 : -1
}

function unroll(r: Reel) {
  const L = r.L
  const facing = sideOf(L, r.g.me)
  const spot = curlSpot(L, r.g, facing)
  if (spot === undefined) return look(r)
  const legs: Legs = canHold(L, spot, undefined, 'kneel') ? 'kneel' : 'stand'
  r.walk(stanceFor(L, spot, undefined, facing)).face(facing)
  if (legs === 'kneel') r.me({ legs }, 300)
  r.me({ arms: 'push', gy: spot.y < eyeOf(L, r.g.me).y - 4 ? -1 : 0 }, 300)
  for (let k = 0; k < 2; k++) {
    r.me({ arms: 'hold', hand: spot }, UNROLL_MS)
    unrollFrames(r, UNROLL_MS / 2, { arms: 'push', hand: undefined })
    if (r.g.fern.fiddle >= 1 || k === 1) break
  }
  r.me({ arms: 'rest', face: 'happy', gy: -1 }, HAPPY_MS)
  if (r.g.fern.fiddle >= 1) r.fern({ grown: r.g.fern.grown + 1, fiddle: 0, fresh: [FRONDS.length + r.g.fern.grown] }, 400).fern({ fiddle: 0.05 }, 300)
  r.me({ legs: 'stand', face: 'open', gy: 0 })
}

// Sits down a while, grows sleepy and naps with a small z rising over its head, wakes and stretches.
function sit(r: Reel) {
  r.me({ legs: 'sit' }, between(SIT_MS, r.random))
  if (r.random() < 0.5) r.me({ gx: 1, gy: -1 }, 1500).me({ gx: 0, gy: 0 })
  r.me({ face: 'sleepy' }, 1800)
  const naps = Math.round(between(NAP_MS, r.random) / ZZ_MS)
  for (let k = 0; k < naps; k++) r.set({ zz: k, me: { ...r.g.me, face: 'asleep', lean: 1 } }, ZZ_MS)
  r.set({ zz: undefined, me: { ...r.g.me, face: 'blink', lean: 0 } }, BLINK_MS)
  r.me({ face: 'open' }, 900).me({ legs: 'stand' }, 300)
  stretch(r)
}

function stretch(r: Reel) {
  r.me({ arms: 'palm', face: 'happy' }, 250)
  r.me({ arms: 'up', legs: 'pass', lean: 1 }, 900)
  r.me({ lean: -1 }, 250)
  r.me({ arms: 'rest', legs: 'stand', face: 'open', lean: 0 })
}

function flight(from: P, to: P): P[] {
  const steps = Math.max(4, Math.round(Math.hypot(to.x - from.x, to.y - from.y) / 1.6))
  return Array.from({ length: steps }, (_, k) => {
    const t = (k + 1) / steps
    const e = t * t * (3 - 2 * t)
    return { x: Math.round(from.x + (to.x - from.x) * e), y: Math.round(from.y + (to.y - from.y) * e + Math.sin(t * Math.PI * 3) * 2) }
  })
}

// A firefly wanders in, glowing, its eyes following it, hovers over its head sprout a while, then drifts away.
// Sometimes a second one glows far off across the sky.
function firefly(r: Reel) {
  const L = r.L
  const tip = sproutTipOf(L, r.g.me)
  const fromLeft = r.random() < 0.5
  const start = { x: fromLeft ? -1 : L.w, y: Math.round(L.h * (0.1 + 0.25 * r.random())) }
  const loiter = { x: Math.round(L.w * (0.3 + 0.4 * r.random())), y: Math.round(L.h * (0.12 + 0.2 * r.random())) }
  const hover = { x: tip.x, y: Math.max(1, tip.y - 6) }
  const near = { x: hover.x + (fromLeft ? -10 : 10), y: Math.max(1, hover.y - 10) }
  const away = { x: fromLeft ? L.w : -1, y: Math.round(L.h * (0.05 + 0.2 * r.random())) }
  const far = r.random() < 0.5 ? { x: fromLeft ? L.w - 2 : 1, y: Math.round(L.h * 0.08), dir: fromLeft ? -1 : 1 } : undefined
  let k = 0
  const frame = (p: P, glow: number, ms: number, me: Partial<Gardener>) => {
    const flies: Fly[] = [{ ...p, glow }]
    if (far !== undefined) {
      const x = far.x + far.dir * k * 0.5
      if (x >= 0 && x < L.w) flies.push({ x: Math.round(x), y: Math.round(far.y + 2 * Math.sin(k * 0.25)), glow: k % 9 < 2 ? 1 : 0 })
    }
    k++
    r.set({ flies, me: { ...r.g.me, ...me } }, ms)
  }
  const glowAt = (i: number) => (i % 8 < 2 ? 2 : i % 8 === 5 ? 0 : 1)
  for (const p of [...flight(start, loiter), ...flight(loiter, near), ...flight(near, hover)]) frame(p, glowAt(k), FLY_MS, r.watch(p))
  for (let i = 0; i < 6; i++) frame(hover, i % 2 === 0 ? 2 : 1, HOVER_MS, { face: 'happy', gx: 0, gy: -1 })
  for (const p of flight(hover, away)) frame(p, glowAt(k), FLY_MS, { face: 'open', ...r.watch(p) })
  r.set({ flies: [], me: { ...r.g.me, gx: 0, gy: 0, face: 'open' } })
}

// Kneels at the edge of the mound and pats the soil three times, puffs of soil jumping, and a seedling comes up.
function pat(r: Reel) {
  const L = r.L
  const side = r.g.me.x + L.kit.w / 2 < L.base.x ? -1 : 1
  const spotX = clamp(L.base.x + side * Math.round(L.mound.w / 2 + 4 + 6 * r.random()), 3, L.w - 4)
  const facing: 1 | -1 = side === -1 ? 1 : -1
  const spot = { x: spotX, y: L.ground - 1 }
  r.walk(stanceFor(L, spot, undefined, facing)).face(facing).me({ legs: 'kneel', gy: 1 }, 300)
  for (let k = 0; k < 3; k++) {
    r.me({ arms: 'hold', hand: { x: spot.x, y: spot.y - 2 * L.kit.thick - 1 } }, PAT_MS)
    r.set({ me: { ...r.g.me, hand: spot }, specks: [{ x: spot.x - 2, y: spot.y - 1 }, { x: spot.x + 2, y: spot.y - 2 }, { x: spot.x + 1, y: spot.y - 3 }] }, PAT_MS)
    r.set({ specks: [] }, PAT_MS)
  }
  const seeds = [...r.g.fern.seeds.filter(x => Math.abs(x - spot.x) > 3), spot.x].slice(-3)
  r.fern({ seeds }, HAPPY_MS, { arms: 'rest', hand: undefined, face: 'happy' })
  r.me({ legs: 'stand', face: 'open', gy: 0 })
}

// A light shower: drops streak down and splash on the ground, the gardener looks up and holds out a hand, the
// fern sways and perks up, and dew is left on the fronds.
function rain(r: Reel) {
  const L = r.L
  const steps = between(RAIN_STEPS, r.random)
  const count = Math.max(1, Math.round(L.w / 40))
  let drops: P[] = []
  for (let k = 0; k < steps + 14; k++) {
    const splashes: P[] = []
    drops = drops.flatMap(p => {
      const next = { x: p.x, y: p.y + 3 }
      if (next.y < surfaceAt(L, p.x) - 1) return [next]
      splashes.push({ x: p.x, y: surfaceAt(L, p.x) - 1 })
      return []
    })
    if (k < steps) for (let i = 0; i < count; i++) if (r.random() < 0.75) drops.push({ x: Math.floor(r.random() * L.w), y: Math.floor(r.random() * 4) - 2 })
    const place = placeOf(L, r.g.me)
    const box = { left: place.sx(0) < place.sx(L.kit.w - 1) ? place.sx(0) : place.sx(L.kit.w - 1), top: place.top - L.kit.sprout.art.length }
    const shown = drops.filter(p => !(p.x >= box.left && p.x < box.left + L.kit.w && p.y >= box.top))
    const me: Partial<Gardener> = k === 4 ? { gy: -1 } : k === 8 ? { face: 'happy', arms: 'palm' } : k === steps ? { arms: 'rest', gy: 0 } : {}
    const sway = [0, 1, 0, -1][Math.floor(k / 6) % 4]!
    const perk = Math.min(1, Math.floor((k / steps) * 4) / 4)
    r.set({ rain: shown, splashes, fern: { ...r.g.fern, sway, perk }, me: { ...r.g.me, ...me } }, RAIN_MS)
  }
  r.set({ rain: [], splashes: [], fern: { ...r.g.fern, sway: 0, perk: 0.5, dew: true }, me: { ...r.g.me, face: 'happy', arms: 'rest', gy: 0 } }, HAPPY_MS)
  r.fern({ perk: 0 }, FRAME_MS, { face: 'open' })
}

// A leaflet lets go of a high pinna and drifts down, swinging side to side, its eyes on it all the way. From a
// wilting fern it is a crisp one, and the gardener looks on worried rather than glad.
function leaf(r: Reel) {
  const L = r.L
  const shape = fernShape(L, r.g.fern, 0, 0)
  const tips = shape.fronds.filter(one => !one.spec.isBack).flatMap(one => one.pinnae.map(p => p.line.at(-1)!)).filter(p => p.y < L.base.y - tallOf(L, r.g.fern) * 0.4)
  const from = pick(tips, r.random)
  if (from === undefined) return look(r)
  const side = r.random() < 0.5 ? -1 : 1
  const tone = r.g.fern.wilt > 0 ? ('straw' as const) : undefined
  for (let k = 0, y = from.y; y < L.ground - 1; k++, y += 1.3) {
    const p: Leaflet = { x: Math.round(clamp(from.x + side * 4 * Math.sin(k * 0.45), 1, L.w - 3)), y: Math.round(y), turn: k % 4, ...(tone === undefined ? {} : { tone }) }
    r.set({ leaf: p, me: { ...r.g.me, ...r.watch(p) } }, LEAF_MS)
  }
  r.me({ face: tone === undefined ? 'happy' : 'worried' }, 2000)
  const landed = r.g.leaf ?? from
  const litter = [...r.g.litter, { x: landed.x, y: surfaceAt(L, landed.x) - 1, turn: 0, ...(tone === undefined ? {} : { tone }) }].slice(-5)
  r.set({ leaf: undefined, litter, me: { ...r.g.me, face: 'open', gx: 0, gy: 0 } })
}

const widthOf = (art: readonly string[]) => Math.max(...art.map(row => row.length))

// Steam curling up from `from` at step `k`: three short wisps, each rising and swaying, `tall` dots high.
function steamAt(from: P, k: number, tall: number): P[] {
  const out: P[] = []
  for (let i = 0; i < 3; i++) {
    const age = k - i * Math.ceil(tall / 3)
    if (age < 0) continue
    const up = age % tall
    const x = from.x + Math.round(Math.sin((up + i * 2) * 0.9) * 1.3)
    out.push({ x, y: from.y - up }, { x: x + (up % 2 === 0 ? 1 : -1), y: from.y - up - 1 })
  }
  return out
}

// The tea set laid out from where the gardener kneels: the pot just past its front foot, the cup beyond the spout.
function teaSetAt(L: Layout, x: number, facing: 1 | -1) {
  const kit = L.kit
  const front = facing === 1 ? x + kit.w : x - 1
  const pot: Prop = { x: front + facing, y: L.ground - kit.tools.pot.art.length, facing }
  const cup: Prop = { x: pot.x + facing * (widthOf(kit.tools.pot.art) + 1), y: L.ground - kit.tools.cup.art.length, facing }
  return { pot, cup }
}

// Where it kneels for tea: on the open ground at the far left, facing away from the fern, the set by the stone.
function teaSpotOf(L: Layout) {
  const kit = L.kit
  const { min, max } = bounds(L)
  const room = 3 + widthOf(kit.tools.pot.art) + widthOf(kit.tools.cup.art)
  const x = Math.max(min, room + 2)
  return x <= max ? x : undefined
}

// A spot on a prop where a tool's working end goes, `lift` dots up.
function workAt(L: Layout, prop: Prop, tool: Tool, lift = 0): P {
  const art = L.kit.tools[tool]
  return { x: prop.x + prop.facing * art.hot.x, y: prop.y + art.hot.y - lift }
}

// Kneels on open ground, sets down a little teapot and watches the steam curl up from its lid, sets a cup beside
// it, then lifts the pot and pours. The set stays on the ground, the cup full, for a sip later.
function tea(r: Reel) {
  const L = r.L
  const kit = L.kit
  const x = teaSpotOf(L)
  if (x === undefined) return look(r)
  const facing = -1
  const { pot, cup } = teaSetAt(L, x, facing)
  const tall = kit === BIG ? 9 : 5
  const lid = { x: pot.x + facing * Math.floor(widthOf(kit.tools.pot.art) / 2), y: pot.y - 2 }
  let k = 0
  const puff = (from: P) => steamAt(from, k++, tall)
  r.walk(x, 'pot').face(facing).me({ legs: 'kneel', gy: 1 }, 300)
  r.me({ arms: 'hold', tool: 'pot', hand: workAt(L, pot, 'pot', 3) })
  r.me({ hand: workAt(L, pot, 'pot') }, 250)
  r.set({ pot, me: { ...r.g.me, arms: 'rest', tool: undefined, hand: undefined } }, 400)
  for (let i = 0; i < 12; i++) r.set({ steam: puff(lid), me: { ...r.g.me, face: i > 7 ? 'happy' : 'open' } }, STEAM_MS)
  r.set({ steam: puff(lid), me: { ...r.g.me, face: 'open', arms: 'hold', tool: 'cup', hand: workAt(L, cup, 'cup', 3) } }, STEAM_MS)
  r.set({ steam: puff(lid), me: { ...r.g.me, hand: workAt(L, cup, 'cup') } }, STEAM_MS)
  r.set({ steam: puff(lid), cup: { ...cup, isFull: false }, me: { ...r.g.me, arms: 'rest', tool: undefined, hand: undefined } }, STEAM_MS)
  // Lifts the pot over the cup and tips it: a thin stream runs into the cup and it fills.
  r.set({ pot: undefined, steam: [], me: { ...r.g.me, arms: 'hold', tool: 'pot', hand: workAt(L, pot, 'pot') } })
  r.me({ hand: workAt(L, pot, 'pot', 3) })
  const rim = workAt(L, cup, 'cup')
  const spout = { x: rim.x - facing, y: rim.y - (kit === BIG ? 4 : 3) }
  r.me({ tool: 'tip', hand: { x: spout.x - facing * 2, y: spout.y - 1 } }).me({ hand: spout }, 200)
  const pours = 10
  for (let i = 0; i < pours; i++) {
    const drops: P[] = []
    for (let y = spout.y + 1 + (i % 2); y < Math.min(rim.y, spout.y + 2 + 2 * i); y += 2) drops.push({ x: spout.x + facing, y })
    r.set({ drops, cup: { ...cup, isFull: i >= 4 } }, 160)
  }
  r.set({ drops: [], me: { ...r.g.me, tool: 'pot', hand: workAt(L, pot, 'pot', 3) } })
  r.me({ hand: workAt(L, pot, 'pot') }, 200)
  r.set({ pot, me: { ...r.g.me, arms: 'rest', tool: undefined, hand: undefined } }, 300)
  for (let i = 0; i < 10; i++) r.set({ steam: puff({ x: rim.x, y: rim.y - 1 }), me: { ...r.g.me, face: 'happy', gy: 1 } }, STEAM_MS)
  r.set({ steam: [], me: { ...r.g.me, legs: 'stand', face: 'open', gy: 0 } })
}

// Sits down by the full cup, lifts it, and sips with its eyes shut happily while steam rises off it, two or three
// times, then sets the empty cup back down on the ground.
function sip(r: Reel) {
  const L = r.L
  const kit = L.kit
  const cup = r.g.cup
  if (cup === undefined || !cup.isFull) return look(r)
  const facing = cup.facing
  const potX = r.g.pot?.x ?? cup.x - facing * (widthOf(kit.tools.pot.art) + 1)
  const front = potX - facing
  const { min, max } = bounds(L)
  const x = clamp(facing === 1 ? front - kit.w : front + 1, min, max)
  const tall = kit === BIG ? 7 : 4
  let k = 0
  r.walk(x).face(facing).me({ legs: 'sit', gy: 1 }, 600)
  r.set({ cup: undefined, me: { ...r.g.me, arms: 'hold', tool: 'full', hand: workAt(L, cup, 'full') } }, 300)
  r.me({ arms: 'lap', hand: undefined, gy: 0 }, 400)
  const sips = 2 + Math.round(r.random())
  for (let i = 0; i < sips; i++) {
    const last = i === sips - 1
    const lip = Math.round(between(SIP_MS, r.random) / STEAM_MS)
    for (let j = 0; j < lip; j++) {
      r.me({ arms: 'sip', face: 'sip', lean: 1, tool: last && j > lip / 2 ? 'cup' : 'full' })
      // At its lips the steam rises just past its face, not across its eyes.
      const lips = { x: placeOf(L, r.g.me).sx(kit.w + 1), y: hotOf(L, r.g.me).y - 1 }
      r.set({ steam: last && j > lip / 2 ? [] : steamAt(lips, k++, tall) }, STEAM_MS - FRAME_MS)
    }
    for (let j = 0; j < 4; j++) {
      r.me({ arms: 'lap', face: last ? 'happy' : 'open', lean: 0 })
      const rim = hotOf(L, r.g.me)
      r.set({ steam: last ? [] : steamAt({ x: rim.x, y: rim.y - 1 }, k++, tall) }, STEAM_MS)
    }
  }
  r.me({ face: 'happy', lean: 1 }, HAPPY_MS).me({ lean: 0 })
  r.set({ steam: [], me: { ...r.g.me, face: 'open', arms: 'hold', tool: 'cup', hand: workAt(L, cup, 'cup', 2) } })
  r.me({ hand: workAt(L, cup, 'cup') }, 200)
  r.set({ cup: { ...cup, isFull: false }, me: { ...r.g.me, arms: 'rest', tool: undefined, hand: undefined } }, 400)
  r.me({ legs: 'stand', gy: 0 })
}

// Sits under the fern with its back to the mound and reads a tiny book, its eyes down, turning a page now and
// then, once smiling at a good bit, then closes it and looks up at the fronds.
function read(r: Reel) {
  const L = r.L
  const kit = L.kit
  const side = sideOf(L, r.g.me)
  const facing: 1 | -1 = side === 1 ? -1 : 1
  const edge = L.base.x - side * Math.round(L.mound.w / 2)
  const { min, max } = bounds(L)
  const x = clamp(side === 1 ? edge - kit.w + Math.round(kit.w * 0.2) : edge - Math.round(kit.w * 0.2), min, max)
  r.walk(x).face(facing).me({ legs: 'sit' }, 500)
  r.me({ arms: 'lap', tool: 'closed', gy: 1 }, 600).me({ tool: 'book' }, 400)
  const pages = 3 + Math.round(r.random())
  for (let i = 0; i < pages; i++) {
    const ms = between(READ_MS, r.random)
    r.me({ tool: 'book', face: i === 1 ? 'sip' : 'open' }, ms * 0.6)
    r.me({ face: 'blink' }, BLINK_MS).me({ face: 'open' }, ms * 0.4)
    if (i < pages - 1) r.me({ tool: 'page' }, PAGE_MS).me({ tool: 'book' }, PAGE_MS)
  }
  r.me({ tool: 'closed', gy: 0 }, 500)
  r.me({ gx: -1, gy: -1 }, 1400)
  r.me({ arms: 'rest', tool: undefined, gx: 0, gy: 0 }, 300).me({ legs: 'stand' })
}

// Sweeps the fallen leaflets with a little broom: it walks along behind the bristles, swishing, the leaves
// skidding ahead with puffs of dust, into a dry heap away from the fern, and the heap stays a while.
function sweep(r: Reel) {
  const L = r.L
  const leaves = r.g.litter
  if (leaves.length < 2) return look(r)
  const mean = leaves.reduce((sum, one) => sum + one.x, 0) / leaves.length
  const facing: 1 | -1 = mean >= L.base.x ? 1 : -1
  const { min, max } = bounds(L)
  const offset = stanceFor(L, { x: 0, y: 0 }, 'broom', facing)
  const lowest = Math.max(2, min - offset)
  const highest = Math.min(L.w - 4, max - offset)
  if (highest - lowest < 8) return look(r)
  const along = leaves.map(one => one.x * facing)
  const at = (u: number) => clamp(u * facing, lowest, highest)
  const start = at(Math.min(...along) - 3)
  const end = at(Math.max(...along) + 4)
  if ((end - start) * facing < 6) return look(r)
  const ground = (x: number) => surfaceAt(L, x) - 1
  let litter = leaves.map(one => ({ ...one }))
  r.walk(start + offset, 'broom').face(facing)
  const swish = [0, 2, 3, 1]
  for (let i = 0, cur = start; (cur - end) * facing <= 0; i++, cur += facing) {
    const hot = { x: cur + facing * swish[i % 4]!, y: ground(cur) }
    litter = litter.map(one => ((one.x - hot.x) * facing >= -2 && (one.x - hot.x) * facing <= 1 ? { ...one, x: hot.x + facing * 2, y: ground(hot.x + facing * 2), turn: (one.turn + 1) % 2 } : one))
    const specks = i % 4 === 2 ? [{ x: hot.x - facing, y: hot.y - 1 }, { x: hot.x - facing * 2, y: hot.y - 2 }] : []
    r.set({ litter, specks, me: { ...r.g.me, x: cur + offset, facing, legs: GAIT[i % 4]!, arms: 'hold', tool: 'broom', hand: hot, lean: i % 2 === 0 ? -1 : 0, gy: 1 } }, SWEEP_MS)
  }
  const pile = { x: clamp(end + facing * 3, 3, L.w - 4), y: ground(clamp(end + facing * 3, 3, L.w - 4)) }
  r.set({ litter: [], specks: [{ x: pile.x - 2, y: pile.y - 3 }, { x: pile.x + 2, y: pile.y - 4 }], pile, me: { ...r.g.me, legs: 'stand', lean: 0 } }, 300)
  r.set({ specks: [], me: { ...r.g.me, arms: 'carry', hand: undefined, face: 'happy', gy: 0 } }, HAPPY_MS)
  r.me({ face: 'open', arms: 'rest', tool: undefined })
}

// Hums a little tune: eyes shut, swaying side to side and tapping a foot, music notes drifting up and away.
function hum(r: Reel) {
  const L = r.L
  const kit = L.kit
  const steps = 22 + Math.round(8 * r.random())
  const life = kit === BIG ? 16 : 9
  let notes: Array<P & { age: number }> = []
  for (let k = 0; k < steps || notes.length > 0; k++) {
    const place = placeOf(L, r.g.me)
    const me = r.g.me
    if (k < steps && k % 5 === 1) notes.push({ x: place.sx(kit.w - 2) + (me.facing === 1 ? 0 : -widthOf(kit.note)), y: place.top - kit.note.length, age: 0 })
    notes = notes.map(one => ({ ...one, age: one.age + 1 })).filter(one => one.age < life)
    const shown = notes.map(one => ({ x: Math.round(one.x + me.facing * one.age * 0.5 + Math.sin(one.age * 0.9) * 1.5), y: Math.round(one.y - one.age * 1.1) })).filter(p => p.y >= 0)
    const humming = k < steps
    r.set({ notes: shown, me: { ...me, face: humming ? (k % 12 < 9 ? 'sip' : 'happy') : 'open', lean: humming ? [-1, 0, 1, 0][Math.floor(k / 2) % 4]! : 0, legs: humming && k % 8 < 2 ? 'pass' : 'stand' } }, HUM_MS)
  }
  r.set({ notes: [], me: { ...r.g.me, face: 'open', lean: 0, legs: 'stand' } })
}

// Sits and gazes up at the moon. A shooting star streaks across the sky, its eyes following, and it points after
// it, smiling, then gazes a while longer.
function stargaze(r: Reel) {
  const L = r.L
  const moon = moonOf(L)
  if (moon === undefined) return look(r)
  r.me({ legs: 'sit' }, 600)
  r.me({ ...r.watch(moon) }, between(GAZE_MS, r.random))
  r.me({ face: 'blink' }, BLINK_MS).me({ face: 'open' }, 900)
  const dir = r.random() < 0.5 ? -1 : 1
  const start = { x: Math.round(L.w * (dir === -1 ? 0.85 : 0.35)), y: 1 + Math.round(moon.sky * 0.1) }
  const steps = Math.max(6, Math.round((L.w * 0.4) / 2.6))
  const path = Array.from({ length: steps }, (_, k) => ({ x: Math.round(start.x + dir * k * 2.6), y: Math.round(start.y + k * Math.min(1, (moon.sky * 0.6) / steps)) })).filter(p => p.x >= 0 && p.x < L.w && p.y < moon.sky)
  for (let k = 0; k < path.length + 3; k++) {
    const shoot = path.slice(Math.max(0, k - 3), Math.min(path.length, k + 1))
    const head = shoot.at(-1)
    r.set({ shoot, me: { ...r.g.me, ...(head === undefined ? {} : r.watch(head)) } })
  }
  r.set({ shoot: [], me: { ...r.g.me, face: 'happy', arms: 'palm' } }, HAPPY_MS)
  r.me({ arms: 'rest', face: 'open', ...r.watch(moon) }, between(GAZE_MS, r.random))
  r.me({ legs: 'stand', gx: 0, gy: 0 })
}

// The pod swings on its frond, slow at first when `ms` grows, then back to hanging still.
function wobble(r: Reel, swings: number, ms = WOBBLE_MS) {
  const pod = r.g.pod
  if (pod === undefined) return
  for (let k = 0; k < swings; k++) r.set({ pod: { ...pod, wobble: k % 2 === 0 ? 1 : -1 } }, ms)
  r.set({ pod: { ...pod, wobble: 0 } }, ms)
}

// Notices the pod: walks to stand a little way off it, looks up at it a while and smiles, and now and then
// holds a hand up toward it, and the pod gives a little wobble.
function peek(r: Reel) {
  const L = r.L
  const kit = L.kit
  const at = podAt(L, r.g)
  if (at === undefined) return look(r)
  const side = r.g.me.x + kit.w / 2 < at.x ? -1 : 1
  const facing: 1 | -1 = side === -1 ? 1 : -1
  const { min, max } = bounds(L)
  r.walk(clamp(Math.round(at.x - kit.w / 2 + side * kit.w * 0.9), min, max)).face(facing)
  r.me({ ...r.watch(at), gy: -1 }, between(LOOK_MS, r.random))
  r.me({ face: 'blink' }, BLINK_MS).me({ face: 'happy', lean: 1 }, HAPPY_MS)
  if (r.random() < 0.5) {
    r.me({ arms: 'palm', face: 'open', lean: 0 }, 700)
    wobble(r, 3, 180)
    r.me({ face: 'happy' }, HAPPY_MS)
  }
  r.me({ arms: 'rest', face: 'open', gx: 0, gy: 0, lean: 0 })
}

// Where the two stand when the pod falls: the buddy where it lands, the gardener a step off to one side, its own
// side if there is room, both on the ground in the scene.
function meetOf(L: Layout, podX: number, meX: number) {
  const { min, max } = bounds(L)
  const w = L.kit.w
  const gap = w + Math.round(w * 0.4)
  const ideal = clamp(Math.round(podX - w / 2), min, max)
  const first: 1 | -1 = meX + w / 2 < podX ? -1 : 1
  const spots = ([first, first === 1 ? -1 : 1] as const).map(side => {
    const me = clamp(ideal + side * gap, min, max)
    const pal = clamp(me - side * gap, min, max)
    return { side, me, pal, cost: Math.abs(pal - ideal) + (Math.abs(me - pal) < w + 2 ? 1000 : 0) }
  })
  return spots[1]!.cost < spots[0]!.cost ? spots[1]! : spots[0]!
}

// The ripe pod lets go. The gardener steps aside and looks up, the pod wobbles, drops with a little bounce and
// cracks open, and out pops a buddy just like the gardener but orange. It blinks and looks around, the gardener
// jumps for joy and waves, walks over and they hug, a heart rising over them. Then the buddy waves bye-bye and
// wanders off the edge of the pane, the gardener waving after it.
function buddy(r: Reel) {
  const L = r.L
  const kit = L.kit
  const pod = r.g.pod
  const from = podAt(L, r.g)
  if (pod === undefined || from === undefined) return look(r)
  const meet = meetOf(L, from.x, r.g.me.x)
  const toward: 1 | -1 = meet.side === 1 ? -1 : 1
  r.walk(meet.me).face(toward)
  r.me({ ...r.watch(from) }, between(LOOK_MS, r.random))
  // Ripe, it swings harder and harder on its frond, then lets go.
  for (const ms of [320, 320, 220, 220, WOBBLE_MS, WOBBLE_MS, WOBBLE_MS]) r.set({ pod: { ...pod, wobble: r.g.pod!.wobble === 1 ? -1 : 1 } }, ms)
  const radius = podRadius(kit, pod.stage)
  const ground = (x: number) => surfaceAt(L, x) - 1 - radius
  const start = { x: from.x - pod.wobble, y: from.y }
  const steps = clamp(Math.round(Math.sqrt(Math.max(1, ground(start.x) - start.y)) * 1.4), 4, 10)
  for (let k = 1; k <= steps; k++) {
    const fall = { x: start.x, y: Math.round(start.y + (ground(start.x) - start.y) * (k / steps) ** 2) }
    r.set({ pod: { ...pod, wobble: 0, fall }, me: { ...r.g.me, ...r.watch(fall) } })
  }
  // It lands with a squash and bounces over to where it opens, a hop or two.
  const middle = meet.pal + kit.w / 2
  r.set({ pod: { ...r.g.pod!, isSquashed: true } }, 160)
  const hops = Math.max(1, Math.ceil(Math.abs(middle - start.x) / (kit.w * 0.5)))
  let x = start.x
  for (let h = 0; h < hops; h++) {
    const to = start.x + ((middle - start.x) * (h + 1)) / hops
    const high = h === 0 ? kit.pod + 2 : Math.ceil(kit.pod / 2) + 1
    for (let k = 1; k <= 4; k++) {
      const px = Math.round(x + ((to - x) * k) / 4)
      const fall = { x: px, y: Math.round(ground(px) - high * Math.sin((Math.PI * k) / 4)) }
      r.set({ pod: { ...pod, wobble: 0, fall }, me: { ...r.g.me, ...r.watch(fall) } })
    }
    r.set({ pod: { ...r.g.pod!, isSquashed: true } }, 140)
    x = to
  }
  r.set({ pod: { ...r.g.pod!, isSquashed: false } }, 500)
  const fall = r.g.pod!.fall!
  r.set({ pod: { ...r.g.pod!, fall: { x: fall.x + 1, y: fall.y } } }, 160).set({ pod: { ...r.g.pod!, fall } }, 300)
  // It cracks open in a burst of sparkles and the buddy pops out, eyes shut, then blinks and looks around.
  const burst = (d: number) => [0, 1, 2, 3, 4].map(i => ({ x: Math.round(fall.x + Math.cos(rad(-160 + i * 35)) * (radius + d)), y: Math.round(fall.y + Math.sin(rad(-160 + i * 35)) * (radius + d)) }))
  r.set({ pod: { ...r.g.pod!, open: 1 }, sparks: burst(2) }, 200)
  r.set({ pod: { ...r.g.pod!, open: 2 }, sparks: burst(4) }, 200)
  const pal: Gardener = { ...ME, x: meet.pal, facing: toward === 1 ? -1 : 1, face: 'asleep', hop: kit === BIG ? 3 : 1 }
  r.set({ pod: undefined, isBudded: true, buddy: pal, sparks: burst(kit.w * 0.6), me: { ...r.g.me, face: 'open', gx: 0, gy: 0 } }, 220)
  r.set({ sparks: [], buddy: { ...pal, hop: 0 } }, 600)
  r.pal({ face: 'blink' }, BLINK_MS).pal({ face: 'open' }, 600)
  r.pal({ gx: -1 }, 800).pal({ gx: 0, gy: -1 }, 800).pal({ gx: 1, gy: 0 }, 500)
  r.pal({ face: 'blink' }, BLINK_MS).pal({ face: 'happy', gx: 0 }, 600)
  // The gardener jumps for joy, then the two wave hello.
  for (const hop of [2, 4, 5, 4, 2, 0]) r.me({ hop, legs: hop > 0 ? 'pass' : 'stand', arms: hop > 0 ? 'up' : 'rest', face: 'happy' })
  for (let k = 0; k < 6; k++) r.both({ arms: k % 2 === 0 ? 'wave' : 'wag' }, { arms: k % 2 === 0 ? 'wag' : 'wave' }, CHEER_MS)
  r.both({ arms: 'rest', face: 'open' }, { arms: 'rest', face: 'open' }, 400)
  // It walks over and they hug, a heart rising over the two of them.
  const overlap = kit === BIG ? 2 : 1
  r.walk(meet.pal + meet.side * (kit.w - overlap)).face(toward)
  r.both({ arms: 'hug', face: 'happy', lean: 1 }, { arms: 'hug', face: 'happy', lean: 1 }, 300)
  const top = placeOf(L, r.g.me).top - kit.sprout.art.length - kit.heart.length - 1
  const contact = Math.round((r.g.me.x + meet.pal + kit.w) / 2) - Math.floor(widthOf(kit.heart) / 2)
  const rise = kit === BIG ? 9 : 5
  for (let k = 0; k < rise; k++) {
    const sparks = k % 3 === 2 ? [] : [{ x: contact - 4 - (k % 2) * 2, y: top + 4 - k }, { x: contact + widthOf(kit.heart) + 3 + (k % 2) * 2, y: top + 2 - k }]
    r.set({ heart: { x: contact, y: Math.max(0, top - k) }, sparks }, CHEER_MS)
  }
  r.set({ heart: undefined, sparks: [] }, 300)
  r.both({ arms: 'rest', face: 'open', lean: 0 }, { arms: 'rest', face: 'open', lean: 0 }, 400)
  // It steps back and they wave bye-bye.
  r.walk(meet.me).face(toward)
  for (let k = 0; k < 8; k++) r.both({ arms: k % 2 === 0 ? 'wave' : 'wag', face: 'happy' }, { arms: k % 2 === 0 ? 'wag' : 'wave', face: 'happy' }, CHEER_MS)
  r.both({ arms: 'rest' }, { arms: 'rest', face: 'open' }, 300)
  // The buddy wanders off the far edge, glancing back once to wave, the gardener watching and waving after it.
  const away: 1 | -1 = meet.side === 1 ? -1 : 1
  const exit = away === 1 ? L.w + 2 : -kit.w - 2
  const glance = Math.round(kit.w * 1.2)
  for (let i = 0; r.g.buddy !== undefined && r.g.buddy.x !== exit; i++) {
    const b = r.g.buddy
    const eye = eyeOf(L, b)
    const me: Partial<Gardener> = { ...r.watch(eye), face: 'happy', arms: i < 24 ? (i % 4 < 2 ? 'wave' : 'wag') : 'rest' }
    if (i === glance) {
      for (let k = 0; k < 4; k++) r.set({ buddy: { ...b, facing: away === 1 ? -1 : 1, legs: 'stand', arms: k % 2 === 0 ? 'wave' : 'wag', face: 'happy', lean: 0 }, me: { ...r.g.me, ...me, arms: k % 2 === 0 ? 'wag' : 'wave' } }, CHEER_MS)
    }
    r.set({ buddy: { ...b, x: b.x + away, facing: away, legs: GAIT[i % 4]!, arms: SWING[i % 4]!, lean: i % 2 === 0 ? -1 : 0, face: 'open', gx: 0, gy: 0 }, me: { ...r.g.me, ...me } })
  }
  r.set({ buddy: undefined, me: { ...r.g.me, face: 'happy', arms: 'rest', gx: 0, gy: 0 } }, HAPPY_MS)
  r.me({ face: 'open' })
}

// The fern cut down to a fresh shrub as tall as the context window's fill `percent`: green and young again, its
// grown fronds gone and a new fiddlehead curled, with no pod on it. A pruning ends on it, and reduced motion shows
// it at once.
function shrubOf(fern: Fern, percent: number): Fern {
  return { ...GARDEN.fern, seeds: fern.seeds, tall: heightOf(percent), wilt: wiltOf(percent), fresh: FRONT }
}

const FRONT = FRONDS.flatMap((one, i) => (one.isBack ? [] : [i]))

// A pruning, for a context window just compacted or cleared: the gardener walks over with hedge shears and snips
// the old fern down in a few cuts, its clippings falling, until a small fresh shrub is left as tall as the window's
// new fill. Then he sweeps the clippings up and pats the soil round the shrub.
function prune(r: Reel) {
  const L = r.L
  const kit = L.kit
  const percent = r.g.prune ?? 0
  const from = r.g.fern.tall
  const to = heightOf(percent)
  const facing = sideOf(L, r.g.me)
  const front = { x: L.base.x - facing * Math.round(L.mound.w * 0.3), y: 0 }
  const { min, max } = bounds(L)
  r.walk(clamp(stanceFor(L, front, 'shut', facing), min, max), 'shut').face(facing)
  const cuts = clamp(Math.ceil((from - to) / CUT_SHARE), CUTS[0]!, CUTS[1]!)
  const top = L.ground - kit.legs.stand.length - kit.body.length + kit.shoulder.front.y
  const reach = { high: top - kit.up + 2, low: top + kit.down - 2 }
  for (let k = 1; k <= cuts; k++) {
    const tall = Math.round((from + ((Math.min(from, to) - from) * k) / cuts) / TALL_STEP) * TALL_STEP
    const at = clamp(L.base.y - tallOf(L, { ...r.g.fern, tall }), reach.high, reach.low)
    const hand = hotOf(L, { ...r.g.me, arms: 'carry', tool: 'shut' })
    const spot = { x: front.x, y: at }
    for (let j = 1; j <= 3; j++) r.me({ arms: 'hold', tool: 'shut', gy: -1, hand: { x: Math.round(hand.x + ((spot.x - hand.x) * j) / 3), y: Math.round(hand.y + ((spot.y - hand.y) * j) / 3) } })
    for (let j = 0; j < 2; j++) r.me({ tool: 'hedge' }, SNIP_MS).me({ tool: 'shut' }, SNIP_MS)
    // The cut falls away: the fern stands shorter and its clippings drift down to the soil.
    const old = fernShape(L, r.g.fern, 0, 0)
    const floor = L.base.y - tallOf(L, { ...r.g.fern, tall })
    const tips = old.fronds.flatMap(one => one.pinnae.map(p => p.line.at(-1)!)).filter(p => p.y < floor)
    const count = kit === BIG ? 6 : 3
    let clips: Leaflet[] = Array.from({ length: count }, (_, i) => pick(tips, r.random) ?? { x: L.base.x + (i - count / 2) * 3, y: floor - 2 }).map((p, i) => ({ x: Math.round(p.x), y: Math.round(p.y), turn: i, tone: 'ash' as const }))
    r.set({ fern: { ...r.g.fern, tall }, pod: undefined, clips, me: { ...r.g.me, arms: 'carry', hand: undefined, tool: 'shut' } })
    let litter = r.g.litter
    for (let step = 0; clips.length > 0; step++) {
      const landed: Leaflet[] = []
      clips = clips.flatMap(one => {
        const x = Math.round(clamp(one.x + Math.sin(step * 0.6 + one.turn) * 1.5, 1, L.w - 3))
        const y = one.y + 3
        if (y < surfaceAt(L, x) - 1) return [{ ...one, x, y, turn: (one.turn + 1) % 4 }]
        landed.push({ ...one, x, y: surfaceAt(L, x) - 1 })
        return []
      })
      litter = [...litter, ...landed].slice(-12)
      r.set({ clips, litter, me: { ...r.g.me, gy: 1 } })
    }
  }
  // A fresh shrub is left, no taller than the cut fern, to grow on from there. The gardener smiles at it, sweeps
  // up and pats the soil round it.
  r.fern({ ...shrubOf(r.g.fern, percent), tall: Math.min(from, to) }, 400, { arms: 'rest', tool: undefined, hand: undefined, gy: 1 })
  r.me({ face: 'happy' }, HAPPY_MS).me({ face: 'open', gy: 0 })
  if (r.g.litter.length >= 2) sweep(r)
  pat(r)
  // Any clippings the broom could not reach are cleared with the rest.
  r.set({ prune: undefined, litter: r.g.litter.filter(one => one.tone !== 'ash') })
}

const BEHAVE: Readonly<Record<Behavior, (r: Reel) => void>> = { stroll, look, trim, water, mist, unroll, sit, stretch, firefly, pat, rain, leaf, tea, sip, read, sweep, hum, stargaze, peek, buddy, prune }

// The very top of the fern, where a worried gardener looks.
function crownOf(L: Layout, fern: Fern): P {
  return { x: L.base.x, y: L.base.y - tallOf(L, fern) }
}

// A quiet stand with one blink in it, and now and then a bob of the head sprout. While the fern wilts it glances up
// at it worried now and then, and gives a sad little shake of the head, more often the drier it gets.
function rest(r: Reel) {
  const total = between(REST_MS, r.random)
  const first = Math.round(total * (0.3 + 0.4 * r.random()))
  r.set({ ...STILL_EFFECTS, me: { ...r.g.me, legs: 'stand', arms: 'rest', face: 'open', gx: 0, gy: 0, lean: 0, tool: undefined, hand: undefined } }, first)
  r.me({ face: 'blink' }, BLINK_MS)
  if (r.g.fern.wilt > 0 && r.random() < 0.3 + 0.6 * r.g.fern.wilt) {
    r.me({ ...r.watch(crownOf(r.L, r.g.fern)), face: 'worried' }, 1200)
    for (let k = 0; k < 4; k++) r.me({ gx: k % 2 === 0 ? -1 : 1, gy: 1, lean: k % 2 === 0 ? -1 : 1 }, WOBBLE_MS * 1.5)
    r.me({ gx: 0, gy: 1, lean: 0 }, 900)
  } else if (r.random() < 0.4) r.me({ face: 'open', lean: 1 }, 250).me({ lean: 0 }, 250)
  // Now and then a hanging pod gives a little wobble on its frond.
  if (r.g.pod !== undefined && r.random() < 0.3) wobble(r, 2)
  r.me({ face: 'open' }, Math.max(FRAME_MS, total - first))
}

// The garden in a scene of another size: what lies on the ground is set back on it, the gardener in bounds, nothing
// in the air, and a pod that was falling hangs on its frond again, as when the pane is resized.
function grounded(garden: Garden, L: Layout): Garden {
  const { min, max } = bounds(L)
  const kit = L.kit
  const floor = (x: number) => surfaceAt(L, x) - 1
  const pod = garden.pod === undefined ? undefined : { ...garden.pod, wobble: 0, fall: undefined, isSquashed: undefined, open: undefined }
  return {
    ...garden,
    ...STILL_EFFECTS,
    buddy: undefined,
    pod,
    me: { ...ME, x: garden.me.x < 0 ? home(L) : clamp(garden.me.x, min, max), facing: garden.me.facing },
    litter: garden.litter.filter(one => one.x > 1 && one.x < L.w - 3).map(one => ({ ...one, y: floor(one.x) })),
    pile: garden.pile === undefined ? undefined : { ...garden.pile, y: floor(garden.pile.x) },
    pot: garden.pot === undefined ? undefined : { ...garden.pot, y: L.ground - kit.tools.pot.art.length },
    cup: garden.cup === undefined ? undefined : { ...garden.cup, y: L.ground - kit.tools.cup.art.length },
  }
}

export function regrounded(garden: Garden, size: Size) {
  return grounded(garden, layoutOf(size))
}

// The gardener at the start of a behavior: standing at its spot, nothing in the air, the fern at ease. Now and
// then a frond's tip dries, so there is something to trim.
function settle(garden: Garden, L: Layout, random: () => number): Garden {
  const base = grounded(garden, L)
  let fern: Fern = { ...garden.fern, perk: 0, sway: 0, seeds: garden.fern.seeds.filter(one => one > 1 && one < L.w - 2) }
  if (fern.dew && random() < 0.4) fern = { ...fern, dew: false }
  // Things left on the ground come and go between behaviors: leaflets drop by the fern, a swept heap is gone, and
  // the tea set is cleared once the cup is empty.
  let props: Partial<Garden> = { litter: base.litter }
  if (base.pile !== undefined && random() < PILE_GONE) props = { ...props, pile: undefined }
  if (base.cup !== undefined && !base.cup.isFull && random() < TEA_GONE) props = { ...props, pot: undefined, cup: undefined }
  // A wilting fern drops more of them, crisped to straw.
  if ((props.litter?.length ?? 0) < 4 && random() < LITTER_CHANCE + 0.5 * fern.wilt) {
    const fall = Array.from({ length: 1 + Math.round(random()) }, (): Leaflet => {
      const x = clamp(Math.round(L.base.x + (random() - 0.5) * 1.6 * Math.max(8, L.span)), 3, L.w - 4)
      return { x, y: surfaceAt(L, x) - 1, turn: 0, ...(fern.wilt > 0 ? { tone: 'straw' as const } : {}) }
    })
    props = { ...props, litter: [...(props.litter ?? []), ...fall] }
  }
  // A while after the garden first shows a pod may set on a frond, once, and now and then it swells a stage.
  let pod = base.pod
  if (pod === undefined && garden.isBudded !== true && garden.age >= POD_MS && random() < POD_CHANCE) pod = podOf(L, fern)
  else if (pod !== undefined && pod.stage < RIPE && random() < POD_GROWTH) pod = { ...pod, stage: pod.stage + 1, wobble: 0 }
  const g: Garden = { ...base, ...props, pod, fern }
  if (fern.dry !== undefined || random() >= DRY_CHANCE) return g
  const dry = pick(cutsOf(L, g), random)
  return dry === undefined ? g : { ...g, fern: { ...fern, dry: [dry.frond, dry.at] } }
}

// Whether a behavior has what it needs now: something to trim, a curl to unroll, room and no set out for tea, a
// full cup to sip, leaves to sweep, a moon to gaze at, a pruning due.
function canDo(name: Behavior, L: Layout, g: Garden) {
  if (name === 'prune') return g.prune !== undefined
  if (name === 'trim') return cutsOf(L, g).length > 0
  if (name === 'unroll') return curlSpot(L, g, sideOf(L, g.me)) !== undefined
  if (name === 'tea') return g.pot === undefined && g.cup === undefined && teaSpotOf(L) !== undefined
  if (name === 'sip') return g.cup?.isFull === true
  if (name === 'sweep') return g.litter.length >= 2 && g.pile === undefined
  if (name === 'stargaze') return moonOf(L) !== undefined
  if (name === 'peek' || name === 'buddy') return g.pod !== undefined
  return true
}

// The next behavior and the rest after it, as frames to show in turn. Every list ends standing still. A pruning due
// always plays next, then a ripe pod's fall. A test can name the behavior to play.
export function act(garden: Garden, size: Size, random: () => number, only?: Behavior): Shot[] {
  const L = layoutOf(size)
  const g = settle(garden, L, random)
  const names = BEHAVIORS.filter(name => name !== garden.last && canDo(name, L, g))
  const weight = (name: Behavior) => WEIGHTS[name] * (name === 'trim' && g.fern.dry !== undefined ? 2 : 1) * (1 + (WILT_WEIGHTS[name] ?? 0) * g.fern.wilt)
  let left = random() * names.reduce((sum, name) => sum + weight(name), 0)
  const isRipe = g.pod !== undefined && g.pod.stage >= RIPE
  const name = only ?? (g.prune !== undefined ? 'prune' : isRipe ? 'buddy' : names.find(one => (left -= weight(one)) < 0)) ?? 'stroll'
  const r = new Reel({ ...g, last: name }, L, random)
  BEHAVE[name](r)
  rest(r)
  return r.shots
}

// For tests and the demo: the garden with a pod just set on the fern at `stage`, if a frond has room for one.
export function withPod(garden: Garden, size: Size, stage = 1): Garden {
  const pod = podOf(layoutOf(size), garden.fern)
  return pod === undefined ? garden : { ...garden, pod: { ...pod, stage } }
}

// For tests: the spots the shears can reach now.
export function trimmable(garden: Garden, size: Size) {
  return cutsOf(layoutOf(size), garden)
}

const stepOf = (value: number, by: number) => Math.round(value / by) * by

// The fern's height for a context window `percent` full, as a share of the tallest fern the scene holds.
export function heightOf(percent: number) {
  return Number(stepOf(SHRUB + ((1 - SHRUB) * clamp(percent, 0, 100)) / 100, TALL_STEP).toFixed(2))
}

// How far the fern has wilted for a context window `percent` full: not at all below WILT.from, all ash from WILT.full.
export function wiltOf(percent: number) {
  return Number(stepOf(clamp((percent - WILT.from) / (WILT.full - WILT.from), 0, 1), WILT_STEP).toFixed(2))
}

// The fern at once as tall and as wilted as a context window `percent` full makes it, for a pane that is still or
// out of sight. The same garden when it is so already.
export function grownTo(garden: Garden, percent: number): Garden {
  const [tall, wilt] = [heightOf(percent), wiltOf(percent)]
  return garden.fern.tall === tall && garden.fern.wilt === wilt ? garden : { ...garden, fern: { ...garden.fern, tall, wilt } }
}

// The fern one step on its way toward a context window `percent` full: a hundredth of its height and a twentieth
// of its wilt, every EASE_MS, so it grows and dries a little at a time and never jumps. The same garden once there.
export function easedTo(garden: Garden, percent: number): Garden {
  const toward = (from: number, to: number, by: number) => Number((Math.abs(to - from) <= by ? to : from + Math.sign(to - from) * by).toFixed(2))
  const [tall, wilt] = [toward(garden.fern.tall, heightOf(percent), TALL_STEP), toward(garden.fern.wilt, wiltOf(percent), WILT_STEP)]
  return garden.fern.tall === tall && garden.fern.wilt === wilt ? garden : { ...garden, fern: { ...garden.fern, tall, wilt } }
}

// A pruning for a context window just compacted or cleared to `percent`, to play next.
export function pruneTo(garden: Garden, percent: number): Garden {
  return { ...garden, prune: clamp(Math.round(percent), 0, 100) }
}

// What a pruning leaves, at once: the fresh shrub with the clippings already cleared, for a pane that is still or
// out of sight.
export function pruned(garden: Garden, percent: number): Garden {
  return { ...garden, ...STILL_EFFECTS, fern: shrubOf(garden.fern, percent), pod: undefined, litter: [], pile: undefined, prune: undefined }
}

// The crew's help after a milestone: the young fiddlehead unrolls a notch, or opens into a new frond.
export function nurtured(garden: Garden): Garden {
  const fern = garden.fern
  if (fern.grown >= SLOTS.length) return { ...garden, fern: { ...fern, fresh: FRONT } }
  if (fern.fiddle < 1) return { ...garden, fern: { ...fern, fiddle: Math.min(1, Math.round((fern.fiddle + 0.25) * 4) / 4) } }
  return { ...garden, fern: { ...fern, grown: fern.grown + 1, fiddle: 0.05, fresh: [FRONDS.length + fern.grown] } }
}

// How the big fern is doing, for the crew's chores: how wilted, whether it is a young shrub, and whether it is
// being pruned now.
export function needOf(garden: Garden) {
  return { wilt: garden.fern.wilt, isYoung: garden.fern.tall < YOUNG_TALL, isPruning: garden.prune !== undefined }
}

// For tests: how tall the fern stands in a scene, in dots from its crown to the highest dot of any frond.
export function fernHeight(garden: Garden, size: Size) {
  const L = layoutOf(size)
  const shape = fernShape(L, garden.fern, 0, 0)
  const top = Math.min(...shape.fronds.flatMap(one => [...one.rachis, ...one.pinnae.flatMap(p => p.line)]).map(p => p.y))
  return L.base.y - top
}
