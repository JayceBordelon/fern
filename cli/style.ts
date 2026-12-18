// The look of the CLI's plain screens (sign-in, consent, harness accounts): Fern's own tokens on a terminal that
// draws color, plain text anywhere else.
import { DIM, EMBER, FROND, SPINNER, display, paint } from '../fern/hooks/tokens'
import type { Tone } from '../fern/hooks/tokens'
import { readDisplay } from './tui'
import { sgr } from './view'

const RESET = '\x1b[0m'
const SPIN_MS = 80

function colored() {
  const { NO_COLOR, FORCE_COLOR } = process.env
  return !NO_COLOR && (process.stdout.isTTY || (FORCE_COLOR !== undefined && FORCE_COLOR !== '0'))
}

function tinted(tone: Tone) {
  return (text: string) => {
    if (!colored()) return text
    if (!display.isRead) readDisplay(process.env)
    return `${sgr(paint(tone))}${text}${RESET}`
  }
}

export const accent = tinted(FROND)
export const dim = tinted(DIM)
export const alert = tinted(EMBER)
export const bold = (text: string) => (colored() ? `\x1b[1m${text}\x1b[22m` : text)

export const ok = () => accent('✓')
export const warn = () => alert('!')
export const off = () => dim('○')

// Runs `work` under a coil and the label. On a terminal the line then becomes `done(result)`, elsewhere both lines
// are printed as they come.
export async function spin<T>(label: string, work: () => Promise<T>, done: (result: T) => string): Promise<T> {
  const live = process.stdout.isTTY
  let frame = 0
  const draw = () => process.stdout.write(`\r\x1b[2K  ${accent(SPINNER[frame++ % SPINNER.length]!)} ${label}`)
  if (live) draw()
  else console.log(`  ${label}`)
  const timer = live ? setInterval(draw, SPIN_MS) : undefined
  let result: T
  try {
    result = await work()
  } finally {
    clearInterval(timer)
    if (live) process.stdout.write('\r\x1b[2K')
  }
  console.log(`  ${done(result)}`)
  return result
}
