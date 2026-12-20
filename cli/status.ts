// Read-only `fern status` and `fern pref` views, sharing account and default formatting.
import pkg from '../package.json'
import { quotaRows, readQuotas } from './draw/plans'
import { CHOICES, INSTALL, accountOf, harnessRow, loadSession, pushPref, syncPref } from './account'
import type { Account, AuthSession } from './account'
import { HARNESSES, PREF_VERSION, loadPref, savePref } from './config'
import type { Harness, Pref } from './config'
import { ensureDaemon, type DaemonStatus, type SyncStatus } from './daemon'
import { driverName, modelName, modelsFor, pickDefault } from './launch'
import type { Syncer } from './sync'
import { GARDEN_URL } from './paths'
import { accent, alert, bold, dim, off, ok, select, tinted, warn } from './style'

type Health = { fern: string; note?: string | null; viewers?: number }
type HarnessEntry = { name: Harness; state: Account | 'out' | 'missing' }
export type StatusData = {
  version: string; session: AuthSession | Error | null; pref: Pref | Error | null
  health: Health | null; daemon: DaemonStatus | null; usage: unknown; sync?: SyncStatus | null; harnesses: HarnessEntry[]
}

const HARNESS_NAMES = Object.keys(INSTALL) as Harness[]
const LABEL = 9
const pad = (label: string) => dim(label.padEnd(LABEL))

function safeSession(): AuthSession | Error | null {
  try { return loadSession() } catch (error) { return error as Error }
}

function shareLine(on: boolean | undefined, paused = false) {
  const { name } = CHOICES[0]
  if (on === undefined) return `${off()} ${name} ${dim('unset')}`
  return `${on ? ok() : off()} ${name} ${on ? (paused ? alert('paused') : 'on') : 'off'}`
}

function accountRows(session: AuthSession | Error | null, pref: Pref | Error | null): string[] {
  if (session === null) return [`  ${off()} Not signed in  ${dim('run fern login')}`]
  if (session instanceof Error) return [`  ${warn()} ${alert('invalid session')}  ${dim('run fern logout, then fern login')}`]
  const on = pref !== null && !(pref instanceof Error) ? pref.share_failures : undefined
  return [`  ${ok()} ${bold(session.email)}`, `  ${shareLine(on)}`]
}

export const PREF_USAGE = ['fern pref <harness> <model>', 'fern pref --clear', 'fern pref --share-failures on|off'] as const

function prefRows(pref: Pref | Error | null): string[] {
  if (pref instanceof Error) return [`  ${warn()} ${alert('invalid preferences')}  ${dim(`run ${PREF_USAGE[0]}`)}`]
  if (pref === null || pref.harness === null || pref.model === null) return [`  ${off()} Not set  ${dim(`run fern or ${PREF_USAGE[0]}`)}`]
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
  return [`\n  ${bold(accent('fern'))} ${dim('preferences')}`, `\n  ${bold('Default')}`, ...prefRows(current), `\n  ${bold('Account')}`, ...accountRows(session, current), ''].join('\n')
}

export type PrefOpts = { args: string[]; clear?: boolean; share?: string }

async function savePrefEverywhere(next: Pref) {
  await savePref(next)
  await syncPref(next)
}

async function setPref(opts: PrefOpts, current: Pref | Error | null) {
  if (opts.share !== undefined) {
    if (current instanceof Error) throw current
    if (opts.share !== 'on' && opts.share !== 'off') throw new Error('fern: --share-failures takes on or off')
    const next: Pref = { version: PREF_VERSION, harness: current?.harness ?? null, model: current?.model ?? null, share_failures: opts.share === 'on' }
    await pushPref(next)
    await savePref(next)
    return console.log(`  ${ok()} Failure sharing ${opts.share}.\n`)
  }
  const share_failures = current === null || current instanceof Error ? false : current.share_failures
  if (opts.clear === true) {
    await savePrefEverywhere({ version: PREF_VERSION, harness: null, model: null, share_failures })
    return console.log(`  ${ok()} Default cleared.\n`)
  }
  if (opts.args.length !== 2) throw new Error(`fern: use ${PREF_USAGE.join(', ')}`)
  const [harness, model] = opts.args as [string, string]
  if (!HARNESSES.includes(harness as Harness)) throw new Error(`fern: harness must be one of ${HARNESSES.join(', ')}`)
  const models = modelsFor(harness as Harness)
  if (!models.some(m => m.id === model)) throw new Error(`fern: ${harness} has no model ${model}. Choose one of: ${models.map(m => m.id).join(', ')}`)
  const next: Pref = { version: PREF_VERSION, harness: harness as Harness, model, share_failures }
  await savePrefEverywhere(next)
  console.log(`  ${ok()} Default set to ${bold(driverName(harness as Harness))} · ${modelName(model)}.\n`)
}

