import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, On } from 'claude-code'
import { BEHAVIORS, FRAME_MS, GARDEN, SCENE, act, drawGarden, sceneSize, seeded, trimmable } from '../hooks/garden'
import type { Art, Behavior, Garden, Shot, Size } from '../hooks/garden'
import { emptyRows, sceneFor } from '../hooks/register'
import { CROZIER, CURL, DIM, FROND, MOSS, SECONDARY, SPINNER, SPROUT, TIP, UNROLL, cellsOf, fit, tipAt } from '../hooks/tokens'

// The test runtime has a console, which the mod's es2023 lib does not declare.
declare const console: { log: (text: string) => void }

// Set to print a few frames of each behavior while reviewing the look.
const SHOW = false

const T0 = 1_800_000_000_000
const SECOND = 1000
const MINUTE = 60 * SECOND
const PANE_ID = 'agents-pane'
// Pane bodies the scene is drawn for: a typical docked pane, a tall one, a wide one, and down to the smallest.
const SIZES: Size[] = [
  { cells: 50, rows: 34 },
  { cells: 44, rows: 28 },
  { cells: 60, rows: 48 },
  { cells: 90, rows: 28 },
  { cells: 28, rows: 14 },
  { cells: SCENE.minCells, rows: SCENE.minRows },
]
// The only tokens the garden draws in.
const PALETTE = new Set([FROND, SPROUT, MOSS, CROZIER, SECONDARY, DIM])

type $ = Engine

// An afternoon in the garden: `count` behaviors in a row, each frame in order.
function afternoon(size: Size, seed: number, count: number) {
  const random = seeded(seed)
  const shots: Shot[] = []
  let garden: Garden = GARDEN
  for (let i = 0; i < count; i++) {
    const next = act(garden, size, random)
    shots.push(...next)
    garden = next.at(-1)?.garden ?? garden
  }
  return shots
}

function text(art: Art) {
  return art.map(row => row.map(([run]) => run).join(''))
}

function during(shots: readonly Shot[], name: Behavior) {
  return shots.filter(one => one.garden.last === name)
}

function show(title: string, art: Art) {
  if (SHOW) console.log(`\n${title}\n${text(art).join('\n')}`)
}

const isBraille = (char: string) => (char.codePointAt(0) ?? 0) >= 0x2800 && (char.codePointAt(0) ?? 0) <= 0x28ff

// Whether the scene has a moon to gaze at: stargazing falls back to looking around without one.
function hasMoon(size: Size) {
  return act(GARDEN, size, seeded(1), 'stargaze').some(one => one.garden.shoot.length > 0)
}

// Plays the named behaviors one after another from the start, each frame in order.
function play(size: Size, seed: number, names: readonly Behavior[], from: Garden = GARDEN) {
  const random = seeded(seed)
  const shots: Shot[] = []
  let garden = from
  for (const name of names) {
    const next = act(garden, size, random, name)
    shots.push(...next)
    garden = next.at(-1)?.garden ?? garden
  }
  return { shots, garden }
}

test('every behavior is picked, plays out and ends standing with nothing in the air, never faster than eight frames a second', () => {
  for (const size of SIZES.slice(0, 3)) {
    const shots = [1, 4, 6].flatMap(seed => afternoon(size, seed, 90))
    const seen = new Set(shots.map(one => one.garden.last))
    for (const name of BEHAVIORS.filter(one => one !== 'stargaze' || hasMoon(size))) expect(seen.has(name) ? name : `${name} never played at ${size.cells}x${size.rows}`).toBe(name)
    for (const one of shots) expect(one.ms).toBeGreaterThanOrEqual(FRAME_MS)
    expect(FRAME_MS).toBeGreaterThanOrEqual(SECOND / 8)
  }
  const random = seeded(3)
  let garden: Garden = GARDEN
  for (let i = 0; i < 40; i++) {
    const next = act(garden, SIZES[0]!, random)
    expect(next.length).toBeGreaterThan(0)
    expect(next.length).toBeLessThan(400)
    garden = next.at(-1)?.garden ?? garden
    expect(garden.me.legs).toBe('stand')
    expect(garden.me.tool).toBeUndefined()
    expect([garden.drops, garden.rain, garden.splashes, garden.flies, garden.specks, garden.steam, garden.notes, garden.shoot].every(one => one.length === 0)).toBe(true)
    expect(garden.piece ?? garden.leaf ?? garden.zz).toBeUndefined()
  }
})

