// Roles supply worker prompts and hold no secret.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import seed from './roles.default.json'
import { configDir } from './paths'

export const HARNESSES = ['claude', 'codex'] as const
export type Harness = (typeof HARNESSES)[number]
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