export async function pref(opts: PrefOpts = { args: [] }) {
  const modes = [opts.args.length > 0, opts.clear === true, opts.share !== undefined].filter(Boolean).length
  if (modes > 1) throw new Error(`fern: use one of ${PREF_USAGE.join(', ')}`)
  const current = await loadPref({ persistUpgrade: opts.share === undefined }).catch(error => error as Error)
  if (modes === 1) return setPref(opts, current)
  console.log(formatPref(current, safeSession()))
  if (!process.stdin.isTTY) return console.log(`  ${dim(`Set it without a terminal with ${PREF_USAGE.join(', ')}.`)}\n`)
  const valid = current !== null && !(current instanceof Error)
  const has = valid && current.harness !== null && current.model !== null
  const share = valid ? current.share_failures : false
  const action = await select<'keep' | 'change' | 'clear'>('Default', has
    ? [{ value: 'keep', label: 'Keep current default' }, { value: 'change', label: 'Change default' }, { value: 'clear', label: 'Clear default' }]
    : [{ value: 'change', label: 'Set a default' }, { value: 'keep', label: 'Leave unset' }])
  if (action === 'clear') {
    await savePrefEverywhere({ version: PREF_VERSION, harness: null, model: null, share_failures: share })
    console.log(`  ${ok()} Default cleared.\n`)
  } else if (action === 'change') {
    const picked = await pickDefault()
    if (picked === null) return
    await savePrefEverywhere({ version: PREF_VERSION, harness: picked.harness, model: picked.model, share_failures: share })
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
    if (data.pref !== null && !(data.pref instanceof Error)) out.push(`  ${shareLine(data.pref.share_failures)}`)
    out.push(`  ${off()} ${dim('daemon stopped')}`)
    return out
  }
  if (!data.sync) return [`  ${dim('not reported by running daemon')}`]
  const sync = data.sync
  return [
    `  ${shareLine(sync.share_failures, sync.blocked)}`,
    `  ${pad('uploaded')}${sync.last_upload_ms === null ? dim('never') : formatAgo(sync.last_upload_ms, now)}`,
    `  ${pad('waiting')}${sync.waiting}`,
    `  ${pad('local db')}${formatBytes(sync.db_bytes)}`,
    `  ${pad('error')}${sync.last_error === null ? dim('none') : alert(sync.last_error)}`,
  ]
}

export function formatStatus(data: StatusData, now = Date.now(), columns = 80) {
  const lines = [`\n  ${bold(accent('fern'))} ${dim(data.version)}`, `\n  ${bold('Account')}`, ...accountRows(data.session, data.pref), `\n  ${bold('Default')}`, ...prefRows(data.pref), `\n  ${bold('Daemon')}`]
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
    const table = quotaRows(readQuotas(data.usage), columns - 2, now)
    if (!table.length) lines.push(`  ${dim('none reported')}`)
    for (const row of table) lines.push('  ' + row.map(run => tinted(run.tone)(run.text)).join(''))
  }
  lines.push(`\n  ${bold('Sync')}`, ...syncRows(data, now))
  lines.push(`\n  ${bold('Harnesses')}`, ...data.harnesses.map(({ name, state }) => harnessRow(name, state)), '')
  return lines.join('\n')
}

const fetchJson = <T>(url: string) =>
  fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' }).then(r => (r.ok ? (r.json() as Promise<T>) : null)).catch(() => null)

// Only an explicit status request spends time starting provider tools. An older daemon
// without the refresh route already has its rolling snapshot.
async function statusUsage(url: string): Promise<unknown> {
  const response = await fetch(`${url}/usage/refresh`, {
    method: 'POST', headers: { 'x-fern-refresh': '1' }, signal: AbortSignal.timeout(5000), redirect: 'error',
  }).catch(() => null)
  if (response?.ok) return response.json().catch(() => null)
  return response?.status === 404 ? fetchJson(`${url}/usage`) : null
}

export async function status({ url = GARDEN_URL } = {}) {
  const [prefValue, rawHealth, daemon, usage, sync, harnesses] = await Promise.all([
    loadPref().catch(error => error as Error),
    fetchJson<Partial<Health>>(`${url}/health`),
    fetchJson<DaemonStatus>(`${url}/status`),
    statusUsage(url),
    fetchJson<SyncStatus>(`${url}/sync`),
    Promise.all(HARNESS_NAMES.map(async (name): Promise<HarnessEntry> => {
      const exe = Bun.which(name)
      return { name, state: exe === null ? 'missing' : ((await accountOf(name, exe)) ?? 'out') }
    })),
  ])
  const health = typeof rawHealth?.fern === 'string' ? (rawHealth as Health) : null
  console.log(formatStatus({ version: pkg.version, session: safeSession(), pref: prefValue, health, daemon, usage, sync, harnesses }, Date.now(), process.stdout.columns || 80))
}

type Counts = Awaited<ReturnType<Syncer['counts']>>

export function formatFailures({ days, workers, drivers }: Counts) {
  const group = (label: string, counts: Record<string, number>) => {
    const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([model, n]) => `  ${n}  ${model}`)
    return [`\n  ${bold(label)}`, ...rows.length ? rows : [`  ${dim('none')}`]]
  }
  return [`\n  ${bold(accent('fern'))} failures  ${dim(`past ${days} days`)}`,
    ...group('Worker models', workers), ...group('Driver models with bad briefs', drivers), ''].join('\n')
}

export async function failures() {
  await ensureDaemon()
  const res = await fetch(`${GARDEN_URL}/failures`, { redirect: 'error' })
  if (!res.ok) throw new Error(`fern: could not read failures (${res.status}).`)
  console.log(formatFailures(await res.json() as Counts))
}
