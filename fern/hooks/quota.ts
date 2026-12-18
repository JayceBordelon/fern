// Plan usage for each subscription this machine is signed in to, drawn at the right of the prompt footer. Claude's
// windows are the session's own (`session.measure`), Codex's come from its app server's `account/rateLimits/read`,
// and Antigravity's from `agy usage --json`. Codex and Antigravity are asked every few minutes, each only while its
// CLI reports a login, and a failed or missing CLI only leaves its row out.
import { atom, update } from 'claude-code'
import type { EngineInterface, SessionRateLimit, Timer } from 'claude-code'
import type { Provider, QuotaWindow, Quotas } from '../types'

type $ = EngineInterface

export const POLL_MS = 5 * 60_000
export const FIVE_HOURS = '5h'
export const WEEK = 'wk'
export const WINDOWS = [FIVE_HOURS, WEEK]
export const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'antigravity']

const CLAUDE_KINDS: Record<string, string> = { five_hour: FIVE_HOURS, seven_day: WEEK }
const CODEX_MINUTES: Record<number, string> = { 300: FIVE_HOURS, 10080: WEEK }
const ANTIGRAVITY_WINDOWS: Record<string, string> = { '5h': FIVE_HOURS, weekly: WEEK }

// The app server answers over stdin and stops at its end, so the requests are held open a while behind `cat`.
// The read is over once its answer comes, and the server stops at the latest when the sleep ends.
export const CODEX_READ_ID = 2
export const CODEX_REQUESTS = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'fern', title: null, version: '1' }, capabilities: null } },
  { jsonrpc: '2.0', method: 'initialized' },
  { jsonrpc: '2.0', id: CODEX_READ_ID, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } },
]
  .map(one => JSON.stringify(one) + '\n')
  .join('')
export const CODEX_SERVER = ['/bin/sh', '-c', '(cat && sleep 20) | codex app-server']

const quotas = atom({ plugin: 'fern', key: 'quotas' } as const, {})

let timer: Timer | undefined

function ordered(windows: QuotaWindow[]) {
  return WINDOWS.flatMap(label => windows.filter(one => one.label === label))
}

export function claudeWindows(limits: readonly SessionRateLimit[]): QuotaWindow[] {
  return ordered(limits.flatMap(one => (CLAUDE_KINDS[one.kind] === undefined ? [] : [{ label: CLAUDE_KINDS[one.kind]!, percent: Math.round(one.percentUsed) }])))
}

type CodexWindow = { usedPercent: number; windowDurationMins: number | null }
type CodexReply = { id?: number; result?: { rateLimits?: { primary: CodexWindow | null; secondary: CodexWindow | null } } }

// The windows from the app server's whole lines so far, or undefined until the read's answer has come.
export function codexWindows(stdout: string): QuotaWindow[] | undefined {
  const lines = stdout.split('\n').slice(0, -1)
  const reply = lines.map(line => JSON.parse(line) as CodexReply).find(one => one.id === CODEX_READ_ID)
  if (reply === undefined) return undefined
  const limits = reply.result?.rateLimits
  const windows = [limits?.primary, limits?.secondary].flatMap(one =>
    one === null || one === undefined || one.windowDurationMins === null ? [] : [{ label: CODEX_MINUTES[one.windowDurationMins] ?? '', percent: Math.round(one.usedPercent) }],
  )
  return ordered(windows)
}

type AntigravityUsage = { command?: { data?: { groups?: { buckets: { window: string; remaining_fraction: number }[] }[] } } }

// Each window's most used bucket across the model groups, since whichever runs out first is the limit.
export function antigravityWindows(stdout: string): QuotaWindow[] {
  const buckets = ((JSON.parse(stdout) as AntigravityUsage).command?.data?.groups ?? []).flatMap(group => group.buckets)
  return WINDOWS.flatMap(label => {
    const used = buckets.filter(one => ANTIGRAVITY_WINDOWS[one.window] === label).map(one => Math.round((1 - one.remaining_fraction) * 100))
    return used.length === 0 ? [] : [{ label, percent: Math.max(...used) }]
  })
}

async function codexQuota($: $) {
  if ((await $.process.run(['codex', 'login', 'status'])).exitCode !== 0) return undefined
  let stdout = ''
  for await (const { stream, text } of $.process.spawn({ argv: CODEX_SERVER, input: CODEX_REQUESTS })) {
    if (stream === 'stdout') stdout += text
    const windows = codexWindows(stdout)
    if (windows !== undefined) return windows
  }
  return undefined
}

async function antigravityQuota($: $) {
  if ((await $.process.run(['agy', 'login', '--status'])).exitCode !== 0) return undefined
  return antigravityWindows((await $.process.run(['agy', 'usage', '--json'])).stdout)
}

export function noteClaude($: $, limits: readonly SessionRateLimit[]) {
  return update($, quotas, (before): Quotas => ({ ...before, claude: claudeWindows(limits) }))
}

// Run once a session starts, never awaited by it: each poll asks both CLIs at once, then waits POLL_MS.
export function watchQuotas($: $) {
  timer?.cancel()
  const poll = async () => {
    const [codex, antigravity] = await Promise.all([codexQuota($).catch(() => undefined), antigravityQuota($).catch(() => undefined)])
    await update($, quotas, (before): Quotas => ({ ...before, codex, antigravity }))
    timer = $.clock.after(POLL_MS, () => void poll())
  }
  void poll().catch(() => undefined)
}
