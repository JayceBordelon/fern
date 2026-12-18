import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import seed from '../roles.default.json'
import { checkProfiles, checkRoles, loadProfiles, loadRoles, rolesPath } from '../config'
import { addProfile, agyIdentity, claudeIdentity, codexIdentity } from '../profiles'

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

test('profiles start empty, default to normal permissions, and reject unknown modes', () => {
  expect(loadProfiles()).toEqual([])
  expect(checkProfiles({ profiles: [{ name: 'work', harness: 'claude', config_dir: null }] })).toEqual([{ name: 'work', harness: 'claude', config_dir: null, label: 'work', permissions: 'default' }])
  expect(() => checkProfiles({ profiles: [{ name: 'w', harness: 'claude', config_dir: null, permissions: 'yolo' }] })).toThrow('permissions must be one of')
  expect(() => checkProfiles({ profiles: [{ name: 'w', harness: 'gemini', config_dir: null }] })).toThrow('harness must be one of claude, codex, agy')
})

test('an agy profile always uses agy\'s default login, since agy has no config dir setting', () => {
  expect(checkProfiles({ profiles: [{ name: 'agy', harness: 'agy', config_dir: null }] })).toEqual([{ name: 'agy', harness: 'agy', config_dir: null, label: 'agy', permissions: 'default' }])
  expect(() => checkProfiles({ profiles: [{ name: 'agy', harness: 'agy', config_dir: '/somewhere' }] })).toThrow('config_dir must be null: agy has no setting for its config dir')
  expect(() => addProfile('g', { harness: 'agy', isolated: true })).toThrow('agy has no setting for its config dir')
  expect(() => addProfile('g', { harness: 'agy', dir: '/somewhere' })).toThrow('agy has no setting for its config dir')
  expect(() => addProfile('g', { harness: 'agy', permissions: 'acceptEdits' })).toThrow('--permissions is for Claude profiles')
})

test('identity comes from status output alone: Claude JSON fields, Codex\'s line without any key', () => {
  expect(claudeIdentity(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@example.com', orgName: 'Example', subscriptionType: 'max' }))).toEqual({ status: 'logged in (claude.ai)', email: 'a@example.com', org: 'Example', plan: 'max' })
  expect(claudeIdentity(JSON.stringify({ loggedIn: false }))).toMatchObject({ status: 'not logged in' })
  expect(codexIdentity('Logged in using ChatGPT\n')).toMatchObject({ status: 'logged in using chatgpt' })
  expect(codexIdentity('Logged in using an API key - sk-proj-***abcd\n')).toEqual({ status: 'logged in (API key)', email: '', org: '', plan: '' })
  expect(codexIdentity('Not logged in\n')).toMatchObject({ status: 'not logged in' })
  expect(agyIdentity(0)).toEqual({ status: 'logged in', email: '', org: '', plan: '' })
  expect(agyIdentity(1)).toMatchObject({ status: 'not logged in' })
  expect(readFileSync(join(import.meta.dir, '..', 'profiles.ts'), 'utf8')).not.toMatch(/credentials\.json|auth\.json|\.claude\.json|security find/)
})
