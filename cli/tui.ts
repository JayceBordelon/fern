// `fern garden` follows the daemon's stream or replays an exported run.
import { readFileSync } from 'node:fs'
import { Lines as JsonLines } from './lines'
import { ensureDaemon } from './daemon'
import { RETENTION_MS } from './store'
import { MAIN } from './ingest'
import { GARDEN_URL } from './paths'
import { apply, empty, shown } from './reducer'
import type { State } from './reducer'
import type { Msg } from './types'
import { ansi, badgeOf, board, note, planLines } from './view'
import { matesOf } from './draw/crew'
import { EASE_MS, FRAME_MS, GARDEN, act, easedTo, grownTo, pruneTo, regrounded, seeded } from './draw/garden'
import type { Garden, Shot, Size } from './draw/garden'
import { crewFor, paneLines, sceneFor } from './draw/pane'
import type { Lines } from './draw/pane'
import { POLL_MS, readQuotas } from './draw/plans'
import type { Quotas } from './draw/types'
import { DIM, display, fit, paint } from './draw/tokens'

const TRUECOLOR_PROGRAMS = ['ghostty', 'iterm.app', 'wezterm', 'vscode', 'kitty', 'alacritty', 'warpterminal']

export function readDisplay(env: NodeJS.ProcessEnv) {
  const lower = (v: string | undefined) => v?.toLowerCase() ?? ''
  const forced = lower(env.FERN_TRUECOLOR)
  display.isTrueColor =
    forced === '1' ||
    (forced !== '0' && (['truecolor', '24bit'].includes(lower(env.COLORTERM)) || TRUECOLOR_PROGRAMS.includes(lower(env.TERM_PROGRAM)) || ['truecolor', '24bit', 'direct', 'ghostty', 'kitty'].some(one => lower(env.TERM).includes(one))))
  display.isStill = env.FERN_REDUCED_MOTION === '1'
  display.isRead = true
}

// The big gardener's scene, played on from frame to frame: behaviors in turn, the fern easing toward the driver's
// fill, and a pruning whenever the run reports one.
class Scene {
  garden: Garden = grownTo(GARDEN, 0)
  private shots: Shot[] = []
  private due = 0
  private eased = 0
  private size: Size | undefined
  private random = seeded(Date.now())
  private run: string | undefined
  private prunes = 0

  step(now: number, size: Size | undefined, run: string | undefined, prunes: number, prunedTo: number, percent: number) {
    if (run !== this.run) {
      this.run = run
      this.prunes = prunes
      this.garden = grownTo(this.garden, percent)
    }
    if (size !== undefined && (this.size === undefined || size.cells !== this.size.cells || size.rows !== this.size.rows)) {
      this.garden = regrounded(this.garden, size)
      this.shots = []
      this.due = now
    }
    this.size = size
    if (prunes > this.prunes) {
      this.prunes = prunes
      this.garden = display.isStill ? grownTo(this.garden, prunedTo) : pruneTo(this.garden, prunedTo)
      this.shots = []
      this.due = now
    }
    if (display.isStill || size === undefined) {
      this.garden = grownTo(this.garden, percent)
      return
    }
    // Resume where we left off after sleep instead of simulating missed hours.
    if (now - this.due > 1000) this.due = now
    while (now >= this.due) {
      if (this.shots.length === 0) this.shots = act(this.garden, size, this.random)
      const shot = this.shots.shift()!
      this.garden = shot.garden.prune === undefined ? { ...shot.garden, fern: { ...shot.garden.fern, tall: this.garden.fern.tall, wilt: this.garden.fern.wilt } } : shot.garden
      this.due += Math.max(FRAME_MS, shot.ms)
    }
    if (now - this.eased >= EASE_MS && this.garden.prune === undefined) {
      this.eased = now
      this.garden = easedTo(this.garden, percent)
    }
  }
}

function frame(state: State, scene: Scene, colors: Map<string, number>, attach: string | undefined, cells: number, rows: number, now: number, footer: string | null, section: Lines) {
  const run = shown(state, attach)
  const { cards, plans } = run === undefined ? { cards: [], plans: {} } : board(run, colors, now)
  const height = Math.max(1, rows - 1 - section.length)
  const mates = matesOf(cards, plans, now, cells)
  const plan = mates.length ? crewFor(cells, height, mates) : undefined
  const size = plan ? plan.main : sceneFor(cells, height)
  const percent = run?.fill_pm == null ? 0 : run.fill_pm / 10
  scene.step(now, size, run?.run.run_id, run?.prunes ?? 0, (run?.pruned_to ?? 0) / 10, percent)
  const main = run?.members.get(MAIN)
  const lines = paneLines(cards, plans, cells, now, height, scene.garden, display.isStill, main === undefined ? undefined : badgeOf(main), mates, plan)
  const said = footer ?? note(run)
  return ansi([...lines.slice(0, height), ...Array.from({ length: height - lines.length }, () => []), ...section, [{ text: fit(` ${said}`, cells), color: paint(DIM) }]], cells, rows)
}

