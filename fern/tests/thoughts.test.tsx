import { expect, test } from 'claude-code/testing'
import { BANDS, CALLS_KEPT, ROUNDS, THINKING, THOUGHT_DWELL_MS, THOUGHT_MAX, boxOf, callText, cloudOf, commandText, fetchText, isSecret, placeBubbles, shortenings, thoughtAt } from '../hooks/thoughts'
import type { Asker, Box, Bubble, Call } from '../hooks/thoughts'
import { cellsOf } from '../hooks/tokens'

const T0 = 1_800_000_000_000
const SECRET = 'sk-ant-api03-Zx8f2Qm9Lw3Kp7Rt5Vn1'

test('a tool call is a verb and a target: a file\'s name, a short pattern, a command\'s first word, a site', () => {
  expect(callText('Read', { file_path: '/Users/me/fern/hooks/garden.ts' })).toBe('Read garden.ts')
  expect(callText('Edit', { file_path: '/Users/me/fern/hooks/crew.ts', old_string: 'a', new_string: 'b' })).toBe('Edit crew.ts')
  expect(callText('Write', { file_path: 'DESIGN.md', content: 'x' })).toBe('Write DESIGN.md')
  expect(callText('Grep', { pattern: 'milestones' })).toBe('grep milestones')
  expect(callText('Glob', { pattern: 'fern/**/*.tsx' })).toBe('Find *.tsx')
  expect(callText('Bash', { command: 'bun test' })).toBe('Run tests')
  expect(callText('Bash', { command: 'cd fern && claude plugin test fern' })).toBe('Run tests')
  expect(callText('Bash', { command: 'git status --short' })).toBe('git status')
  expect(callText('Bash', { command: 'ls -la /tmp' })).toBe('Run ls')
  expect(callText('WebFetch', { url: 'https://developer.schwab.com/products/trader-api/docs?x=1', prompt: 'p' })).toBe('Fetch schwab docs')
  expect(callText('WebFetch', { url: 'https://www.example.org/page', prompt: 'p' })).toBe('Fetch example')
  expect(callText('WebSearch', { query: 'braille spinner' })).toBe('Search the web')
  expect(callText('Agent', { description: 'x', prompt: 'y' })).toBe('Ask a helper')
  expect(callText('mcp__plugin_slack_slack__slack_read_channel', { channel: 'c' })).toBe('slack read channel')
  // A call with nothing to name says its verb alone.
  expect(callText('Read', {})).toBe('Read')
})

test('a thought never shows a secret or a whole command, and is never longer than THOUGHT_MAX', () => {
  const said = [
    callText('Bash', { command: `API_TOKEN=${SECRET} curl -H "Authorization: Bearer ${SECRET}" https://api.example.com/v1/keys` }),
    callText('Bash', { command: `export OPENAI_KEY=${SECRET} && python3 deploy.py --password hunter2` }),
    callText('Bash', { command: `${SECRET} --flag` }),
    callText('Bash', { command: `curl https://x.dev/?token=${SECRET}` }),
    callText('Grep', { pattern: SECRET }),
    callText('Grep', { pattern: 'ghp_abcdefghijklmnopqrstuvwxyz0123' }),
    callText('WebFetch', { url: `https://user:${SECRET}@internal.example.com/a?key=${SECRET}`, prompt: 'p' }),
    callText('Read', { file_path: `/keys/${SECRET}.pem` }),
    callText('Bash', { command: 'for f in $(ls); do echo "$f" | xargs -I{} sh -c \'cat {} | grep -v secret\'; done' }),
  ]
  for (const one of said) {
    expect(one.includes('sk-') || one.includes('ghp_') || one.includes('hunter2') || one.includes('Bearer') || one.includes('?') ? `leaked: ${one}` : 'clean').toBe('clean')
    expect(cellsOf(one)).toBeLessThanOrEqual(THOUGHT_MAX)
  }
  expect(said[0]).toBe('Run curl')
  expect(said[1]).toBe('Run python3')
  expect(said[2]).toBe('Run a command')
  expect(said[4]).toBe('grep')
  expect(said[5]).toBe('grep')
  expect(said[6]).toBe('Fetch example')
  expect(said[7]).toBe('Read')
  expect(said[8]).toBe('Run for')
  // A long command is its first word, never its arguments.
  const long = commandText(`npx --yes some-very-long-package-name@1.2.3 ${'--option value '.repeat(20)}`)
  expect(long).toBe('Run npx')
  expect(commandText('')).toBe('Run a command')
  expect(fetchText('not a url')).toBe('Fetch a page')
  expect(isSecret('garden.ts')).toBe(false)
  expect(isSecret('2026-12-17-migration.sql')).toBe(false)
  expect(isSecret(SECRET)).toBe(true)
  // A long file name is cut to fit.
  expect(cellsOf(callText('Read', { file_path: '/a/a-really-quite-long-component-file-name.tsx' }))).toBeLessThanOrEqual(THOUGHT_MAX)
})

