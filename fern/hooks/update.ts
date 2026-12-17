// The update notice. At most once a day Fern asks GitHub for the version of itself on the default branch, with one
// plain GET and no credentials, and when that is newer than the one running, the band says so in a dim line until
// the person's first prompt. A failed or slow check says nothing and counts as the day's check.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { UpdateNotice } from '../types'
import { SEPARATOR } from './tokens'

type $ = EngineInterface

export const LATEST_URL = 'https://raw.githubusercontent.com/JayceBordelon/fern/main/fern/.claude-plugin/plugin.json'
export const CHECK_EVERY_MS = 24 * 60 * 60_000
export const TIMEOUT_MS = 5000
// The one command that updates an installed copy: a marketplace refresh from the shell leaves the plugin as it was.
export const UPDATE_COMMAND = 'claude plugin update fern@fern'
// The last check, kept between sessions: when it ran and the newest version it has heard of.
export const CHECKED_KEY = 'updateCheck'
const OPT_OUT = '0'

export type Checked = { at: number; latest: string | null }

const notice = atom({ plugin: 'fern', key: 'update' } as const, null)

type Version = { core: readonly number[]; pre: readonly string[] }

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/
const NUMERIC = /^\d+$/

export function parseVersion(text: string): Version | undefined {
  const match = SEMVER.exec(text.trim())
  if (match === null) return undefined
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split('.') }
}

function comparePre(a: readonly string[], b: readonly string[]) {
  if (a.length === 0 || b.length === 0) return b.length - a.length
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (x === y) continue
    const [isX, isY] = [NUMERIC.test(x), NUMERIC.test(y)]
    if (isX && isY) return Number(x) - Number(y)
    if (isX !== isY) return isX ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

// Semver precedence: below zero when `a` comes before `b`, zero when they rank the same (build metadata is ignored).
export function compareVersions(a: string, b: string) {
  const [x, y] = [parseVersion(a), parseVersion(b)]
  if (x === undefined || y === undefined) return 0
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!
  return comparePre(x.pre, y.pre)
}

// Only a well-formed version strictly ahead of the running one counts.
export function isNewer(latest: string, running: string) {
  return parseVersion(latest) !== undefined && parseVersion(running) !== undefined && compareVersions(latest, running) > 0
}

// A check is due a day after the last one, or at once when there was none or the clock went back.
export function isDue(checked: Checked | undefined, now: number) {
  return checked === undefined || now < checked.at || now - checked.at >= CHECK_EVERY_MS
}

export function noticeText(latest: string) {
  return `fern ${latest} available${SEPARATOR}${UPDATE_COMMAND}`
}

// What an earlier session stored, if it has the shape this one writes.
export function readChecked(value: unknown): Checked | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { at, latest } = value as Record<string, unknown>
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
  return { at, latest: typeof latest === 'string' && parseVersion(latest) !== undefined ? latest : null }
}

export function versionOf(manifest: string) {
  try {
    const version = (JSON.parse(manifest) as { version?: unknown }).version
    return typeof version === 'string' && parseVersion(version) !== undefined ? version : undefined
  } catch {
    return undefined
  }
}

// The published version, or undefined on any failure or once TIMEOUT_MS has passed.
async function fetchLatest($: $) {
  let timer: { cancel: () => void } | undefined
  const late = new Promise<undefined>(resolve => {
    timer = $.clock.after(TIMEOUT_MS, () => resolve(undefined))
  })
  const answer = $.http.fetch(LATEST_URL).then(
    response => (response.ok ? versionOf(response.text) : undefined),
    () => undefined,
  )
  const latest = await Promise.race([answer, late])
  timer?.cancel()
  return latest
}

async function isOptedOut($: $) {
  const [own, quiet] = await Promise.all([$.env.get('FERN_UPDATE_CHECK'), $.env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')])
  return own?.trim() === OPT_OUT || (quiet !== undefined && quiet !== '' && quiet !== OPT_OUT)
}

// Run once a session starts, never awaited by it. The notice is decided once a session: a reload that runs this
// again, or a first prompt already sent, leaves it as it is.
export async function checkForUpdate($: $) {
  if ((await read($, notice)) !== null || (await isOptedOut($))) return
  const [manifest, now, stored] = await Promise.all([$.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`), $.clock.now(), $.store.get(CHECKED_KEY)])
  const running = versionOf(manifest)
  let checked = readChecked(stored)
  if (isDue(checked, now)) {
    const fetched = await fetchLatest($)
    checked = { at: now, latest: fetched ?? checked?.latest ?? null }
    await $.store.set(CHECKED_KEY, checked)
  }
  const latest = checked?.latest ?? null
  if (running === undefined || latest === null || !isNewer(latest, running)) return
  await update($, notice, before => before ?? { latest, isShown: true })
}

// The person's first prompt puts the notice away for the rest of the session, and settles it when no check has yet.
export function dismissUpdate($: $) {
  return update($, notice, (before): UpdateNotice => ({ latest: before?.latest ?? null, isShown: false }))
}

// The line the band shows while idle, or undefined when there is nothing to say.
export async function updateLine($: $) {
  const value = await read($, notice)
  return value?.isShown === true && value.latest !== null ? noticeText(value.latest) : undefined
}