test('mostly calm: long still rests between behaviors, and never the same thing twice in a row', () => {
  for (const size of SIZES.slice(0, 2)) {
    const shots = afternoon(size, 11, 120)
    const still = shots.filter(one => one.ms > FRAME_MS * 4).reduce((sum, one) => sum + one.ms, 0)
    const total = shots.reduce((sum, one) => sum + one.ms, 0)
    expect(still / total).toBeGreaterThan(0.6)
    const acts = shots.map(one => one.garden.last).filter((one, i, all) => i === 0 || one !== all[i - 1])
    for (let i = 1; i < acts.length; i++) expect(acts[i]).not.toBe(acts[i - 1])
  }
})

test('trimming: it walks over with the shears, snips twice, and the cut frond tumbles down, turning, to lie on the ground', () => {
  const size = SIZES[0]!
  expect(trimmable(GARDEN, size).length).toBeGreaterThan(0)
  const shots = during(afternoon(size, 5, 60), 'trim')
  expect(shots.some(one => one.garden.me.legs === 'pass' && one.garden.me.tool === 'snip')).toBe(true)
  const snips = shots.filter(one => one.garden.me.tool === 'shears').length
  expect(snips).toBeGreaterThanOrEqual(2)
  const fall = shots.filter(one => one.garden.piece !== undefined)
  expect(fall.length).toBeGreaterThan(4)
  // The first cut's fall, frame by frame: it only ever goes down.
  const start = shots.findIndex(one => one.garden.piece !== undefined)
  const end = shots.findIndex((one, i) => i > start && one.garden.piece === undefined)
  const pieces = shots.slice(start, end).map(one => one.garden.piece!)
  for (let i = 1; i < pieces.length; i++) expect(pieces[i]!.y).toBeGreaterThanOrEqual(pieces[i - 1]!.y)
  expect(new Set(pieces.map(one => one.turn)).size).toBeGreaterThan(2)
  // It lands and lies a while, then is gone, and the frond stays cut until a drink grows it back.
  expect(fall.some(one => one.ms >= 2 * SECOND)).toBe(true)
  expect(fall.at(-1)?.garden.fern.cut.length).toBeGreaterThan(0)
  show('trim', drawGarden(fall[2]!.garden, size))
})

test('watering: the can tips, drops arc down and splash, and the fern answers by regrowing, unrolling, growing a frond or perking up', () => {
  const size = SIZES[0]!
  const shots = afternoon(size, 5, 80)
  const waters = shots.map((one, i) => ({ one, i })).filter(({ one }) => one.garden.last === 'water')
  const pours = waters.filter(({ one }) => one.garden.me.tool === 'pour' && one.garden.rain.length > 2)
  expect(pours.length).toBeGreaterThan(4)
  expect(waters.some(({ one }) => one.garden.splashes.length > 0)).toBe(true)
  const before = shots[waters[0]!.i - 1]?.garden.fern ?? GARDEN.fern
  const after = shots[waters.at(-1)!.i]!.garden.fern
  const answered = after.cut.length < before.cut.length || after.fiddle !== before.fiddle || after.grown > before.grown || waters.some(({ one }) => one.garden.fern.perk > 0)
  expect(answered).toBe(true)
  show('water', drawGarden(pours[2]!.one.garden, size))
})

test('unrolling: it reaches the young fiddlehead and rolls its curl open a notch over several frames, as the tip gardener does', () => {
  const size = SIZES[0]!
  const shots = during(afternoon(size, 3, 60), 'unroll')
  expect(shots.length).toBeGreaterThan(0)
  const pushing = shots.filter(one => one.garden.me.arms === 'push' || one.garden.me.arms === 'hold')
  expect(pushing.length).toBeGreaterThan(3)
  const stages = [...new Set(shots.map(one => one.garden.fern.fiddle))]
  expect(stages.length).toBeGreaterThanOrEqual(5)
})

