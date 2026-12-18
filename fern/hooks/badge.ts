// A model badge: who an agent runs on, drawn in the garden's own braille. A two cell family mark (a peak for
// Anthropic, a ring for OpenAI, a diamond for any other), then the role, the exact model name and its effort.
// A worker given full access says so in ember.
import type { Badge } from '../types'
import { DIM, EMBER, SEPARATOR, cellsOf, fit } from './tokens'
import type { Tone } from './tokens'

export const FAMILY_MARKS = { anthropic: '⡜⢣', openai: '⢎⡱', neutral: '⠪⠕' } as const
export const FULL_MARK = '! full'
export const NO_MODEL = 'model not reported'

type Run = readonly [string, Tone | undefined]

function width(runs: readonly Run[]) {
  return runs.reduce((sum, [text]) => sum + cellsOf(text), 0)
}

// The badge in `cells` cells, its mark and role in `tone`. Short of room the effort goes first, then the role, then
// the model name is cut with an ellipsis. The full access mark always stays.
export function badgeRuns(badge: Badge, tone: Tone, cells: number): Run[] {
  const mark: Run[] = [[FAMILY_MARKS[badge.family], tone], [' ', undefined]]
  const full: Run[] = badge.full === true ? [[' ', undefined], [FULL_MARK, EMBER]] : []
  const model = badge.model ?? NO_MODEL
  const role: Run[] = badge.role === undefined ? [] : [[badge.role, tone], [' ', undefined]]
  const effort = badge.effort === undefined || badge.effort === '' ? [] : [badge.effort]
  for (const [withRole, withEffort] of [
    [true, true],
    [true, false],
    [false, false],
  ] as const) {
    const runs: Run[] = [...mark, ...(withRole ? role : []), [[model, ...(withEffort ? effort : [])].join(SEPARATOR), DIM], ...full]
    if (width(runs) <= cells) return runs
  }
  const room = cells - width(mark) - width(full)
  return room < 1 ? [[fit(FAMILY_MARKS[badge.family], cells), tone]] : [...mark, [fit(model, room), DIM], ...full]
}
