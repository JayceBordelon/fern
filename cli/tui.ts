// `fern garden` follows the daemon's stream or replays an exported run. The compact sidebar is the default. `full`
// keeps the whole pane with its plans, redrawn on a frame timer.
import { Lines as JsonLines } from './lines'
import { ensureDaemon } from './daemon'
import { RETENTION_MS } from './store'
import { MAIN } from './ingest'
import { GARDEN_URL } from './paths'
import { apply, empty, shown } from './reducer'
import type { State } from './reducer'
import type { StreamMsg } from './types'
import { ansi, badgeOf, board, note, planLines, row } from './view'
import { matesOf } from './draw/crew'
import { FRAME_MS } from './draw/garden'
import { Scene, compactLines, compactSize, diffRows, expiryAt, liveOf, wakeDelay } from './draw/compact'
import { crewFor, paneLines, sceneFor } from './draw/pane'
import type { Lines } from './draw/pane'
import { readQuotas } from './draw/plans'
import type { Quotas } from './draw/types'
import { DIM, display, fit, paint } from './draw/tokens'

const TRUECOLOR_PROGRAMS = ['ghostty', 'iterm.app', 'wezterm', 'vscode', 'kitty', 'alacritty', 'warpterminal']
// How often runs past their retention are dropped, and the colors of friends no run holds any more.
const SWEEP_MS = 60_000

