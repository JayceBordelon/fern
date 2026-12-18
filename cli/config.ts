// Profiles choose accounts. Roles supply worker prompts. Neither holds a secret.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import seed from './roles.default.json'
import { configDir } from './paths'

export const HARNESSES = ['claude', 'codex', 'agy'] as const
export type Harness = (typeof HARNESSES)[number]
// Claude Code's own permission modes, `default` passing none, and the flag that skips every check.
export const PERMISSIONS = ['default', 'acceptEdits', 'auto', 'manual', 'dontAsk', 'plan', 'bypassPermissions', 'dangerously-skip-permissions'] as const
export type Permissions = (typeof PERMISSIONS)[number]

export type Profile = { name: string; harness: Harness; config_dir: string | null; label: string; permissions: Permissions }
export type Role = { name: string; purpose: string; preamble: string }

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
    if (p.harness === 'agy' && typeof p.config_dir === 'string') fail(path, `${at}.config_dir must be null: agy has no setting for its config dir`)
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
    return r as Role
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