test('napping, misting, patting, rain, a firefly and a falling leaf each have their own frames', () => {
  const shots = afternoon(SIZES[0]!, 2, 120)
  const nap = during(shots, 'sit')
  expect(nap.some(one => one.garden.zz !== undefined && one.garden.me.face === 'asleep' && one.garden.me.legs === 'sit')).toBe(true)
  expect(nap.some(one => one.garden.me.arms === 'up')).toBe(true)
  expect(during(shots, 'mist').some(one => one.garden.me.tool === 'mister' && one.garden.drops.length > 6)).toBe(true)
  expect(during(shots, 'mist').at(-1)?.garden.fern.dew).toBe(true)
  const pat = during(shots, 'pat')
  expect(pat.some(one => one.garden.me.legs === 'kneel' && one.garden.specks.length > 0)).toBe(true)
  expect(pat.at(-1)?.garden.fern.seeds.length).toBeGreaterThan(0)
  const rain = during(shots, 'rain')
  expect(rain.some(one => one.garden.rain.length > 0 && one.garden.me.gy === -1)).toBe(true)
  expect(rain.some(one => one.garden.fern.sway !== 0)).toBe(true)
  const fly = during(shots, 'firefly')
  expect(fly.some(one => one.garden.flies.some(f => f.glow === 2) && one.garden.me.face === 'happy')).toBe(true)
  expect(during(shots, 'leaf').some(one => one.garden.leaf !== undefined)).toBe(true)
  show('nap', drawGarden(nap.find(one => one.garden.zz !== undefined)!.garden, SIZES[0]!))
})

test('making tea: it carries the pot over, kneels, sets it down, steam curls up, sets a cup beside it and pours, leaving the cup full', () => {
  for (const size of [SIZES[0]!, SIZES[4]!, SIZES[5]!]) {
    const { shots, garden } = play(size, 4, ['tea'])
    const mine = during(shots, 'tea')
    expect(mine.some(one => one.garden.me.tool === 'pot' && one.garden.me.arms === 'carry' && one.garden.me.legs === 'pass')).toBe(true)
    expect(mine.some(one => one.garden.me.legs === 'kneel')).toBe(true)
    // The pot goes down first and steams on its own, then the cup is set beside it, empty.
    const down = mine.findIndex(one => one.garden.pot !== undefined)
    const cup = mine.findIndex(one => one.garden.cup !== undefined)
    expect(down).toBeGreaterThan(0)
    expect(cup).toBeGreaterThan(down)
    expect(mine.slice(down, cup).filter(one => one.garden.steam.length > 0).length).toBeGreaterThanOrEqual(8)
    expect(mine[cup]!.garden.cup?.isFull).toBe(false)
    // It lifts and tips the pot, a stream runs down into the cup and fills it.
    const pours = mine.filter(one => one.garden.me.tool === 'tip' && one.garden.drops.length > 0)
    expect(pours.length).toBeGreaterThan(4)
    expect(pours.every(one => one.garden.pot === undefined)).toBe(true)
    const lowest = Math.max(...pours.flatMap(one => one.garden.drops.map(p => p.y)))
    expect(lowest).toBeLessThan(mine[cup]!.garden.cup!.y)
    expect(mine.some(one => one.garden.cup?.isFull === true && one.garden.steam.length > 0)).toBe(true)
    // The set stays on the ground for later, the cup full, and it stands up with empty hands.
    expect(garden.pot).toEqual(mine[down]!.garden.pot)
    expect(garden.cup?.isFull).toBe(true)
    expect(garden.me.legs).toBe('stand')
    expect(garden.me.tool).toBeUndefined()
    expect(garden.steam).toEqual([])
    if (size === SIZES[0]) show('tea', drawGarden(pours[3]!.garden, size))
  }
})

