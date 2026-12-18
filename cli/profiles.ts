// Account profiles: who each harness runs as. Identity comes only from each CLI's own status command, never from
// its credential files.
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Harness, Permissions, Profile } from './config'
import { HARNESSES, PERMISSIONS, loadProfiles, saveProfiles } from './config'
import { harnessEnv, which } from './harness'
import { configDir } from './paths'

export type Identity = { status: string; email: string; org: string; plan: string }

const NONE = { email: '', org: '', plan: '' }

// What `claude auth status --json` says. Only these fields are read.
export function claudeIdentity(json: string): Identity {
  const s = JSON.parse(json) as { loggedIn?: boolean; authMethod?: string; email?: string; orgName?: string; subscriptionType?: string; planTier?: string }
  if (s.loggedIn !== true) return { status: 'not logged in', ...NONE }
  return { status: `logged in (${s.authMethod ?? 'unknown method'})`, email: s.email ?? '', org: s.orgName ?? '', plan: s.subscriptionType ?? s.planTier ?? '' }
}

// What `codex login status` says on stderr. A masked API key line is dropped, the method kept.
export function codexIdentity(text: string): Identity {
  const line = text.split('\n').map(one => one.trim()).find(one => one !== '') ?? ''
  if (/not logged in/i.test(line) || line === '') return { status: 'not logged in', ...NONE }
  if (/api key/i.test(line)) return { status: 'logged in (API key)', ...NONE }
  return { status: line.toLowerCase(), ...NONE }
}

// `agy login --status` says only through its exit code. Its output is never read.
export function agyIdentity(code: number): Identity {
  return { status: code === 0 ? 'logged in' : 'not logged in', ...NONE }
}

export function identity(profile: Profile): Identity {
  const exe = which(profile.harness)
  if (exe === null) return { status: `${profile.harness} not installed`, ...NONE }
  const env = harnessEnv(profile.harness, profile, 'status')
  if (profile.harness === 'claude') {
    const out = Bun.spawnSync([exe, 'auth', 'status', '--json'], { env, stdout: 'pipe', stderr: 'pipe' })
    const text = out.stdout.toString()
    if (text.trim() === '') return { status: `claude auth status failed: ${out.stderr.toString().trim().split('\n')[0] ?? ''}`, ...NONE }
    return claudeIdentity(text)
  }
  if (profile.harness === 'agy') return agyIdentity(Bun.spawnSync([exe, 'login', '--status'], { env, stdout: 'ignore', stderr: 'ignore' }).exitCode)
  const out = Bun.spawnSync([exe, 'login', 'status'], { env, stdout: 'pipe', stderr: 'pipe' })
  return codexIdentity(`${out.stderr.toString()}\n${out.stdout.toString()}`)
}

export function listProfiles() {
  const profiles = loadProfiles()
  if (profiles.length === 0) {
    const found = HARNESSES.filter(h => which(h) !== null)
    console.log('No profiles yet.')
    console.log(found.length === 0 ? 'None of claude, codex or agy is installed, so there is nothing to add yet.' : `Add one: fern profiles add <name> --harness ${found.join('|')}`)
    return
  }
  const rows = profiles.map(p => {
    const id = identity(p)
    return [p.name, p.harness, p.label, id.status, id.email, id.org, id.plan, p.harness === 'claude' ? p.permissions : '', p.config_dir ?? 'default']
  })
  const head = ['name', 'harness', 'label', 'status', 'email', 'org', 'plan', 'permissions', 'config']
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)))
  for (const row of [head, ...rows]) console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd())
}

export function addProfile(name: string, opts: { harness?: string; dir?: string; isolated?: boolean; label?: string; permissions?: string }) {
  const profiles = loadProfiles()
  if (profiles.some(p => p.name === name)) throw new Error(`fern: a profile named ${name} already exists`)
  if (!HARNESSES.includes(opts.harness as Harness)) throw new Error(`fern: --harness must be one of ${HARNESSES.join(', ')}`)
  if (opts.permissions !== undefined && !PERMISSIONS.includes(opts.permissions as Permissions)) throw new Error(`fern: --permissions must be one of ${PERMISSIONS.join(', ')}`)
  if (opts.permissions !== undefined && opts.harness !== 'claude') throw new Error('fern: --permissions is for Claude profiles. Codex and agy profiles use their own config.')
  if (opts.harness === 'agy' && (opts.isolated === true || opts.dir !== undefined)) throw new Error('fern: agy has no setting for its config dir, so an agy profile always uses its default login.')
  const dir = opts.isolated === true ? join(configDir(), 'profiles', name) : (opts.dir ?? null)
  if (dir !== null && !existsSync(dir)) mkdirSync(dir, { recursive: true })
  const profile: Profile = { name, harness: opts.harness as Harness, config_dir: dir, label: opts.label ?? name, permissions: (opts.permissions as Permissions | undefined) ?? 'default' }
  saveProfiles([...profiles, profile])
  console.log(`Added ${name} (${profile.harness}, ${dir ?? "the CLI's default config dir"}${profile.harness === 'claude' ? `, permissions ${profile.permissions}` : ''}). Log in with: fern login ${name}`)
}

export function removeProfile(name: string) {
  const profiles = loadProfiles()
  if (!profiles.some(p => p.name === name)) throw new Error(`fern: no profile named ${name}`)
  saveProfiles(profiles.filter(p => p.name !== name))
  console.log(`Removed ${name}. Its config dir is left as it was.`)
}
