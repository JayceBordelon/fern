import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import seed from '../roles.default.json'
import { PREF_VERSION, clearPref, loadPref, loadPrefSync, loadRoles, prefPath, savePref } from '../config'

let home: string
const was = process.env.FERN_HOME

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-test-'))
  process.env.FERN_HOME = home
})

afterAll(() => {
  if (was === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = was
  rmSync(home, { recursive: true, force: true })
})

test('roles ship inside Fern without creating a user roles.json file', () => {
  const roles = loadRoles()
  expect(existsSync(join(home, 'roles.json'))).toBe(false)
  expect(roles.map(r => r.name)).toEqual(seed.roles.map(r => r.name))
  for (const name of ['researcher', 'explorer', 'implementer', 'reviewer']) expect(roles.some(r => r.name === name)).toBe(true)
  for (const role of roles) expect(role).not.toHaveProperty('candidates')
  roles[0]!.name = 'mutated'
  expect(loadRoles()[0]!.name).toBe(seed.roles[0]!.name)
})

test('v2 preferences save async, load back, validate and clear cleanly', async () => {
  expect(await loadPref()).toBeNull()
  expect(loadPrefSync()).toBeNull()
  const full = { version: PREF_VERSION, harness: 'claude' as const, model: 'claude-opus-5-5', share_failures: true }
  await savePref(full)
  expect(existsSync(prefPath())).toBe(true)
  expect(await loadPref()).toEqual(full)
  expect(loadPrefSync()).toEqual(full)

  const minimal = { version: PREF_VERSION, harness: null, model: null, share_failures: false }
  await savePref(minimal)
  expect(await loadPref()).toEqual(minimal)

  writeFileSync(prefPath(), JSON.stringify({ version: 1, harness: 'claude', model: 'x', share_failures: false }))
  await expect(loadPref()).rejects.toThrow('version must be 2')
  writeFileSync(prefPath(), JSON.stringify({ version: 2, harness: 'other', model: 'x', share_failures: false }))
  await expect(loadPref()).rejects.toThrow('harness must be one of')
  writeFileSync(prefPath(), JSON.stringify({ version: 2, harness: 'codex', model: '', share_failures: false }))
  await expect(loadPref()).rejects.toThrow('model is missing')
  writeFileSync(prefPath(), JSON.stringify({ version: 2, harness: 'codex', model: null, share_failures: false }))
  await expect(loadPref()).rejects.toThrow('harness and model must both be set or both be null')
  writeFileSync(prefPath(), JSON.stringify({ version: 2, harness: null, model: null, share_failures: 'yes' }))
  await expect(loadPref()).rejects.toThrow('share_failures must be a boolean')
  writeFileSync(prefPath(), JSON.stringify({ version: 2, harness: null, model: null, share_failures: false, extra: 1 }))
  await expect(loadPref()).rejects.toThrow('unknown field extra')

  await clearPref()
  expect(await loadPref()).toBeNull()
})

test('a 1.6 preferences file upgrades once to version 2 with sharing off', async () => {
  writeFileSync(prefPath(), JSON.stringify({ harness: 'claude', model: 'claude-opus-5-5' }))
  const upgraded = { version: PREF_VERSION, harness: 'claude' as const, model: 'claude-opus-5-5', share_failures: false }
  expect(loadPrefSync()).toEqual(upgraded)
  expect(await loadPref()).toEqual(upgraded)
  expect(JSON.parse(readFileSync(prefPath(), 'utf8'))).toEqual(upgraded)
  expect(await loadPref()).toEqual(upgraded)
  await clearPref()
})

test('other preferences without a version still fail loudly', async () => {
  writeFileSync(prefPath(), JSON.stringify({ harness: 'claude', model: 'claude-opus-5-5', extra: 1 }))
  await expect(loadPref()).rejects.toThrow('unknown field extra')
  writeFileSync(prefPath(), JSON.stringify({ harness: 'other', model: 'x' }))
  await expect(loadPref()).rejects.toThrow('harness must be one of')
  writeFileSync(prefPath(), JSON.stringify({ harness: 'codex', model: 'x', share_failures: true }))
  await expect(loadPref()).rejects.toThrow('version must be 2')
  await clearPref()
})
