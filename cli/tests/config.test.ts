import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import seed from '../roles.default.json'
import { checkRoles, clearPref, loadPref, loadRoles, prefPath, rolesPath, savePref } from '../config'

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

test('a first read seeds roles.json from the shipped defaults, which pass their own schema', () => {
  expect(existsSync(rolesPath())).toBe(false)
  const roles = loadRoles()
  expect(existsSync(rolesPath())).toBe(true)
  expect(roles.map(r => r.name)).toEqual(seed.roles.map(r => r.name))
  for (const name of ['researcher', 'explorer', 'implementer', 'reviewer']) expect(roles.some(r => r.name === name)).toBe(true)
  for (const role of roles) expect(role).not.toHaveProperty('candidates')
})

test('a person\'s own roles are kept as they wrote them, renamed and added ones too', () => {
  writeFileSync(rolesPath(), JSON.stringify({ roles: [{ name: 'data analyst', purpose: 'Reads the numbers.', preamble: 'You analyse data.', candidates: [{ provider: 'openai', model: 'gpt-6-luna', effort: 'low', when: 'Quick looks.' }] }] }))
  expect(loadRoles().map(r => r.name)).toEqual(['data analyst'])
})

test('the roles schema names what is wrong', () => {
  expect(() => checkRoles({})).toThrow('expected {"roles": [...]}')
  expect(() => checkRoles({ roles: [{ name: 'x', purpose: 'p' }] })).toThrow('preamble must be a string')
  const role = { name: 'x', purpose: 'p', preamble: 'q' }
  expect(() => checkRoles({ roles: [role, role] })).toThrow('two roles are named x')
})

test('preferences save async, load back, validate and clear cleanly', async () => {
  expect(await loadPref()).toBeNull()
  await savePref({ harness: 'claude', model: 'claude-opus-5-5' })
  expect(existsSync(prefPath())).toBe(true)
  expect(await loadPref()).toEqual({ harness: 'claude', model: 'claude-opus-5-5' })
  writeFileSync(prefPath(), JSON.stringify({ harness: 'other', model: 'x' }))
  await expect(loadPref()).rejects.toThrow('harness must be one of')
  writeFileSync(prefPath(), JSON.stringify({ harness: 'codex', model: '' }))
  await expect(loadPref()).rejects.toThrow('model is missing')
  await clearPref()
  expect(await loadPref()).toBeNull()
})