export function readDisplay(env: NodeJS.ProcessEnv) {
  const lower = (v: string | undefined) => v?.toLowerCase() ?? ''
  const forced = lower(env.FERN_TRUECOLOR)
  display.isTrueColor =
    forced === '1' ||
    (forced !== '0' && (['truecolor', '24bit'].includes(lower(env.COLORTERM)) || TRUECOLOR_PROGRAMS.includes(lower(env.TERM_PROGRAM)) || ['truecolor', '24bit', 'direct', 'ghostty', 'kitty'].some(one => lower(env.TERM).includes(one))))
  display.isStill = env.FERN_REDUCED_MOTION === '1'
  display.isRead = true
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

// Drops the runs the retention has passed, and the colors of friends no run still holds. The run asked for stays.
function forget(state: State, colors: Map<string, number>, attach: string | undefined, now: number) {
  for (const [id, run] of state.runs) {
    if (id !== attach && now - run.last_ms > RETENTION_MS) state.runs.delete(id)
  }
  const members = new Set<string>()
  for (const run of state.runs.values()) for (const id of run.members.keys()) members.add(id)
  for (const id of colors.keys()) if (!members.has(id)) colors.delete(id)
}

// Messages from a garden already running, until its daemon stops. Usage is asked for only by the full pane. `flush`
// runs once each read has been taken in, so a read's worth of messages draws once.
async function follow(take: (msg: StreamMsg) => void, attach?: string, usage?: (quotas: Quotas) => void, flush?: () => void) {
  const filter = attach === undefined ? '' : '&run=' + encodeURIComponent(attach)
  const res = await fetch(`${GARDEN_URL}/stream?after=0${usage ? '&usage=1' : ''}${filter}`).catch(() => {
    throw new Error('fern: could not open the garden stream.')
  })
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  const lines = new JsonLines()
  for (;;) {
    const read = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (read.done) return
    lines.push(read.value, line => {
      if (!line) return
      const msg = JSON.parse(line) as StreamMsg | { usage: unknown }
      if ('usage' in msg) usage?.(readQuotas(msg.usage))
      else take(msg)
    })
    flush?.()
  }
}

// An exported run, played back with its own pauses (each cut to a second at most). The file is read a piece at a
// time, and what has been taken in is drawn before each pause.
async function replay(path: string, take: (msg: StreamMsg) => void, flush?: () => void) {
  const reader = Bun.file(path).stream().pipeThrough(new TextDecoderStream()).getReader()
  const lines = new JsonLines()
  const msgs: StreamMsg[] = []
  const parse = (line: string) => {
    if (line) msgs.push(JSON.parse(line) as StreamMsg)
  }
  let last: number | undefined
  const play = async () => {
    for (const msg of msgs.splice(0)) {
      if ('event' in msg) {
        if (last !== undefined) {
          flush?.()
          await Bun.sleep(Math.min(1000, Math.max(0, msg.event.recv_ms - last)))
        }
        last = msg.event.recv_ms
      }
      take(msg)
    }
    flush?.()
  }
  for (;;) {
    const read = await reader.read()
    if (read.done) break
    lines.push(read.value, parse)
    await play()
  }
  parse(lines.finish())
  await play()
}

// The full pane: the header, the garden with its crew, the plan table and a footer, redrawn on a frame timer.
async function fullGarden(opts: { attach?: string; replay?: string }) {
  readDisplay(process.env)
  const state = empty()
  let dirty = true
  const take = (msg: StreamMsg) => {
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
  let drawn = ''
  let lastDraw = 0
  let lastSweep = Date.now()
  const draw = () => {
    const now = Date.now()
    if (!dirty && display.isStill && now - lastDraw < 1000) return
    if (!opts.replay && now - lastSweep > SWEEP_MS) {
      lastSweep = now
      forget(state, colors, opts.attach, now)
    }
    dirty = false
    lastDraw = now
    const screen = frame(state, scene, colors, opts.attach, out.columns ?? 80, out.rows ?? 24, Date.now(), footer, section)
    if (screen === drawn) return
    drawn = screen
    out.write(`\x1b[H${screen}`)
  }
  let timer: ReturnType<typeof setInterval> | undefined
  const quit = (error?: Error) => {
    clearInterval(timer)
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
    void follow(take, opts.attach, update).then(() => quit(), error => quit(error))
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

// The compact sidebar. It draws only when something is due: a message read from the stream or a replay, a resize,
// the scene's next frame, a friend's expiry or the retention sweep. Rows that did not change are not written again.
async function compactGarden(opts: { attach?: string; replay?: string }) {
  readDisplay(process.env)
  const state = empty()
  const take = (msg: StreamMsg) => {
    apply(state, msg)
  }
  let footer: string | null = opts.replay !== undefined ? `replaying ${opts.replay}` : ((await ensureDaemon()).note ?? null)
  const out = process.stdout
  const colors = new Map<string, number>()
  const scene = new Scene()
  let drawn: string[] = []
  let lastSweep = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let waiting = false
  const render = () => {
    if (waiting) return
    const now = Date.now()
    if (opts.replay === undefined && now - lastSweep >= SWEEP_MS) {
      lastSweep = now
      forget(state, colors, opts.attach, now)
    }
    const cells = out.columns ?? 80
    const rows = out.rows ?? 24
    const run = shown(state, opts.attach)
    const { cards, plans } = run === undefined ? { cards: [], plans: {} } : board(run, colors, now)
    const percent = run?.fill_pm == null ? undefined : run.fill_pm / 10
    scene.step(now, compactSize(cells, rows, liveOf(cards, now).length), run?.run.run_id, run?.prunes ?? 0, (run?.pruned_to ?? 0) / 10, percent ?? 0)
    const next = compactLines({ cards, plans, cells, rows, now, garden: scene.garden, isStill: display.isStill, percent, diag: footer }).map(line => row(line, cells))
    const changes = diffRows(drawn, next)
    drawn = next
    if (changes !== '' && !out.write(changes)) {
      clearTimeout(timer)
      waiting = true
      out.once('drain', () => { waiting = false; render() })
      return
    }
    const wakes = [scene.wakeAt(percent ?? 0), expiryAt(cards), opts.replay === undefined ? lastSweep + SWEEP_MS : undefined]
    const due = wakes.filter((at): at is number => at !== undefined)
    clearTimeout(timer)
    timer = due.length === 0 ? undefined : setTimeout(render, wakeDelay(Date.now(), Math.min(...due)))
  }
  const quit = (error?: Error) => {
    clearTimeout(timer)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    out.write('\x1b[0m\x1b[?25h\x1b[?1049l')
    if (error !== undefined) {
      process.stderr.write(`${error.message}\n`)
      process.exit(1)
    }
    process.exit(0)
  }
  if (opts.replay !== undefined) {
    void replay(opts.replay, take, render).then(() => {
      footer = `replayed ${opts.replay} · q to quit`
      render()
    }, error => quit(error))
  } else {
    void follow(take, opts.attach, undefined, render).then(() => quit(), error => quit(error))
  }
  out.write('\x1b[?1049h\x1b[?25l\x1b[2J')
  out.on('resize', () => {
    drawn = []
    out.write('\x1b[2J')
    render()
  })
  process.on('SIGINT', () => quit())
  process.on('SIGTERM', () => quit())
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.on('data', key => {
      if (key[0] === 0x71 || key[0] === 0x03) quit()
    })
  }
  render()
}

export async function garden(opts: { attach?: string; replay?: string; full?: boolean }) {
  return opts.full ? fullGarden(opts) : compactGarden(opts)
}
