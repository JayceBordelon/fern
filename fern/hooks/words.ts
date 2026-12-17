// Fern's voice: the silly words it says while it works, kept in one place so they are easy to add to.
// Every word is lowercase, fern, forest or garden themed, kind, and no longer than its set's cap.

// What Claude is up to while a turn runs, in the prompt spinner and the band.
export const WORKING: readonly string[] = [
  'photosynthesizing', 'unfurling', 'fiddleheading', 'sporulating', 'mossing about', 'rhizoming', 'dew-sipping',
  'composting thoughts', 'chlorophylling', 'canopy-gazing', 'mulching', 'sprouting opinions', 'leaf-peeping',
  'root-rummaging', 'frond-fluffing', 'pinna-preening', 'germinating', 'loam-loafing', 'humus-humming',
  'sap-sloshing', 'xylem-zipping', 'phloem-flowing', 'stomata-breathing', 'spore-spritzing', 'sorus-sorting',
  'rachis-stretching', 'crozier-curling', 'uncurling slowly', 'leaf-litter diving', 'bark-reading', 'twig-twiddling',
  'acorn-pondering', 'pinecone-counting', 'lichen-licking', 'mycelium-messaging', 'mushroom-whispering',
  'truffle-sniffing', 'fern-flexing', 'greening up', 'photon-snacking', 'sunbeam-slurping', 'rain-rehearsing',
  'puddle-pondering', 'drizzle-dancing', 'mist-marinating', 'fog-foraging', 'dew-collecting', 'petal-plucking',
  'bud-burping', 'seedling-sitting', 'sprout-scouting', 'shoot-shooting', 'vine-wiggling', 'tendril-tangling',
  'ivy-climbing', 'creeper-creeping', 'bramble-bumbling', 'thicket-thinking', 'hedge-hopping', 'grove-grooving',
  'glade-gliding', 'dell-dawdling', 'meadow-moseying', 'moss-mapping', 'moss-mattressing', 'loam-licking',
  'soil-sifting', 'pebble-polishing', 'root-rooting', 'taproot-tapping', 'tuber-tinkering', 'bulb-brainstorming',
  'corm-conferring', 'seed-scheming', 'pollen-plotting', 'nectar-negotiating', 'bee-befriending', 'worm-wrangling',
  'beetle-bargaining', 'snail-pacing', 'slug-sledding', 'ladybug-luring', 'frog-consulting', 'newt-nudging',
  'owl-hooting', 'squirrel-stashing', 'chipmunk-cheeking', 'deer-dodging', 'fox-trotting', 'badger-badgering',
  'hedgehog-hugging', 'toadstool-tapping', 'mushroom-munching', 'compost-cooking', 'mulch-mixing', 'humus-hoarding',
  'leaf-lettering', 'vein-tracing', 'chloroplast-chasing', 'sugar-spinning', 'starch-stashing', 'cellulose-stacking',
  'lignin-lifting', 'wood-wide-webbing', 'fungi-phoning', 'mycorrhiza-mingling', 'root-networking',
  'canopy-climbing', 'understory-snooping', 'forest-bathing', 'shade-seeking', 'sun-fleck-chasing',
  'light-gap-lurking', 'treeline-tiptoeing', 'log-rolling', 'stump-sitting', 'hollow-hiding', 'burrow-browsing',
  'nest-nesting', 'twig-knitting', 'thatch-thinking', 'grass-guessing', 'clover-counting', 'dandelion-wishing',
  'fluff-launching', 'seed-sailing', 'wind-hitching', 'breeze-borrowing', 'rainwater-reading', 'cloud-courting',
  'thunder-thinking', 'rainbow-rummaging', 'weed-whispering', 'garden-gossiping', 'potting up', 'repotting ideas',
  'pruning branches', 'grafting plans', 'staking claims', 'trellis-training', 'seed-tray-tending', 'cold-framing',
  'greenhousing', 'watering slowly', 'misting leaves', 'dew-point-plotting', 'humidity-hugging',
  'fern-gully-gliding', 'glen-gliding', 'ravine-rambling', 'brook-babbling', 'creek-crossing', 'streamside-sulking',
  'pond-skimming', 'lily-padding', 'reed-reading', 'rush-rushing', 'sedge-sorting', 'cattail-counting',
  'marsh-mumbling', 'bog-bouncing', 'peat-pondering', 'sphagnum-squishing', 'swamp-swanning', 'mangrove-musing',
  'rainforest-raving', 'jungle-juggling', 'epiphyte-eyeing', 'bromeliad-bathing', 'orchid-ogling', 'vine-voguing',
  'liana-lounging', 'treehopper-tapping', 'cicada-syncing', 'cricket-clocking', 'firefly-flickering',
  'glowworm-glowing', 'moth-moonlighting', 'moonlight-mulling', 'night-blooming', 'dawn-dewing', 'sunrise-sipping',
  'noon-napping', 'dusk-dreaming', 'season-stretching', 'spring-springing', 'summer-simmering', 'autumn-auditing',
  'leaf-turning', 'frost-fretting', 'winter-wintering', 'snowmelt-sipping', 'thaw-thinking', 'sap-rising',
  'budbreak-brewing', 'leafing out', 'blooming slightly', 'fruiting ideas', 'berry-brainstorming', 'nut-gathering',
  'cone-collecting', 'needle-knitting', 'resin-reasoning', 'amber-aging', 'fossil-fondling', 'spore-printing',
  'gill-gazing', 'cap-tipping', 'stem-stretching', 'node-noodling', 'internode-idling', 'leaflet-launching',
  'pinnule-polishing', 'frondescing', 'circinating', 'vernating', 'indusium-inspecting', 'sori-scattering',
  'prothallus-plotting', 'gametophyting', 'sporophyte-sprinting',
]

