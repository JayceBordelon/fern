// Worker roles ship with Fern and preferences save the default driver and sharing choice. Neither holds a secret.
import { readFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import seed from './roles.default.json'
import { configDir } from './paths'

export const HARNESSES = ['claude', 'codex', 'agy'] as const
export type Harness = (typeof HARNESSES)[number]
export type Role = { name: string; purpose: string; preamble: string }
export const PREF_VERSION = 2 as const
export type Pref = { version: 2; harness: Harness | null; model: string | null; share_failures: boolean }

const PREF_KEYS = new Set(['version', 'harness', 'model', 'share_failures'])
const file = (name: string) => join(configDir(), name)

function fail(path: string, what: string): never {
  throw new Error(`fern: ${path}: ${what}`)
}

export const prefPath = () => file('preferences.json')

export function loadRoles(): Role[] {
  return seed.roles.map(role => ({ ...role }))
}

export function parsePref(value: unknown, path = 'preferences.json'): Pref {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'expected a JSON object')
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) if (!PREF_KEYS.has(key)) fail(path, `unknown field ${key}`)
  if (raw.version !== PREF_VERSION) fail(path, `version must be ${PREF_VERSION}`)
  if (typeof raw.share_failures !== 'boolean') fail(path, 'share_failures must be a boolean')
  const harness = raw.harness === undefined ? null : raw.harness
  const model = raw.model === undefined ? null : raw.model
  if (harness !== null && (typeof harness !== 'string' || !HARNESSES.includes(harness as Harness))) {
    fail(path, `harness must be one of ${HARNESSES.join(', ')}`)
  }
  if (model !== null && (typeof model !== 'string' || model.trim() === '')) fail(path, 'model is missing')
  if ((harness === null) !== (model === null)) fail(path, 'harness and model must both be set or both be null')
  return { version: PREF_VERSION, harness: harness as Harness | null, model: model as string | null, share_failures: raw.share_failures }
}

// Fern 1.6 saved only the default. This exact shape upgrades to version 2 with sharing off, and nothing else does.
const isLegacyPref = (raw: unknown): raw is { harness: unknown; model: unknown } =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.keys(raw).sort().join() === 'harness,model'

function upgradePref(raw: unknown): unknown {
  if (!isLegacyPref(raw)) return raw
  return { version: PREF_VERSION, harness: raw.harness, model: raw.model, share_failures: false }
}

export function loadPrefSync(): Pref | null {
  const path = prefPath()
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`fern: ${path} is not valid JSON: ${(error as Error).message}`)
  }
  return parsePref(upgradePref(raw), path)
}

export async function loadPref({ persistUpgrade = true } = {}): Promise<Pref | null> {
  const path = prefPath()
  const f = Bun.file(path)
  if (!(await f.exists())) return null
  let raw: unknown
  try {
    raw = await f.json()
  } catch (error) {
    throw new Error(`fern: ${path} is not valid JSON: ${(error as Error).message}`)
  }
  if (!isLegacyPref(raw)) return parsePref(raw, path)
  const upgraded = parsePref(upgradePref(raw), path)
  if (persistUpgrade) await savePref(upgraded)
  return upgraded
}

export async function savePref(pref: Pref) {
  const clean = parsePref(pref)
  await mkdir(configDir(), { recursive: true })
  await Bun.write(prefPath(), `${JSON.stringify(clean, null, 2)}\n`)
}

export const clearPref = () => rm(prefPath(), { force: true })
