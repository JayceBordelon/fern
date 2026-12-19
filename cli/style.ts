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

export function tinted(tone: Tone) {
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

export type Choice<T> = { value: T; label: string; hint?: string; disabled?: boolean }
interface SelectInput {
  isTTY?: boolean
  setRawMode?: (on: boolean) => unknown
  resume(): unknown
  pause(): unknown
  on(event: 'data', fn: (chunk: Buffer) => void): unknown
  off(event: 'data', fn: (chunk: Buffer) => void): unknown
  once(event: 'end', fn: () => void): unknown
  off(event: 'end', fn: () => void): unknown
}

// Raw-mode selector: arrows or j/k, Enter to confirm, Esc or Ctrl-C to cancel.
export function select<T>(title: string, choices: readonly Choice<T>[], io: { input?: SelectInput; output?: { write(s: string): unknown } } = {}): Promise<T | null> {
  const input: SelectInput = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  if (!input.isTTY) throw new Error('fern: interactive terminal required.')
  let index = choices.findIndex(c => !c.disabled)
  if (index === -1) throw new Error('fern: no selectable choices.')
  const width = Math.max(...choices.map(c => c.label.length))
  let drawn = 0
  let done = false

  const move = (dir: 1 | -1) => {
    for (let step = 1; step <= choices.length; step++) {
      const next = (index + step * dir + choices.length) % choices.length
      if (!choices[next]!.disabled) { index = next; return }
    }
  }

  const render = () => {
    const lines = [
      `  ${bold(title)}  ${dim('↑↓ · enter · esc')}`,
      ...choices.map((c, i) => {
        const label = c.hint ? c.label.padEnd(width) : c.label
        const hint = c.hint ? `  ${dim(c.hint)}` : ''
        if (c.disabled) return `    ${dim(label)}${hint}`
        return i === index ? `  ${accent('›')} ${accent(bold(label))}${hint}` : `    ${label}${hint}`
      }),
    ]
    output.write(`${drawn ? `\x1b[${drawn}A` : ''}${lines.map(l => `\r\x1b[2K${l}\n`).join('')}`)
    drawn = lines.length
  }

  return new Promise(resolve => {
    const onEnd = () => finish(null)
    const finish = (picked: Choice<T> | null) => {
      if (done) return
      done = true
      input.off('data', onData)
      input.off('end', onEnd)
      input.setRawMode?.(false)
      input.pause()
      output.write(`${drawn ? `\x1b[${drawn}A\x1b[J` : ''}\x1b[?25h`)
      if (picked) output.write(`  ${ok()} ${dim(title)}  ${picked.label}\n`)
      resolve(picked ? picked.value : null)
    }
    const onData = (chunk: Buffer) => {
      const key = chunk.toString('utf8')
      if (key === '\x03' || key === '\x1b') return finish(null)
      if (key === '\r' || key === '\n') return finish(choices[index]!)
      if (key === '\x1b[A' || key === '\x1bOA' || key === 'k') { move(-1); render() }
      if (key === '\x1b[B' || key === '\x1bOB' || key === 'j') { move(1); render() }
    }
    input.setRawMode?.(true)
    input.resume()
    output.write('\x1b[?25l')
    render()
    input.on('data', onData)
    input.once('end', onEnd)
  })
}