test('sipping: it sits by the full cup, lifts it to its lips with its eyes shut happily, steam rising, and sets it down empty', () => {
  for (const size of [SIZES[0]!, SIZES[4]!, SIZES[5]!]) {
    const made = play(size, 4, ['tea']).garden
    const { shots, garden } = play(size, 5, ['sip'], made)
    const mine = during(shots, 'sip')
    expect(mine.some(one => one.garden.me.legs === 'sit')).toBe(true)
    // While it holds the cup, the cup is off the ground.
    const lips = mine.filter(one => one.garden.me.arms === 'sip')
    expect(lips.length).toBeGreaterThan(6)
    expect(lips.every(one => one.garden.cup === undefined && one.garden.me.face === 'sip' && (one.garden.me.tool === 'full' || one.garden.me.tool === 'cup'))).toBe(true)
    expect(lips.filter(one => one.garden.steam.length > 0).length).toBeGreaterThan(4)
    // Two or three sips: lips, lap, lips again.
    const turns = mine.map(one => one.garden.me.arms).filter((one, i, all) => one === 'sip' && all[i - 1] !== 'sip').length
    expect(turns).toBeGreaterThanOrEqual(2)
    expect(turns).toBeLessThanOrEqual(3)
    // The empty cup goes back where it was, and the pot never moved.
    expect(garden.cup).toEqual({ ...made.cup!, isFull: false })
    expect(garden.pot).toEqual(made.pot)
    expect([garden.me.legs, garden.me.tool, garden.steam.length]).toEqual(['stand', undefined, 0])
    if (size === SIZES[0]) show('sip', drawGarden(lips[2]!.garden, size))
  }
  // Without a full cup there is nothing to sip, so it is never picked.
  const shots = afternoon(SIZES[0]!, 9, 120)
  shots.forEach((one, i) => {
    if (one.garden.last === 'sip' && shots[i - 1]?.garden.last !== 'sip') expect(shots[i - 1]?.garden.cup?.isFull).toBe(true)
  })
})

test('the tea set stays out between behaviors: tea leads to a sip soon after, and the empty set is cleared away later', () => {
  for (const size of SIZES.slice(0, 2)) {
    const shots = afternoon(size, 9, 150)
    const acts = shots.map(one => one.garden.last).filter((one, i, all) => i === 0 || one !== all[i - 1])
    const teas = acts.flatMap((one, i) => (one === 'tea' ? [i] : []))
    expect(teas.length).toBeGreaterThan(1)
    // Every pot of tea is drunk before the next one is made, usually within a few behaviors.
    const gaps = teas.slice(0, -1).map(i => acts.indexOf('sip', i) - i)
    for (let k = 1; k < teas.length; k++) expect(acts.slice(teas[k - 1]!, teas[k]!).includes('sip')).toBe(true)
    expect(gaps.filter(gap => gap <= 6).length).toBeGreaterThanOrEqual(Math.ceil(gaps.length / 2))
    // A full cup waits through other behaviors, and an emptied set is gone before the next tea.
    expect(shots.some(one => one.garden.cup?.isFull === true && one.garden.last !== 'tea' && one.garden.last !== 'sip')).toBe(true)
    expect(shots.some((one, i) => i > 0 && one.garden.pot === undefined && shots[i - 1]!.garden.pot !== undefined && shots[i - 1]!.garden.last === 'sip' && one.garden.last !== 'sip')).toBe(true)
  }
})

test('reading: it sits under the fern, opens a tiny book in its lap, turns pages, smiles once, then closes it and looks up', () => {
  for (const size of [SIZES[0]!, SIZES[5]!]) {
    const { shots, garden } = play(size, 6, ['read'])
    const mine = during(shots, 'read')
    const lap = mine.filter(one => one.garden.me.legs === 'sit' && one.garden.me.arms === 'lap')
    expect(lap.some(one => one.garden.me.tool === 'closed')).toBe(true)
    expect(lap.filter(one => one.garden.me.tool === 'book').length).toBeGreaterThan(5)
    expect(lap.filter(one => one.garden.me.tool === 'page').length).toBeGreaterThanOrEqual(2)
    expect(lap.some(one => one.garden.me.tool === 'book' && one.garden.me.gy === 1)).toBe(true)
    expect(lap.some(one => one.garden.me.face === 'sip')).toBe(true)
    expect(lap.at(-1)!.garden.me.tool).toBe('closed')
    expect(mine.some(one => one.garden.me.gy === -1 && one.garden.me.tool === 'closed')).toBe(true)
    expect([garden.me.legs, garden.me.tool]).toEqual(['stand', undefined])
    if (size === SIZES[0]) show('read', drawGarden(lap.find(one => one.garden.me.tool === 'page')!.garden, size))
  }
})