// What a running agent is up to, on its pane row. Picked when it starts and kept.
export const AGENT_STATES: readonly string[] = [
  'unfurling', 'uncoiling', 'sprouting', 'budding', 'leafing out', 'greening', 'growing', 'reaching up', 'rooting',
  'rhizoming', 'branching', 'spreading', 'twining', 'climbing', 'creeping', 'rambling', 'sunning', 'photosynthing',
  'sipping dew', 'soaking rain', 'drinking deep', 'stretching', 'fanning out', 'fronding', 'pinnating', 'sporing',
  'seeding', 'germinating', 'waking up', 'yawning green', 'peeking out', 'nosing up', 'poking soil', 'cracking seed',
  'pushing through', 'leaning in', 'tilting sunward', 'chasing light', 'basking', 'dappling', 'rustling', 'swaying',
  'fluttering', 'nodding', 'wobbling', 'bobbing', 'drifting', 'humming', 'murmuring', 'whispering', 'mulling',
  'musing', 'pondering', 'foraging', 'rummaging', 'digging', 'burrowing', 'tunneling', 'scurrying', 'nibbling',
  'munching', 'weaving', 'knitting roots', 'tangling', 'coiling', 'curling up', 'spiralling', 'twirling',
  'sprawling', 'crowding in', 'filling out', 'thickening', 'ripening', 'blooming', 'budding off', 'bolting',
  'shooting up', 'thriving', 'flourishing', 'lushening', 'mossing', 'dewing', 'misting', 'fogging up',
]

// A finished agent, on its pane row and in its toast.
export const DONE_WORDS: readonly string[] = [
  'fully unfurled', 'frond and proud', 'in full leaf', 'photosynthed', 'leafed out', 'in bloom', 'lush', 'verdant',
  'green and done', 'grown up', 'fully fronded', 'sun-kissed', 'well watered', 'deep rooted', 'sturdy stemmed',
  'spore-ready', 'seeded', 'ripe', 'harvested', 'picked fresh', 'bushy', 'thriving', 'flourishing', 'evergreen',
  'in its prime', 'pruned neat', 'potted up', 'standing tall', 'tall and leafy', 'fluffed', 'pinnate', 'open wide',
  'uncurled', 'spread out', 'canopy-high', 'mossy-chill', 'dew-kissed', 'fern-tastic', 'leafy-chill', 'sprouted',
  'sapling-strong', 'twiggy-fine', 'garden-fresh', 'shade-happy', 'sunlit', 'blossomed', 'dappled', 'wild and done',
  'rooted in', 'branched out', 'grove-grown', 'bloomed', 'full fronded', 'perennial', 'crisp and green',
  'forest-ready', 'lushed out', 'plump', 'done and dewy', 'glade-glad', 'growth spurted',
]

// A failed agent, on its pane row and in its toast.
export const FAILED_WORDS: readonly string[] = [
  'wilted', 'crispy', 'overwatered', 'underwatered', 'slug-nibbled', 'root bound', 'frostbitten', 'sunscorched',
  'browned', 'droopy', 'leggy', 'bolted', 'mildewed', 'moldy', 'rotted', 'blighted', 'aphid-bitten', 'snail-snacked',
  'trampled', 'uprooted', 'weeded out', 'composted', 'dried out', 'parched', 'waterlogged', 'leaf-curled',
  'yellowed', 'spindly', 'stunted', 'shriveled', 'flopped', 'toppled', 'gnawed', 'munched', 'chewed up',
  'deer-nibbled', 'rabbit-raided', 'frosted', 'sun-wilted', 'pot-bound', 'fungus-fuzzed', 'rusted', 'damped off',
  'leaf-dropped', 'limp',
]

