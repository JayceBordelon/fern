import type { EngineInterface } from 'claude-code'

import { display } from './tokens'

type $ = EngineInterface

const TRUECOLOR_VALUES = ['truecolor', '24bit']
// Terminals that draw true color whether or not they say so in COLORTERM.
const TRUECOLOR_PROGRAMS = ['ghostty', 'iterm.app', 'wezterm', 'vscode', 'kitty', 'alacritty', 'warpterminal']
const TRUECOLOR_TERMS = ['truecolor', '24bit', 'direct', 'ghostty', 'kitty']

// An environment value, lowercase, or empty when it is unset or cannot be read.
function lower(value: string | undefined) {
  return value?.toLowerCase() ?? ''
}

// Never throws, and each read stands alone, so one that fails costs only its own answer. Runs at every
// session.start, which a hot reload raises again, and once more on the first drawing if it has not run yet.
export async function readDisplay($: $) {
  const [depth, program, term, forced, asked] = (
    await Promise.all([
      $.env.get('COLORTERM').catch(() => undefined),
      $.env.get('TERM_PROGRAM').catch(() => undefined),
      $.env.get('TERM').catch(() => undefined),
      $.env.get('FERN_TRUECOLOR').catch(() => undefined),
      $.env.get('FERN_REDUCED_MOTION').catch(() => undefined),
    ])
  ).map(lower)
  display.isTrueColor =
    forced === '1' ||
    (forced !== '0' && (TRUECOLOR_VALUES.includes(depth) || TRUECOLOR_PROGRAMS.includes(program) || TRUECOLOR_TERMS.some(one => term.includes(one))))
  const setting: unknown = await $.settings.read({ key: 'prefersReducedMotion' }).catch(() => undefined)
  display.isStill = asked === '1' || setting === true || (typeof setting === 'object' && setting !== null && (setting as { value?: unknown }).value === true)
  display.isRead = true
  $.ui.log(`fern: colors ${display.isTrueColor ? 'exact (true color)' : 'fixed 256 color fallback'}`, { to: 'debug' })
}

// The first drawing of a load reads the display if session.start has not, so no surface draws on a guess.
export async function ensureDisplay($: $) {
  if (!display.isRead) await readDisplay($).catch(() => undefined)
}
