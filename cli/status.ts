// Read-only `fern status` and `fern pref` views, sharing account and default formatting.
import pkg from '../fern/.claude-plugin/plugin.json'
import type { Quotas } from '../fern/types'
import { CHOICES, INSTALL, accountOf, harnessRow, loadSession } from './account'
import type { Account, AuthSession } from './account'
import { clearPref, loadPref, savePref } from './config'
import type { Harness, Pref } from './config'
import type { DaemonStatus, SyncStatus } from './daemon'
import { driverName, modelName, pickDefault } from './launch'
import { GARDEN_URL } from './paths'
import { accent, alert, bold, dim, off, ok, select, warn } from './style'

type Health = { fern: string; note?: string | null; viewers?: number }
type HarnessEntry = { name: Harness; state: Account | 'out' | 'missing' }
export type StatusData = {
  version: string; session: AuthSession | Error | null; pref: Pref | Error | null
  health: Health | null; daemon: DaemonStatus | null; usage: Quotas | null; sync?: SyncStatus | null; harnesses: HarnessEntry[]
}

const HARNESS_NAMES = Object.keys(INSTALL) as Harness[]
const LABEL = 9
const pad = (label: string) => dim(label.padEnd(LABEL))

function safeSession(): AuthSession | Error | null {
  try { return loadSession() } catch (error) { return error as Error }
}

function accountRows(session: AuthSession | Error | null): string[] {
  if (session === null) return [`  ${off()} Not signed in  ${dim('run fern login')}`]
  if (session instanceof Error) return [`  ${warn()} ${alert('invalid session')}  ${dim('run fern logout, then fern login')}`]
  const consent = CHOICES.map(({ purpose, name }) => {
    const on = session.consent?.[purpose]
    return on === undefined ? `${off()} ${name} ${dim('unset')}` : `${on ? ok() : off()} ${name} ${on ? 'on' : 'off'}`
  }).join('   ')
  return [`  ${ok()} ${bold(session.email)}`, `  ${consent}`]
}

function prefRows(pref: Pref | Error | null): string[] {
  if (pref === null) return [`  ${off()} Not set  ${dim('run fern or fern pref')}`]
  if (pref instanceof Error) return [`  ${warn()} ${alert('invalid preferences')}  ${dim('run fern pref')}`]
  return [
    `  ${pad('harness')}${bold(driverName(pref.harness))}`,
    `  ${pad('model')}${modelName(pref.model)}  ${dim(pref.model)}`,
  ]
}

function labeled(label: string, rows: string[]) {
  if (rows.length === 0) return [`  ${pad(label)}${dim('none')}`]
  return rows.map((row, i) => `  ${i === 0 ? pad(label) : ' '.repeat(LABEL)}${row}`)
}

export function formatPref(current: Pref | Error | null, session: AuthSession | Error | null) {
  return [`\n  ${bold(accent('fern'))} ${dim('preferences')}`, `\n  ${bold('Default')}`, ...prefRows(current), `\n  ${bold('Account')}`, ...accountRows(session), ''].join('\n')
}

