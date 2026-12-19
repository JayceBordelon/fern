// Roles supply worker prompts and preferences save the default driver. Neither holds a secret.
import { existsSync, statSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import seed from './roles.default.json'
import { configDir } from './paths'

export const HARNESSES = ['claude', 'codex', 'agy'] as const
export type Harness = (typeof HARNESSES)[number]
export type Role = { name: string; purpose: string; preamble: string }
export type Pref = { harness: Harness; model: string }

const file = (name: string) => join(configDir(), name)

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

export const rolesPath = () => file('roles.json')
export const prefPath = () => file('preferences.json')

let cachedRoles: { stamp: string; roles: Role[] } | undefined

export function loadRoles(): Role[] {
  const path = rolesPath()
  if (!existsSync(path)) {
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(path, `${JSON.stringify(seed, null, 2)}\n`)
  }
  try {
    const st = statSync(path, { bigint: true })
    const stamp = `${path}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`
    if (cachedRoles?.stamp === stamp && Date.now() - Number(st.mtimeMs) > 1000) return structuredClone(cachedRoles.roles)
    const roles = checkRoles(JSON.parse(readFileSync(path, 'utf8')), path)
    cachedRoles = { stamp, roles: structuredClone(roles) }
    return roles
  } catch (error) {
    if ((error as Error).message.startsWith('fern:')) throw error
    throw new Error(`fern: ${path} is not valid JSON: ${(error as Error).message}`)
  }
}

export async function loadPref(): Promise<Pref | null> {
  const path = prefPath()
  const f = Bun.file(path)
  if (!(await f.exists())) return null
  let p: Partial<Pref>
  try {
    p = await f.json()
  } catch (error) {
    throw new Error(`fern: ${path} is not valid JSON: ${(error as Error).message}`)
  }
  if (typeof p?.harness !== 'string' || !HARNESSES.includes(p.harness as Harness)) fail(path, `harness must be one of ${HARNESSES.join(', ')}`)
  if (typeof p?.model !== 'string' || p.model.trim() === '') fail(path, 'model is missing')
  return { harness: p.harness as Harness, model: p.model }
}

export async function savePref(pref: Pref) {
  await mkdir(configDir(), { recursive: true })
  await Bun.write(prefPath(), `${JSON.stringify(pref, null, 2)}\n`)
}

export const clearPref = () => rm(prefPath(), { force: true })