test('sweeping: fallen leaflets are swept along ahead of the broom into a heap, with puffs of dust, and the heap is gone later', () => {
  for (const size of [SIZES[0]!, SIZES[4]!]) {
    const fallen = play(size, 8, ['leaf', 'look', 'leaf']).garden
    expect(fallen.litter.length).toBeGreaterThanOrEqual(2)
    const { shots, garden } = play(size, 3, ['sweep'], fallen)
    const mine = during(shots, 'sweep')
    const strokes = mine.filter(one => one.garden.me.tool === 'broom' && one.garden.me.arms === 'hold')
    expect(strokes.length).toBeGreaterThan(5)
    expect(new Set(strokes.map(one => one.garden.me.hand?.x)).size).toBeGreaterThan(3)
    expect(strokes.some(one => one.garden.specks.length > 0)).toBe(true)
    // The leaves only ever move one way, the way it sweeps.
    const way = strokes[0]!.garden.me.facing
    for (let i = 1; i < strokes.length; i++) {
      const [before, after] = [strokes[i - 1]!.garden.litter, strokes[i]!.garden.litter]
      after.forEach((one, k) => expect((one.x - before[k]!.x) * way).toBeGreaterThanOrEqual(0))
    }
    expect(garden.litter).toEqual([])
    expect(garden.pile).toBeDefined()
    expect([garden.me.legs, garden.me.tool]).toEqual(['stand', undefined])
    if (size === SIZES[0]) show('sweep', drawGarden(strokes[4]!.garden, size))
  }
  const shots = afternoon(SIZES[0]!, 9, 150)
  expect(shots.some((one, i) => i > 0 && shots[i - 1]!.garden.pile !== undefined && one.garden.pile === undefined)).toBe(true)
})

test('humming: it sways with its eyes shut and taps a foot while music notes drift up and away', () => {
  for (const size of [SIZES[0]!, SIZES[5]!]) {
    const { shots, garden } = play(size, 2, ['hum'])
    const mine = during(shots, 'hum')
    const notes = mine.filter(one => one.garden.notes.length > 0)
    expect(notes.length).toBeGreaterThan(10)
    expect(Math.max(...mine.map(one => one.garden.notes.length))).toBeGreaterThanOrEqual(2)
    expect(new Set(mine.map(one => one.garden.me.lean))).toEqual(new Set([-1, 0, 1]))
    expect(mine.some(one => one.garden.me.face === 'sip')).toBe(true)
    expect(mine.some(one => one.garden.me.legs === 'pass')).toBe(true)
    // A note rises as it drifts: its top row only goes up.
    const tops = notes.map(one => Math.min(...one.garden.notes.map(p => p.y)))
    expect(Math.min(...tops)).toBeLessThan(tops[0]!)
    expect([garden.notes.length, garden.me.lean, garden.me.face]).toEqual([0, 0, 'open'])
    if (size === SIZES[0]) show('hum', drawGarden(notes[8]!.garden, size))
  }
})

test('stargazing: under the moon it sits and gazes up, a shooting star streaks by, its eyes follow, and it points after it', () => {
  const size = SIZES[0]!
  expect(hasMoon(size)).toBe(true)
  const { shots, garden } = play(size, 3, ['stargaze'])
  const mine = during(shots, 'stargaze')
  expect(mine.some(one => one.garden.me.legs === 'sit' && one.garden.me.gy === -1 && one.ms >= 2 * SECOND)).toBe(true)
  const streak = mine.filter(one => one.garden.shoot.length > 0)
  expect(streak.length).toBeGreaterThan(4)
  expect(new Set(streak.map(one => one.garden.shoot.at(-1)!.x)).size).toBeGreaterThan(4)
  expect(streak.every(one => one.garden.shoot.length <= 4)).toBe(true)
  expect(mine.some(one => one.garden.me.arms === 'palm' && one.garden.me.face === 'happy')).toBe(true)
  expect([garden.shoot.length, garden.me.legs]).toEqual([0, 'stand'])
  // Without a moon it is never picked.
  const moonless = SIZES.find(one => !hasMoon(one))!
  expect(afternoon(moonless, 4, 60).some(one => one.garden.last === 'stargaze')).toBe(false)
  show('stargaze', drawGarden(streak[2]!.garden, size))
})

