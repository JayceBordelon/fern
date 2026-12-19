// Claude reports its own plan windows. The garden shares the others across sessions.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, SessionRateLimit, Timer } from 'claude-code'
import type { Quotas, QuotaWindow } from '../types'
import { POLL_MS, WINDOWS, readQuotas, report } from './plans'

type $ = EngineInterface

export const USAGE_URL = 'http://127.0.0.1:4319/usage'
const quotas = atom({ plugin: 'fern', key: 'quotas' } as const, {}, { shape: 'quotas-1' })

let timer: Timer | undefined

export function claudeWindows(limits: readonly SessionRateLimit[]): QuotaWindow[] {
  return WINDOWS.flatMap(window => {
    const limit = limits.find(l => l.kind === (window === '5h' ? 'five_hour' : 'seven_day'))
    return limit ? [{ plan: 'Claude', window, used: Math.round(limit.percentUsed), resets_at: limit.resetsAt ?? null }] : []
  })
}

export function noteClaude($: $, limits: readonly SessionRateLimit[]) {
  const claude = claudeWindows(limits)
  // Only a default account launched by Fern can report the daemon's Claude windows.
  void $.env.get('FERN_SHARE_USAGE').then(enabled => {
    if (enabled !== '1' || !claude.length) return
    return $.http.fetch(USAGE_URL, {
      method: 'POST', headers: { 'X-Fern-Claude': '1' }, body: JSON.stringify(report(claude)),
      redirect: 'manual', timeoutMs: 2000,
    })
  }).catch(() => undefined)
  return update($, quotas, before => ({ ...before, claude }))
}

export async function footerQuotas($: $): Promise<Quotas> {
  const { claude = [], garden = { rows: [] } } = await read($, quotas)
  if (!claude.length) return garden
  const plan = garden.rows.find(row => row.plan.startsWith('Claude'))?.plan ?? 'Claude'
  const rows = [...claude.map(row => ({ ...row, plan })), ...garden.rows.filter(row => row.plan !== plan)]
  return { ...garden, rows }
}

async function gardenUsage($: $): Promise<Quotas> {
  const response = await $.http.fetch(USAGE_URL, { redirect: 'manual', timeoutMs: 2000 })
  try {
    return readQuotas(response.ok ? JSON.parse(response.text) : null)
  } catch {
    return { rows: [], mismatch: true }
  }
}

export function watchQuotas($: $) {
  timer?.cancel()
  const poll = () => {
    void gardenUsage($)
      .catch(() => ({ rows: [] }))
      .then(garden => update($, quotas, before => ({ ...before, garden })))
      .catch(() => $.ui.log('fern: could not update plan usage', { to: 'debug' }))
  }
  poll()
  timer = $.clock.every(POLL_MS, poll)
}