function call(text: string, at: number, ms?: number): Call {
  return ms === undefined ? { text, at: T0 + at } : { text, at: T0 + at, endAt: T0 + at + ms }
}

test('each call stays up at least THOUGHT_DWELL_MS, a burst skips to its newest, and an ended call gives way to thinking after its dwell', () => {
  const at = (calls: Call[], ms: number) => thoughtAt(calls, T0 + ms)?.text
  // A burst of three quick calls: the first is read whole, then the newest, never a flicker through the middle.
  const burst = [call('Read a.ts', 0, 50), call('Read b.ts', 100, 50), call('Read c.ts', 200, 50)]
  expect(at(burst, 0)).toBe('Read a.ts')
  expect(at(burst, THOUGHT_DWELL_MS - 1)).toBe('Read a.ts')
  expect(at(burst, THOUGHT_DWELL_MS)).toBe('Read c.ts')
  expect(at(burst, 2 * THOUGHT_DWELL_MS - 1)).toBe('Read c.ts')
  // Its dwell out and the call long over, the friend thinks again.
  expect(at(burst, 2 * THOUGHT_DWELL_MS)).toBeUndefined()
  // A long call stays up while it runs, however long that is.
  const long = [call('Run tests', 0)]
  expect(at(long, 60_000)).toBe('Run tests')
  // Ended early, a call still holds its dwell.
  expect(at([call('grep x', 0, 10)], THOUGHT_DWELL_MS - 1)).toBe('grep x')
  // A newer call that ends gives way to an older one still running.
  const both = [call('Run tests', 0), call('Read a.ts', 2000, 10)]
  expect(at(both, 2000)).toBe('Read a.ts')
  expect(at(both, 2000 + THOUGHT_DWELL_MS)).toBe('Run tests')
  // Calls spaced wider than the dwell each show as they come.
  const spaced = [call('Read a.ts', 0, 10), call('Edit a.ts', 3000, 10)]
  expect(at(spaced, 2000)).toBeUndefined()
  expect(at(spaced, 3000)).toBe('Edit a.ts')
  // Nothing yet, or only calls still to come, is thinking.
  expect(at([], 0)).toBeUndefined()
  expect(at([call('Read a.ts', 500)], 0)).toBeUndefined()
  expect(CALLS_KEPT).toBeGreaterThanOrEqual(4)
  expect(THINKING).toBe('thinking…')
})

test('a bubble is a scalloped cloud the width of its words and four cells, with rounds that grow toward it', () => {
  for (const words of ['Run tests', 'Read garden.ts', 'grep', 'Fetch schwab docs']) {
    const cloud = cloudOf(words)
    expect(cellsOf(cloud.top)).toBe(cellsOf(words) + 4)
    expect(cellsOf(cloud.middle)).toBe(cellsOf(words) + 4)
    expect(cellsOf(cloud.bottom)).toBe(cellsOf(words) + 4)
    expect(cloud.middle).toBe(`⢎ ${words} ⡱`)
    expect(/^[⠀-⣿]+$/u.test(cloud.top) && /^[⠀-⣿]+$/u.test(cloud.bottom)).toBe(true)
  }
  expect(ROUNDS.map(cellsOf)).toEqual([1, 1, 1])
  // Words shorten a word at a time, never cut through one, and a milestone keeps two.
  expect(shortenings('Ease the last ten', 2)).toEqual(['Ease the last ten', 'Ease the last…', 'Ease the…'])
  expect(shortenings('grep milestones')).toEqual(['grep milestones', 'grep…'])
  expect(shortenings('thinking…', 2)).toEqual(['thinking…'])
})