test('the new behaviors draw every frame to the scene exactly, in both gardeners, in the garden\'s tokens only', () => {
  for (const size of SIZES) {
    const tea = play(size, 4, ['tea', 'sip', 'read', 'leaf', 'look', 'leaf', 'sweep', 'hum', 'stargaze'])
    for (const shot of tea.shots) {
      const art = drawGarden(shot.garden, size, 'a cup of fern tea')
      expect(art.length).toBe(size.rows)
      const lines = art.map(row => row.map(([run]) => run).join(''))
      expect(lines.filter(line => cellsOf(line) !== size.cells || Array.from(line).length !== size.cells)).toEqual([])
      expect(lines.flatMap(line => Array.from(line)).filter(char => !isBraille(char) && !/^[ a-z…-]$/.test(char))).toEqual([])
      expect(art.flatMap(row => row.flatMap(([, tone]) => (tone === undefined || PALETTE.has(tone) ? [] : [tone.hex])))).toEqual([])
    }
    expect(tea.shots.every(one => one.ms >= FRAME_MS)).toBe(true)
  }
})

test('every frame fills its scene exactly, one cell a glyph, in the garden\'s tokens only, with soil along the bottom', () => {
  for (const size of SIZES) {
    for (const shot of [{ garden: GARDEN, ms: 0 }, ...afternoon(size, 2, 16).filter((_, i) => i % 5 === 0)]) {
      const art = drawGarden(shot.garden, size, 'napping in the shade')
      expect(art.length).toBe(size.rows)
      // Checked in bulk: one expect per frame keeps the test quick.
      const lines = art.map(row => row.map(([run]) => run).join(''))
      expect(lines.filter(line => cellsOf(line) !== size.cells || Array.from(line).length !== size.cells)).toEqual([])
      expect(lines.flatMap(line => Array.from(line)).filter(char => !isBraille(char) && !/^[ a-z…-]$/.test(char))).toEqual([])
      expect(art.flatMap(row => row.flatMap(([, tone]) => (tone === undefined || PALETTE.has(tone) ? [] : [tone.hex])))).toEqual([])
      const rows = text(art)
      expect(rows.at(-1)).toContain(fit('napping in the shade', size.cells - 2))
      // The ground line runs across the scene above the soil.
      expect(rows.slice(-3).some(line => (line.match(/[⠁-⣿]/gu) ?? []).length > size.cells / 2)).toBe(true)
    }
  }
})

test('the scene grows with the pane: every row and column of the body at any size, the phrase alone when too small', () => {
  expect(sceneSize(120, 80)).toEqual({ cells: 120, rows: 80 })
  expect(sceneSize(SCENE.minCells - 1, 40)).toBeUndefined()
  expect(sceneSize(40, SCENE.minRows - 1)).toBeUndefined()
  for (const cells of [16, 24, 30, 44, 50, 60, 90]) {
    for (const height of [6, 9, 14, 30, 36, 50]) {
      const size = sceneFor(cells, height)
      const rows = emptyRows(cells, height, afternoon(size ?? SIZES.at(-1)!, cells + height, 3).at(-1)?.garden)
      expect(rows.length).toBeLessThanOrEqual(Math.max(1, height - 2))
      if (size !== undefined) {
        expect(rows.length).toBe(height - 2)
        for (const row of rows) expect(cellsOf(row.map(one => one.text).join(''))).toBe(cells)
      } else {
        expect(rows.filter(row => row.length > 0).length).toBe(1)
      }
    }
  }
  // A big pane gets the big gardener, a small one the small: the same creature drawn twice as fine.
  const dots = (size: Size) => text(drawGarden(GARDEN, size)).join('').length
  expect(dots({ cells: 50, rows: 34 })).toBeGreaterThan(dots({ cells: 24, rows: 12 }))
})

// The tip gardener's dots, without its bottom row (its feet), so a walking frame compares with the still one.
function body(glyphs: string) {
  return Array.from(glyphs).map(char => ((char.codePointAt(0) ?? 0) - 0x2800) & ~0xc0)
}

test('the tip gardener is two braille cells, walks in place with only its feet moving, and holds still without a step', () => {
  expect(cellsOf(TIP)).toBe(2)
  const frames = SPINNER.map((_, step) => tipAt(step))
  for (const frame of frames) {
    expect(Array.from(frame.tip).every(isBraille)).toBe(true)
    expect(cellsOf(frame.tip)).toBe(2)
    expect(body(frame.tip)).toEqual(body(TIP))
    expect(frame.curl).toBe(CURL)
  }
  // Its feet trade places at least once a few steps, at the coil's own pace.
  expect(new Set(frames.map(frame => frame.tip)).size).toBeGreaterThanOrEqual(2)
  expect(tipAt(undefined)).toEqual({ tip: TIP, curl: CURL, isUnrolling: false, isFresh: false })
})