// Messages from a garden already running, until its daemon stops.
async function follow(take: (msg: Msg) => void, update: (usage: Quotas) => void, attach?: string) {
  const filter = attach === undefined ? '' : '&run=' + encodeURIComponent(attach)
  const res = await fetch(`${GARDEN_URL}/stream?after=0&usage=1${filter}`).catch(() => {
    throw new Error('fern: could not open the garden stream.')
  })
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  const lines = new JsonLines()
  for (;;) {
    const read = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (read.done) return
    lines.push(read.value, line => {
      if (!line) return
      const msg = JSON.parse(line) as Msg | { usage: unknown }
      if ('usage' in msg) update(readQuotas(msg.usage))
      else take(msg)
    })
  }
}

// An exported run, played back with its own pauses (each cut to a second at most).
async function replay(path: string, take: (msg: Msg) => void) {
  const msgs = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Msg)
  let last: number | undefined
  for (const msg of msgs) {
    if ('event' in msg) {
      if (last !== undefined) await Bun.sleep(Math.min(1000, Math.max(0, msg.event.recv_ms - last)))
      last = msg.event.recv_ms
    }
    take(msg)
  }
}

export async function garden(opts: { attach?: string; replay?: string }) {
  readDisplay(process.env)
  const state = empty()
  let dirty = true
  const take = (msg: Msg) => {
    dirty = true
    apply(state, msg)
  }
  let footer: string | null = opts.replay !== undefined ? `replaying ${opts.replay}` : ((await ensureDaemon()).note ?? null)
  const out = process.stdout
  const colors = new Map<string, number>()
  const scene = new Scene()
  let usage: Quotas = { rows: [] }
  let section: Lines = []
  const update = (next: Quotas) => {
    dirty = true
    usage = next
    section = planLines(usage, out.columns ?? 80, (out.rows ?? 24) - 1, Date.now())
  }
  const poll = async () => {
    const before = usage
    const data = await fetch(`${GARDEN_URL}/usage`, { signal: AbortSignal.timeout(2000), redirect: 'error' })
      .then(r => r.ok ? r.json().catch(() => null) : null, () => undefined)
    if (before === usage) update(data === undefined ? { rows: [] } : readQuotas(data))
  }
  let drawn = ''
  let lastDraw = 0
  let lastPrune = Date.now()
  const draw = () => {
    const now = Date.now()
    if (!dirty && display.isStill && now - lastDraw < 1000) return
    if (!opts.replay && now - lastPrune > 60_000) {
      lastPrune = now
      for (const [id, run] of state.runs) {
        if (id !== opts.attach && now - run.last_ms > RETENTION_MS) state.runs.delete(id)
      }
      const members = new Set<string>()
      for (const run of state.runs.values()) for (const id of run.members.keys()) members.add(id)
      for (const id of colors.keys()) if (!members.has(id)) colors.delete(id)
    }
    dirty = false
    lastDraw = now
    const screen = frame(state, scene, colors, opts.attach, out.columns ?? 80, out.rows ?? 24, Date.now(), footer, section)
    if (screen === drawn) return
    drawn = screen
    out.write(`\x1b[H${screen}`)
  }
  let timer: ReturnType<typeof setInterval> | undefined
  let refresh: ReturnType<typeof setInterval> | undefined
  const quit = (error?: Error) => {
    clearInterval(timer)
    clearInterval(refresh)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    out.write('\x1b[0m\x1b[?25h\x1b[?1049l')
    if (error !== undefined) {
      process.stderr.write(`${error.message}\n`)
      process.exit(1)
    }
    process.exit(0)
  }
  if (opts.replay !== undefined) {
    void replay(opts.replay, take).then(() => (footer = `replayed ${opts.replay} · q to quit`), error => quit(error))
  } else {
    void poll()
    refresh = setInterval(poll, POLL_MS)
    void follow(take, update, opts.attach).then(() => quit(), error => quit(error))
  }
  out.write('\x1b[?1049h\x1b[?25l\x1b[2J')
  out.on('resize', () => {
    update(usage)
    drawn = ''
    out.write('\x1b[2J')
    draw()
  })
  process.on('SIGINT', () => quit())
  process.on('SIGTERM', () => quit())
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.on('data', key => {
      if (key[0] === 0x71 || key[0] === 0x03) quit()
    })
  }
  timer = setInterval(draw, FRAME_MS)
  draw()
}
