// The two files a person edits, in Fern's config dir: profiles.json (which account each harness runs on, and how
// much a Claude profile may do unasked) and roles.json (what each kind of worker is for and which models may do
// it). Neither holds a secret. roles.json is seeded from roles.default.json the first time it is read.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import seed from './roles.default.json'
import { configDir } from './paths'

export const HARNESSES = ['claude', 'codex'] as const
export type Harness = (typeof HARNESSES)[number]
// Claude Code's own permission modes, `default` passing none, and the flag that skips every check.
export const PERMISSIONS = ['default', 'acceptEdits', 'auto', 'manual', 'dontAsk', 'plan', 'bypassPermissions', 'dangerously-skip-permissions'] as const
export type Permissions = (typeof PERMISSIONS)[number]

export type Profile = { name: string; harness: Harness; config_dir: string | null; label: string; permissions: Permissions }
export type Candidate = { provider: string; model: string; effort: string; profile?: string; cost?: string; when: string; default?: boolean }
export type Role = { name: string; purpose: string; preamble: string; candidates: Candidate[] }

export const PROVIDER_HARNESS: Readonly<Record<string, Harness>> = { anthropic: 'claude', openai: 'codex' }

const file = (name: string) => join(configDir(), name)

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`fern: ${path} is not valid JSON: ${(error as Error).message}`)
  }
}

function write(path: string, value: unknown) {
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function fail(path: string, what: string): never {
  throw new Error(`fern: ${path}: ${what}`)
}

export function checkProfiles(value: unknown, path = 'profiles.json'): Profile[] {
  const list = (value as { profiles?: unknown })?.profiles
  if (!Array.isArray(list)) fail(path, 'expected {"profiles": [...]}')
  const seen = new Set<string>()
  return list.map((p: Partial<Profile>, i) => {
    const at = `profiles[${i}]`
    if (typeof p.name !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(p.name)) fail(path, `${at}.name must be letters, digits, - or _`)
    if (seen.has(p.name)) fail(path, `two profiles are named ${p.name}`)
    seen.add(p.name)
    if (!HARNESSES.includes(p.harness as Harness)) fail(path, `${at}.harness must be one of ${HARNESSES.join(', ')}`)
    if (p.config_dir !== null && typeof p.config_dir !== 'string') fail(path, `${at}.config_dir must be a path or null`)
    const permissions = p.permissions ?? 'default'
    if (!PERMISSIONS.includes(permissions)) fail(path, `${at}.permissions must be one of ${PERMISSIONS.join(', ')}`)
    return { name: p.name, harness: p.harness as Harness, config_dir: p.config_dir ?? null, label: typeof p.label === 'string' ? p.label : p.name, permissions }
  })
}

export function checkRoles(value: unknown, path = 'roles.json'): Role[] {
  const list = (value as { roles?: unknown })?.roles
  if (!Array.isArray(list)) fail(path, 'expected {"roles": [...]}')
  const seen = new Set<string>()
  return list.map((r: Partial<Role>, i) => {
    const at = `roles[${i}]`
    if (typeof r.name !== 'string' || r.name.trim() === '') fail(path, `${at}.name is missing`)
    if (seen.has(r.name)) fail(path, `two roles are named ${r.name}`)
    seen.add(r.name)
    for (const key of ['purpose', 'preamble'] as const) if (typeof r[key] !== 'string') fail(path, `${at}.${key} must be a string`)
    if (!Array.isArray(r.candidates) || r.candidates.length === 0) fail(path, `${at}.candidates needs at least one model`)
    const candidates = r.candidates.map((c: Partial<Candidate>, k) => {
      const ct = `${at}.candidates[${k}]`
      for (const key of ['provider', 'model', 'effort', 'when'] as const) if (typeof c[key] !== 'string' || c[key] === '') fail(path, `${ct}.${key} is missing`)
      if (PROVIDER_HARNESS[c.provider!] === undefined) fail(path, `${ct}.provider must be one of ${Object.keys(PROVIDER_HARNESS).join(', ')}`)
      return c as Candidate
    })
    if (candidates.filter(c => c.default === true).length > 1) fail(path, `${at} marks more than one candidate as default`)
    return { name: r.name, purpose: r.purpose!, preamble: r.preamble!, candidates }
  })
}

export function loadProfiles(): Profile[] {
  const path = file('profiles.json')
  return existsSync(path) ? checkProfiles(readJson(path), path) : []
}

export function saveProfiles(profiles: Profile[]) {
  write(file('profiles.json'), { profiles })
}

export function rolesPath() {
  return file('roles.json')
}

export function loadRoles(): Role[] {
  const path = rolesPath()
  if (!existsSync(path)) write(path, seed)
  return checkRoles(readJson(path), path)
}

export function saveRoles(roles: Role[]) {
  write(rolesPath(), { roles })
}

// The candidates in the order a driver offers them: the default first.
export function ordered(role: Role) {
  return [...role.candidates].sort((a, b) => Number(b.default === true) - Number(a.default === true))
}