function meets(a: Box, b: Box, gap = 0) {
  return a.left <= b.right + gap && b.left <= a.right + gap && a.top <= b.bottom && b.top <= a.bottom
}

function parts(bubble: Bubble): Box[] {
  return [boxOf(bubble), ...bubble.trail.map(p => ({ left: p.col, right: p.col, top: p.row, bottom: p.row }))]
}

test('bubbles never meet each other or what is blocked and never leave the scene, for 1, 3, 8 and 12 friends at every width', () => {
  const words = ['Read garden.ts', 'grep milestones', 'Edit crew.ts', 'Run tests', 'Fetch schwab docs', 'Search the web', 'thinking…', 'Make the change']
  let placed = 0
  for (const cells of [16, 20, 24, 32, 44, 60, 90, 120]) {
    for (const top of [3, 6, 9, 14, 30]) {
      for (const n of [1, 3, 8, 12]) {
        const pitch = Math.max(3, Math.floor(cells / (n + 1)))
        const askers: Asker[] = Array.from({ length: n }, (_, i) => ({ col: Math.min(cells - 1, pitch * (i + 1)), top, text: words[i % words.length]!, least: 1, activeAt: T0 + ((i * 7) % n) }))
        const blocked: Box[] = [{ left: 2, right: 8, top: top - 4, bottom: top + 2 }, ...askers.map(a => ({ left: a.col - 1, right: a.col + 1, top: a.top, bottom: a.top + 2 }))]
        const bubbles = placeBubbles(cells, askers, blocked)
        placed += bubbles.length
        for (const [i, one] of bubbles.entries()) {
          const where = `${cells} wide, head row ${top}, ${n} friends: ${one.text}`
          expect(one.band >= 0 && one.band < BANDS).toBe(true)
          for (const part of parts(one)) {
            expect(part.left >= 0 && part.right < cells && part.top >= 0 ? 'inside' : `${where} leaves the scene`).toBe('inside')
            expect(blocked.some(box => meets(part, box)) ? `${where} covers something` : 'clear').toBe('clear')
          }
          for (const other of bubbles.slice(i + 1)) {
            const touch = parts(one).some((a, j) => parts(other).some((b, k) => meets(a, b, j === 0 && k === 0 ? 1 : 0)))
            expect(touch ? `${where} meets ${other.text}` : 'apart').toBe('apart')
          }
          // Its trail starts right over its own head and climbs a row at a time to the cloud.
          const asker = askers[one.index]!
          expect(one.trail[0]).toMatchObject({ col: asker.col, row: asker.top - 1 })
          expect(one.trail.at(-1)!.row).toBe(one.row + 2)
        }
        // A scene too short for a cloud and its trail has none.
        if (top < 5) expect(bubbles).toEqual([])
      }
    }
  }
  expect(placed).toBeGreaterThan(150)
})

test('the most recently busy friend is placed first, and a crowd takes turns in height before anyone is left out', () => {
  const askers: Asker[] = [0, 1, 2].map(i => ({ col: 20 + 7 * i, top: 30, text: 'Read garden.ts', least: 1, activeAt: T0 + i }))
  const bubbles = placeBubbles(60, askers, [])
  expect(bubbles.length).toBe(3)
  expect(new Set(bubbles.map(one => one.band)).size).toBe(2)
  // Room for one only: the busiest gets it.
  const one = placeBubbles(20, [{ col: 5, top: 30, text: 'Read a.ts', least: 1, activeAt: T0 }, { col: 9, top: 30, text: 'Read b.ts', least: 1, activeAt: T0 + 5 }], [{ left: 0, right: 19, top: 22, bottom: 24 }])
  expect(one.map(bubble => bubble.text)).toEqual(['Read b.ts'])
})
