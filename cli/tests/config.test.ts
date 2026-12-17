import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import seed from '../roles.default.json'
import { checkProfiles, checkRoles, loadProfiles, loadRoles, ordered, rolesPath } from '../config'
import { handle } from '../mcp'
import { Workers } from '../workers'
import { claudeIdentity, codexIdentity } from '../profiles'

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
  for (const role of roles) {
    expect(ordered(role)[0]!.default).toBe(true)
    expect(new Set(role.candidates.map(c => c.provider)).size).toBeGreaterThan(1)
  }
})

test('a person\'s own roles are kept as they wrote them, renamed and added ones too', () => {
  writeFileSync(rolesPath(), JSON.stringify({ roles: [{ name: 'data analyst', purpose: 'Reads the numbers.', preamble: 'You analyse data.', candidates: [{ provider: 'openai', model: 'gpt-6-luna', effort: 'low', when: 'Quick looks.' }] }] }))
  expect(loadRoles().map(r => r.name)).toEqual(['data analyst'])
})

test('the roles schema names what is wrong', () => {
  expect(() => checkRoles({})).toThrow('expected {"roles": [...]}')
  expect(() => checkRoles({ roles: [{ name: 'x', purpose: 'p', preamble: 'q', candidates: [] }] })).toThrow('candidates needs at least one model')
  expect(() => checkRoles({ roles: [{ name: 'x', purpose: 'p', preamble: 'q', candidates: [{ provider: 'acme', model: 'm', effort: 'e', when: 'w' }] }] })).toThrow('provider must be one of anthropic, openai')
  expect(() => checkRoles({ roles: [{ name: 'x', purpose: 'p', preamble: 'q', candidates: [{ provider: 'openai', model: 'm', when: 'w' }] }] })).toThrow('effort is missing')
  const two = { provider: 'openai', model: 'm', effort: 'e', when: 'w', default: true }
  expect(() => checkRoles({ roles: [{ name: 'x', purpose: 'p', preamble: 'q', candidates: [two, two] }] })).toThrow('more than one candidate as default')
})

test('profiles start empty, default to normal permissions, and reject unknown modes', () => {
  expect(loadProfiles()).toEqual([])
  expect(checkProfiles({ profiles: [{ name: 'work', harness: 'claude', config_dir: null }] })).toEqual([{ name: 'work', harness: 'claude', config_dir: null, label: 'work', permissions: 'default' }])
  expect(() => checkProfiles({ profiles: [{ name: 'w', harness: 'claude', config_dir: null, permissions: 'yolo' }] })).toThrow('permissions must be one of')
  expect(() => checkProfiles({ profiles: [{ name: 'w', harness: 'gemini', config_dir: null }] })).toThrow('harness must be one of claude, codex')
})

test('worker_start without a model asks the driver to ask the user, recommended first', () => {
  writeFileSync(rolesPath(), JSON.stringify(seed))
  const workers = new Workers({ started() {}, session() {}, ended() {} })
  const answer = handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worker_start', arguments: { role: 'reviewer', prompt: 'Review it.' } } }, 'r1', null, workers, () => {}, '1.1.0') as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(answer.result.isError).toBe(true)
  const text = answer.result.content[0]!.text
  expect(text).toContain('Ask the user which model to use')
  expect(text).toMatch(/1\. gpt-6\.3-astra .* recommended/)
  const unknown = handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'worker_start', arguments: { role: 'reviewer', model: 'not-a-candidate', prompt: 'x' } } }, 'r1', null, workers, () => {}, '1.1.0') as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(unknown.result.content[0]!.text).toContain('is not a candidate')
})

test('roles_list gives every role with its candidates and the ask-first rule', () => {
  const workers = new Workers({ started() {}, session() {}, ended() {} })
  const answer = handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'roles_list', arguments: {} } }, null, null, workers, () => {}, '1.1.0') as { result: { content: Array<{ text: string }> } }
  const body = JSON.parse(answer.result.content[0]!.text)
  expect(body.ask_first).toContain('ask the user which model')
  expect(body.roles[0].candidates[0].recommended).toBe(true)
  const tools = handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, null, null, workers, () => {}, '1.1.0') as { result: { tools: Array<{ name: string; description: string }> } }
  expect(tools.result.tools.map(t => t.name)).toEqual(['milestones', 'roles_list', 'worker_start', 'worker_status', 'worker_send', 'worker_stop'])
  expect(tools.result.tools.find(t => t.name === 'worker_start')!.description).toContain('AskUserQuestion')
})

test('identity comes from status output alone: Claude JSON fields, Codex\'s line without any key', () => {
  expect(claudeIdentity(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@example.com', orgName: 'Example', subscriptionType: 'max' }))).toEqual({ status: 'logged in (claude.ai)', email: 'a@example.com', org: 'Example', plan: 'max' })
  expect(claudeIdentity(JSON.stringify({ loggedIn: false }))).toMatchObject({ status: 'not logged in' })
  expect(codexIdentity('Logged in using ChatGPT\n')).toMatchObject({ status: 'logged in using chatgpt' })
  expect(codexIdentity('Logged in using an API key - sk-proj-***abcd\n')).toEqual({ status: 'logged in (API key)', email: '', org: '', plan: '' })
  expect(codexIdentity('Not logged in\n')).toMatchObject({ status: 'not logged in' })
  expect(readFileSync(join(import.meta.dir, '..', 'profiles.ts'), 'utf8')).not.toMatch(/credentials\.json|auth\.json|\.claude\.json|security find/)
})
