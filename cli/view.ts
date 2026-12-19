// What the garden draws for one run: the pane, the big gardener for the driver with its
// badge in the header, and a friend with a badge for each subagent or worker. Plus the ANSI that puts it on screen.
import { MAIN } from './ingest'
import type { Member, RunState } from './reducer'
import { quotaRows } from './draw/plans'
import { CREW, TEXT, paint } from './draw/tokens'
import { sceneFor } from './draw/pane'
import type { Lines } from './draw/pane'
import type { Badge, Card, Plan, Quotas } from './draw/types'

// Finished friends stay counted in the header this long.
const LINGER_MS = 3 * 60_000

export function badgeOf(m: Member): Badge {
  return {
    family: m.family,
    ...(m.model === null ? {} : { model: m.model }),
    ...(m.effort === null ? {} : { effort: m.effort }),
    ...(m.role === null || m.agent_id === MAIN ? {} : { role: m.role }),
    ...(m.title === null || m.agent_id === MAIN ? {} : { title: m.title }),
    ...(m.access === 'full' ? { full: true } : {}),
  }
}

// The crew as the pane's cards, each keeping the color it was first given.
export function board(run: RunState, colors: Map<string, number>, now: number): { cards: Card[]; plans: Record<string, Plan> } {
  const cards: Card[] = []
  const plans: Record<string, Plan> = {}
  const crew = [...run.members.values()].filter(m => m.agent_id !== MAIN && m.status !== 'idle' && m.started_ms !== null && (m.ended_ms === null || now - m.ended_ms < LINGER_MS))
  const taken = new Set(crew.map(m => colors.get(m.agent_id)))
  for (const m of crew.sort((a, b) => a.started_ms! - b.started_ms!)) {
    let color = colors.get(m.agent_id)
    if (color === undefined) {
      const free = CREW.findIndex((_, k) => !taken.has(k))
      if (free !== -1) {
        color = free
        taken.add(free)
        colors.set(m.agent_id, free)
      }
    }
    const outcome = m.status === 'running' ? 'running' : m.status === 'failed' ? 'failed' : 'done'
    cards.push({
      id: m.agent_id,
      description: m.title ?? m.role ?? m.agent_id,
      type: m.role ?? '',
      startTime: m.started_ms!,
      outcome,
      ...(m.ended_ms === null || outcome === 'running' ? {} : { finishedAt: m.ended_ms }),
      ...(color === undefined ? {} : { color }),
      badge: badgeOf(m),
    })
    if (m.milestone !== null && m.milestone.total > 0) {
      const { done, total, label } = m.milestone
      plans[m.agent_id] = { names: Array.from({ length: total }, (_, i) => (i === done ? label : '')), reached: Array.from({ length: total }, (_, i) => i < done) }
    }
  }
  return { cards, plans }
}

// What the footer says about the signals this run does not send.
export function note(run: RunState | undefined) {
  if (run === undefined) return 'waiting for a session · start one with fern'
  const main = run.members.get(MAIN)
  if (main === undefined) return `${run.run.run_id} · waiting for its driver`
  if (run.fill_pm === null) return `${run.run.harness} has not reported a context window for ${main.model ?? 'this model'} yet, so the fern stays a shrub`
  return `${run.run.run_id} · ${Math.round(run.fill_pm / 10)}% full`
}

export function planLines(usage: Quotas, cells: number, height: number, now: number): Lines {
  const table = quotaRows(usage, cells - 2, now)
  if (!table.length || !sceneFor(cells, height - table.length - 1)) return []
  return [
    [{ text: ' Plans', color: paint(TEXT) }],
    ...table.map(row => [{ text: ' ' }, ...row.map(run => ({ text: run.text, color: paint(run.tone) }))]),
  ]
}

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i
const ANSI256 = /^ansi256\((\d+)\)$/

const escapes = new Map<string, string>()

export function sgr(color: string | undefined) {
  if (color === undefined) return '\x1b[39m'
  const cached = escapes.get(color)
  if (cached) return cached
  const code = escapeColor(color)
  if (escapes.size >= 64) escapes.clear()
  escapes.set(color, code)
  return code
}

function escapeColor(color: string) {
  const hex = HEX.exec(color)
  if (hex !== null) return `\x1b[38;2;${parseInt(hex[1]!, 16)};${parseInt(hex[2]!, 16)};${parseInt(hex[3]!, 16)}m`
  const ansi = ANSI256.exec(color)
  if (ansi !== null) return `\x1b[38;5;${ansi[1]}m`
  throw new Error(`fern: no ANSI for color ${color}`)
}

// Rows of colored segments to one screen of ANSI, each row padded to `cells` so nothing stale shows through.
export function ansi(lines: Lines, cells: number, rows: number) {
  const out: string[] = []
  for (let r = 0; r < rows; r++) {
    const line = lines[r] ?? []
    let text = ''
    let used = 0
    for (const seg of line) {
      const room = cells - used
      if (room <= 0) break
      if (seg.text.length <= room && !/[\uD800-\uDFFF]/.test(seg.text)) {
        text += sgr(seg.color) + seg.text
        used += seg.text.length
        continue
      }
      const kept = Array.from(seg.text).slice(0, room)
      text += sgr(seg.color) + kept.join('')
      used += kept.length
    }
    out.push(`${text}\x1b[39m${' '.repeat(Math.max(0, cells - used))}`)
  }
  return out.join('\r\n')
}