export async function pref() {
  const current = await loadPref().catch(error => error as Error)
  console.log(formatPref(current, safeSession()))
  if (!process.stdin.isTTY) return
  const has = current !== null && !(current instanceof Error)
  const action = await select<'keep' | 'change' | 'clear'>('Default', has
    ? [{ value: 'keep', label: 'Keep current default' }, { value: 'change', label: 'Change default' }, { value: 'clear', label: 'Clear default' }]
    : [{ value: 'change', label: 'Set a default' }, { value: 'keep', label: 'Leave unset' }])
  if (action === 'clear') {
    await clearPref()
    console.log(`  ${ok()} Default cleared.\n`)
  } else if (action === 'change') {
    const picked = await pickDefault()
    if (picked === null) return
    await savePref(picked)
    console.log(`  ${ok()} Default set to ${bold(driverName(picked.harness))} · ${modelName(picked.model)}.\n`)
  }
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatAgo(ms: number, now: number) {
  const secs = Math.max(0, Math.floor((now - ms) / 1000))
  if (secs < 60) return 'just now'
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`
  if (secs < 86_400) return `${Math.floor(secs / 3600)}h ago`
  return `${Math.floor(secs / 86_400)}d ago`
}

function syncRows(data: StatusData, now: number): string[] {
  if (data.health === null) {
    const out: string[] = []
    if (data.session !== null && !(data.session instanceof Error) && data.session.consent !== undefined) {
      out.push(`  ${CHOICES.map(({ purpose, name }) => {
        const on = data.session instanceof Error ? false : Boolean(data.session?.consent?.[purpose])
        return `${on ? ok() : off()} ${name} ${on ? 'on' : 'off'}`
      }).join('   ')}`)
    }
    out.push(`  ${off()} ${dim('daemon stopped')}`)
    return out
  }
  if (!data.sync) return [`  ${dim('not reported by running daemon')}`]
  const sync = data.sync
  const purposes = CHOICES.map(({ purpose, name }) => {
    const on = sync.consent[purpose]
    const paused = sync.blocked[purpose]
    return `${on ? ok() : off()} ${name} ${on ? (paused ? alert('paused') : 'on') : 'off'}`
  }).join('   ')
  return [
    `  ${purposes}`,
    `  ${pad('uploaded')}${sync.last_upload_ms === null ? dim('never') : formatAgo(sync.last_upload_ms, now)}`,
    `  ${pad('waiting')}${sync.waiting}`,
    `  ${pad('local db')}${formatBytes(sync.db_bytes)}`,
    `  ${pad('error')}${sync.last_error === null ? dim('none') : alert(sync.last_error)}`,
  ]
}

export function formatStatus(data: StatusData, now = Date.now()) {
  const lines = [`\n  ${bold(accent('fern'))} ${dim(data.version)}`, `\n  ${bold('Account')}`, ...accountRows(data.session), `\n  ${bold('Default')}`, ...prefRows(data.pref), `\n  ${bold('Daemon')}`]
  if (data.health === null) {
    lines.push(`  ${off()} stopped`)
  } else {
    const match = data.health.fern === data.version
    lines.push(match ? `  ${ok()} ${bold('running')}  ${dim(`v${data.health.fern}`)}` : `  ${warn()} ${bold('running')}  ${alert(`v${data.health.fern} (CLI is v${data.version})`)}  ${dim('run fern stop')}`)
    lines.push(`  ${pad('viewers')}${data.health.viewers ?? 0}`)
    if (data.daemon === null) {
      lines.push(`  ${pad('runs')}${dim('not reported by running daemon')}`)
    } else {
      lines.push(...labeled('runs', data.daemon.runs.map(r => `${r.run}  ${r.harness}${r.model ? ` · ${modelName(r.model)}` : ''}  ${r.status === 'active' ? accent(r.status) : dim(r.status)}`)))
      lines.push(...labeled('workers', data.daemon.workers.map(w => `${w.id}  ${w.harness} · ${modelName(w.model)}  ${w.status === 'working' ? accent(w.status) : w.status === 'failed' ? alert(w.status) : dim(w.status)}`)))
    }
    lines.push(`\n  ${bold('Quota')}`)
    const labs = Object.entries(data.usage ?? {}).filter(([, windows]) => windows && windows.length > 0)
    if (labs.length === 0) lines.push(`  ${dim('none reported')}`)
    else {
      const width = Math.max(...labs.map(([lab]) => lab.length))
      for (const [lab, windows] of labs) {
        const cols = windows!.map(w => `${dim(w.label)} ${w.percent >= 90 ? alert(`${w.percent}%`) : `${w.percent}%`}`).join('   ')
        lines.push(`  ${dim(lab.padEnd(width))}  ${cols}`)
      }
    }
  }
  lines.push(`\n  ${bold('Sync')}`, ...syncRows(data, now))
  lines.push(`\n  ${bold('Harnesses')}`, ...data.harnesses.map(({ name, state }) => harnessRow(name, state)), '')
  return lines.join('\n')
}

const fetchJson = <T>(url: string) =>
  fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' }).then(r => (r.ok ? (r.json() as Promise<T>) : null)).catch(() => null)

export async function status({ url = GARDEN_URL } = {}) {
  const [prefValue, rawHealth, daemon, usage, sync, harnesses] = await Promise.all([
    loadPref().catch(error => error as Error),
    fetchJson<Partial<Health>>(`${url}/health`),
    fetchJson<DaemonStatus>(`${url}/status`),
    fetchJson<Quotas>(`${url}/usage`),
    fetchJson<SyncStatus>(`${url}/sync`),
    Promise.all(HARNESS_NAMES.map(async (name): Promise<HarnessEntry> => {
      const exe = Bun.which(name)
      return { name, state: exe === null ? 'missing' : ((await accountOf(name, exe)) ?? 'out') }
    })),
  ])
  const health = typeof rawHealth?.fern === 'string' ? (rawHealth as Health) : null
  console.log(formatStatus({ version: pkg.version, session: safeSession(), pref: prefValue, health, daemon, usage, sync, harnesses }))
}
