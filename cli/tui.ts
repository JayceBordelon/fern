// `fern garden` follows the daemon's stream or replays an exported run.
import { readFileSync } from 'node:fs'
import { ensureDaemon } from './daemon'
import { MAIN } from './ingest'
import { GARDEN_URL } from './paths'
import { apply, empty, shown } from './reducer'
import type { State } from './reducer'
import type { Msg } from './types'
import { ansi, badgeOf, board, note } from './view'
import { matesOf } from '../fern/hooks/crew'
import { EASE_MS, FRAME_MS, GARDEN, act, easedTo, grownTo, pruneTo, regrounded, seeded } from '../fern/hooks/garden'
import type { Garden, Shot, Size } from '../fern/hooks/garden'
import { crewFor, paneLines, sceneFor } from '../fern/hooks/pane'
import { DIM, display, fit, paint } from '../fern/hooks/tokens'

const TRUECOLOR_PROGRAMS = ['ghostty', 'iterm.app', 'wezterm', 'vscode', 'kitty', 'alacritty', 'warpterminal']

function readDisplay(env: NodeJS.ProcessEnv) {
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

function frame(state: State, scene: Scene, colors: Map<string, number>, attach: string | undefined, cells: number, rows: number, now: number, footer: string | null) {
  const run = shown(state, attach)
  const { cards, plans } = run === undefined ? { cards: [], plans: {} } : board(run, colors, now)
  const height = Math.max(1, rows - 1)
  const mates = matesOf(cards, plans, now, cells)
  const size = mates.length === 0 ? sceneFor(cells, height) : crewFor(cells, height, mates).main
  const percent = run?.fill_pm == null ? 0 : run.fill_pm / 10
  scene.step(now, size, run?.run.run_id, run?.prunes ?? 0, (run?.pruned_to ?? 0) / 10, percent)
  const main = run?.members.get(MAIN)
  const lines = paneLines(cards, plans, cells, now, height, scene.garden, display.isStill, main === undefined ? undefined : badgeOf(main, run!.run.profile))
  const said = footer ?? note(run)
  return ansi([...lines.slice(0, height), ...Array.from({ length: height - lines.length }, () => []), [{ text: fit(` ${said}`, cells), color: paint(DIM) }]], cells, rows)
}

// Messages from a garden already running, until its daemon stops, either cleanly or with the socket cut.
async function follow(take: (msg: Msg) => void) {
  const res = await fetch(`${GARDEN_URL}/stream?after=0`).catch(() => {
    throw new Error('fern: could not open the garden stream.')
  })
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  for (;;) {
    const read = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (read.done) return
    buffered += read.value
    const lines = buffered.split('\n')
    buffered = lines.pop() ?? ''
    for (const line of lines) if (line !== '') take(JSON.parse(line))
  }
}

// A daemon restarted after an update replaces the one this viewer followed, so the viewer starts over on the
// daemon that answers next. One that cannot be started ends the viewer with ensureDaemon's error.
async function followDaemons(state: { current: ReturnType<typeof empty> }) {
  for (;;) {
    state.current = empty()
    const fresh = state.current
    await follow(msg => void apply(fresh, msg))
    await ensureDaemon()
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
  const state = { current: empty() }
  const take = (msg: Msg) => void apply(state.current, msg)
  let footer: string | null = null
  let failure: Error | undefined
  if (opts.replay !== undefined) {
    footer = `replaying ${opts.replay}`
    void replay(opts.replay, take).then(() => (footer = `replayed ${opts.replay} · q to quit`), error => (failure = error))
  } else {
    footer = (await ensureDaemon()).note ?? null
    void followDaemons(state).catch(error => (failure = error))
  }
  const out = process.stdout
  const colors = new Map<string, number>()
  const scene = new Scene()
  let drawn = ''
  const draw = () => {
    if (failure !== undefined) return quit(failure)
    const screen = frame(state.current, scene, colors, opts.attach, out.columns ?? 80, out.rows ?? 24, Date.now(), footer)
    if (screen === drawn) return
    drawn = screen
    out.write(`\x1b[H${screen}`)
  }
  const quit = (error?: Error) => {
    clearInterval(timer)
    out.write('\x1b[0m\x1b[?25h\x1b[?1049l')
    if (error !== undefined) {
      process.stderr.write(`${error.message}\n`)
      process.exit(1)
    }
    process.exit(0)
  }
  out.write('\x1b[?1049h\x1b[?25l\x1b[2J')
  out.on('resize', () => {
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
  const timer = setInterval(draw, FRAME_MS)
  draw()
}