test('a milestone unrolls the curl ahead one notch a step, then the new segment stays fresh a while and settles', () => {
  for (const char of UNROLL) {
    expect(isBraille(char)).toBe(true)
    expect(cellsOf(char)).toBe(1)
  }
  const unrolled = UNROLL.map((_, since) => tipAt(3, since))
  expect(unrolled.map(one => one.curl)).toEqual(UNROLL)
  expect(unrolled.every(one => one.isUnrolling && one.isFresh)).toBe(true)
  const after = tipAt(3, UNROLL.length)
  expect(after.curl).toBe(CURL)
  expect(after.isUnrolling).toBe(false)
  expect(after.isFresh).toBe(true)
  expect(tipAt(3, 60).isFresh).toBe(false)
  if (SHOW) console.log([TIP, ...SPINNER.slice(0, 4).map((_, step) => tipAt(step).tip + CURL), ...UNROLL.map(curl => TIP + curl)].join('\n'))
})

function agent(id: string): AgentInfo {
  return {
    id,
    description: id,
    label: id,
    type: 'implementer',
    status: 'running',
    kind: 'local_agent',
    taskStatus: 'running',
    startTime: T0,
    cwd: '/',
    model: 'claude-opus-5-5',
    tokenCount: 0,
    tokenSamples: [],
    hasRow: true,
  }
}

function setup(on: On, world: { list: AgentInfo[]; isShown: boolean }, isStill = false) {
  const clock = mock.clock(on, { now: T0 })
  const frames: number[] = []
  on('state.set', (_, e, next) => {
    if (e.key === 'gardenFrame') frames.push(clock.now())
    return next(e)
  })
  on('env.get', (_, e) => ({ value: e.name === 'COLORTERM' ? 'truecolor' : e.name === 'FERN_REDUCED_MOTION' && isStill ? '1' : undefined }))
  on('agent.list', () => ({ value: world.list }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [{ id: PANE_ID, title: 'Agents', isShown: world.isShown, isFocused: false, isPlaced: true }] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: {} }))
  return { clock, frames }
}

const PANE = { plugin: 'fern', surface: 'terminal', component: 'Pane', requestId: PANE_ID, viewport: { columns: 180, rows: 45, isFullscreen: true }, props: { title: 'Agents', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 36 }, view: {} } } as const

function flat(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as { children?: unknown[] }).children ?? []).map(flat).join('')
}

test('the gardener plays while the empty pane is shown, at eight frames a second at most, and stops the moment an agent starts', async ($, on) => {
  const world = { list: [] as AgentInfo[], isShown: true }
  const { clock, frames } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  const first = flat(await ui.drawn())
  await clock.advance(MINUTE)
  expect(frames.length).toBeGreaterThan(10)
  for (let i = 1; i < frames.length; i++) expect((frames[i] ?? 0) - (frames[i - 1] ?? 0)).toBeGreaterThanOrEqual(FRAME_MS)
  expect(flat(await ui.drawn())).not.toBe(first)

  world.list = [agent('a1')]
  await $.turn.start({ text: '', turnId: 't', agentId: 'a1' })
  await clock.settle()
  const count = frames.length
  await clock.advance(MINUTE)
  expect(frames.length).toBe(count)
  expect(flat(await ui.drawn())).toContain('implementer')
  await ui.unmount()
})

test('a hidden pane puts the gardener to rest: no frames while nobody can see it', async ($, on) => {
  const world = { list: [] as AgentInfo[], isShown: false }
  const { clock, frames } = setup(on, world)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await clock.advance(MINUTE)
  expect(frames.length).toBe(0)
  await ui.unmount()
})

test('under reduced motion the garden holds one still, detailed frame that fills the pane', async ($, on) => {
  const world = { list: [] as AgentInfo[], isShown: true }
  const { clock, frames } = setup(on, world, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  const first = flat(await ui.drawn())
  await clock.advance(MINUTE)
  expect(frames.length).toBe(0)
  expect(flat(await ui.drawn())).toBe(first)
  const size = sceneFor(PANE.props.bodyColumns, PANE.props.scroll.bodyRows)
  expect(size).toEqual({ cells: 50, rows: 34 })
  if (size !== undefined) for (const row of text(drawGarden(GARDEN, size)).slice(0, -1)) expect(first).toContain(row)
  await ui.unmount()
})
