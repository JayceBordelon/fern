// A model badge: who an agent runs on, drawn in the garden's own braille. A two cell family mark (a peak for
// Anthropic, a ring for OpenAI, a diamond for any other), then its task title (or role when untitled), and its
// exact model name and effort in dim text. A worker given full access says so in ember.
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

// The badge in `cells` cells, its mark and title (or role) in `tone`, model and effort dim. Short of room the
// effort goes first, then the model drops so the title stays whole, then the title is cut with an ellipsis.
// With no title or role (a driver badge) the effort drops, then the model is cut. Full access always stays.
export function badgeRuns(badge: Badge, tone: Tone, cells: number): Run[] {
  if (cells < 1) return []
  const glyph = FAMILY_MARKS[badge.family]
  const mark: Run[] = [[glyph, tone], [' ', undefined]]
  const full: Run[] = badge.full === true ? [[' ', undefined], [FULL_MARK, EMBER]] : []
  const model = badge.model ?? NO_MODEL
  const effort = badge.effort === undefined || badge.effort === '' ? [] : [badge.effort]
  const heading = badge.title !== undefined && badge.title !== '' ? badge.title : badge.role !== undefined && badge.role !== '' ? badge.role : undefined
  const tries: Run[][] =
    heading !== undefined
      ? [
          ...(effort.length > 0 ? [[...mark, [heading, tone] as Run, [SEPARATOR + [model, ...effort].join(SEPARATOR), DIM] as Run, ...full]] : []),
          [...mark, [heading, tone], [SEPARATOR + model, DIM], ...full],
          [...mark, [heading, tone], ...full],
        ]
      : [
          ...(effort.length > 0 ? [[...mark, [[model, ...effort].join(SEPARATOR), DIM] as Run, ...full]] : []),
          [...mark, [model, DIM], ...full],
        ]
  for (const runs of tries) if (width(runs) <= cells) return runs
  const room = cells - width(mark) - width(full)
  if (room >= 1) return [...mark, heading !== undefined ? [fit(heading, room), tone] : [fit(model, room), DIM], ...full]
  if (full.length > 0 && cells >= cellsOf(glyph) + width(full)) return [[glyph, tone], ...full]
  return [[fit(glyph, cells), tone]]
}