// Nothing running: the band and the empty pane's caption.
export const IDLE_PHRASES: readonly string[] = [
  'dormant', 'napping in the shade', 'waiting for rain', 'resting roots', 'curled up', 'sleeping in',
  'under the leaves', 'dozing in the moss', 'quiet as a fern', 'lying fallow', 'overwintering', 'sun-napping',
  'dew-dreaming', 'listening to rain', 'counting raindrops', 'idling in the glade', 'loafing in loam',
  'basking quietly', 'still as stone', 'hush of the forest', 'mossy and still', 'waiting for spring',
  'in the understory', 'tucked in', 'snoozing in soil', 'dreaming of sun', 'pondering puddles', 'cozy in compost',
  'holding still', 'growing quietly', 'just vibing', 'humming softly', 'leaf-loafing', 'watching clouds',
  'shade-sitting', 'nested in', 'a quiet glade', 'ferns at rest', 'the forest sleeps', 'sap at rest', 'taking root',
  'still curled', 'calm canopy', 'peaceful pinnae', 'spores asleep',
]

// The line that closes a turn, after `╰─❦`.
export const TURN_ENDS: readonly string[] = [
  'unfurled', 'frond and done', 'fully fronded', 'leafed out', 'grown and done', 'bloomed', 'in full leaf',
  'sprouted', 'uncurled', 'opened up', 'canopy reached', 'sun found', 'rooted', 'harvest in', 'ripe and ready',
  'a fresh frond', 'another leaf', 'new growth', 'spores sent', 'seeds sown', 'watered', 'pruned', 'potted',
  'photosynthesized', 'dew delivered', 'sap flowed', 'crozier open', 'pinnae out', 'fully green', 'greened',
  'done growing', 'leafy finish', 'a tidy frond', 'ferned', 'grown', 'garden tended', 'forest fed', 'roots set',
  'stem stood', 'bud burst', 'well grown', 'blossomed',
]

// The longest word each set may hold, in cells. The band, the prompt spinner and the pane pad to these, so a new
// word never moves anything beside it.
export const CAPS = { working: 20, agent: 15, done: 15, failed: 15, idle: 22, turnEnd: 22 }

export const VOICE = {
  working: WORKING,
  agent: AGENT_STATES,
  done: DONE_WORDS,
  failed: FAILED_WORDS,
  idle: IDLE_PHRASES,
  turnEnd: TURN_ENDS,
}
export type VoiceSet = keyof typeof VOICE

// A turn's spinner word holds for five seconds: long enough to read a twenty cell phrase twice at a glance,
// short enough that a half minute wait shows six of them. It changes on a clock second the band already redraws,
// so a new word costs no extra frame.
export const WORD_MS = 5000

// A small seeded generator (mulberry32), so each session draws its own order and a test can repeat one.
export function seeded(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// A shuffle bag: every word comes out once before any comes out again, and a new round never starts with the
// word the last round ended on.
export class Bag {
  private order: string[] = []
  private last: string | undefined

  constructor(
    private readonly words: readonly string[],
    private readonly random: () => number,
  ) {}

  next() {
    if (this.order.length === 0) this.refill()
    const word = this.order.pop() ?? ''
    this.last = word
    return word
  }

  private refill() {
    const order = [...this.words]
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1))
      const held = order[i] as string
      order[i] = order[j] as string
      order[j] = held
    }
    // Words are drawn from the end, so the round's first word is the last one here.
    const first = order.length - 1
    const last = this.last
    if (first > 0 && last !== undefined && order[first] === last) {
      order[first] = order[0] as string
      order[0] = last
    }
    this.order = order
  }
}

// The session's bags, one per set, until session.start seeds them for the session.
const UNSEEDED = 1
let bags = makeBags(UNSEEDED)

function makeBags(seed: number) {
  const random = seeded(seed)
  return Object.fromEntries(Object.entries(VOICE).map(([name, words]) => [name, new Bag(words, random)])) as Record<VoiceSet, Bag>
}

// Seeds the bags for a session, from something that differs between sessions.
export function seedVoice(seed: string | number) {
  const text = String(seed)
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  bags = makeBags(hash >>> 0)
  turn = undefined
  idle = { band: bags.idle.next(), caption: bags.idle.next() }
  ends.clear()
}

export function draw(set: VoiceSet) {
  return bags[set].next()
}

// The words of the running turn, one per five second slot, drawn as the turn reaches each slot.
let turn: { start: number; words: string[] } | undefined

// The spinner word at `now` for the turn that started at `start`. Held for the whole turn when `isStill`.
export function workingWord(start: number, now: number, isStill: boolean) {
  if (turn === undefined || turn.start !== start) turn = { start, words: [] }
  const slot = isStill ? 0 : Math.max(0, Math.floor((now - start) / WORD_MS))
  while (turn.words.length <= slot) turn.words.push(draw('working'))
  return turn.words[slot] ?? ''
}

// The idle phrases on show: one for the band and one for the empty pane, drawn anew when a turn ends.
let idle = { band: draw('idle'), caption: draw('idle') }

export function idlePhrases() {
  return idle
}

export function restIdle() {
  idle = { band: draw('idle'), caption: draw('idle') }
}

// Each turn's closing line, kept by the row it was drawn for so a redraw says the same thing.
const ends = new Map<string, string>()

export function turnEnd(row: string) {
  if (!ends.has(row)) ends.set(row, draw('turnEnd'))
  return ends.get(row) ?? ''
}
