// Claude reports its own plan windows. The garden shares the other two across sessions.
import { atom, update } from 'claude-code'
import type { EngineInterface, SessionRateLimit, Timer } from 'claude-code'
import type { Provider, QuotaWindow, Quotas } from '../types'

type $ = EngineInterface

export const USAGE_URL = 'http://127.0.0.1:4319/usage'
export const POLL_MS = 60_000
export const FIVE_HOURS = '5h'
export const WEEK = 'wk'
export const WINDOWS = [FIVE_HOURS, WEEK]
export const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'antigravity']

const CLAUDE_KINDS: Record<string, string> = { five_hour: FIVE_HOURS, seven_day: WEEK }
const quotas = atom({ plugin: 'fern', key: 'quotas' } as const, {})

let timer: Timer | undefined

export function claudeWindows(limits: readonly SessionRateLimit[]): QuotaWindow[] {
  return WINDOWS.flatMap(label => limits.filter(one => CLAUDE_KINDS[one.kind] === label).map(one => ({ label, percent: Math.round(one.percentUsed) })))
}

export function noteClaude($: $, limits: readonly SessionRateLimit[]) {
  return update($, quotas, (before): Quotas => ({ ...before, claude: claudeWindows(limits) }))
}

function windows(value: unknown): QuotaWindow[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter(one => WINDOWS.includes(one?.label) && Number.isInteger(one.percent)).map(({ label, percent }) => ({ label, percent }))
}

async function gardenUsage($: $): Promise<Quotas> {
  const response = await $.http.fetch(USAGE_URL, { redirect: 'manual', timeoutMs: 2000 })
  if (!response.ok) return {}
  const { codex, antigravity } = JSON.parse(response.text) as Quotas
  return { codex: windows(codex), antigravity: windows(antigravity) }
}

export function watchQuotas($: $) {
  timer?.cancel()
  const poll = () => {
    void gardenUsage($)
      .catch(() => ({}))
      .then(plans => update($, quotas, (before): Quotas => ({ claude: before.claude, ...plans })))
      .catch(() => $.ui.log('fern: could not update plan usage', { to: 'debug' }))
  }
  poll()
  timer = $.clock.every(POLL_MS, poll)
}
