import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Daemon } from '../daemon'
import { handle } from '../mcp'
import { GARDEN_URL } from '../paths'
import { TASKS } from '../router'
import type { Availability } from '../router'
import { Usage } from '../usage'
import { Workers } from '../workers'

const before = process.env.FERN_HOME
let home: string
let workers: Workers
let available: Availability

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-workers-'))
  process.env.FERN_HOME = home
  available = { claude: [], codex: [], gemini: [] }
  workers = new Workers({ started() {}, session() {}, ended() {} }, { available: async () => available }, name => join(home, name))
})

afterEach(() => {
  workers.stopAll()
  if (before === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = before
  rmSync(home, { recursive: true, force: true })
})

function fake(name: string, ...lines: object[]) {
  writeFileSync(join(home, name), `#!/bin/sh
printf '%s\\n' "$@" > "$FERN_HOME/args"
printf '%s\\n' '${lines.map(line => JSON.stringify(line)).join('\n')}'
`, { mode: 0o755 })
}

async function call(name: string, args = {}) {
  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } as const
  const { result } = await handle(msg, 'r1', null, workers, () => {}, '1') as { result: { isError?: boolean; content: { text: string }[] } }
  const text = result.content[0]!.text
  return result.isError ? text : JSON.parse(text)
}

async function finished(id: string) {
  const end = Date.now() + 2000
  while (workers.status(id).status === 'working' && Date.now() < end) await Bun.sleep(5)
  return workers.status(id)
}

const args = () => readFileSync(join(home, 'args'), 'utf8')

test('worker_start publishes task types and roles_list drops old candidate lists', async () => {
  writeFileSync(join(home, 'roles.json'), JSON.stringify({ roles: [{ name: 'x', purpose: 'p', preamble: 'q', candidates: [] }] }))
  expect(await call('roles_list')).toEqual({ roles: [{ name: 'x', purpose: 'p' }] })
  const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null, null, workers, () => {}, '1') as { result: { tools: { name: string; inputSchema: object }[] } }
  const tools = reply.result.tools
  expect(tools.map(t => t.name)).toEqual(['milestones', 'roles_list', 'worker_start', 'worker_status', 'worker_send', 'worker_stop'])
  expect(tools.find(t => t.name === 'worker_start')!.inputSchema).toMatchObject({ required: ['task', 'prompt'], properties: { task: { enum: TASKS } } })
  expect(await call('worker_start', { prompt: 'hi' })).toContain('task type')
  expect(await call('worker_start', { task: 'quick', size: 'tiny', prompt: 'hi' })).toContain('size')
  available = {}
  expect(await call('worker_start', { task: 'quick', prompt: 'hi' })).toContain('No available route')
})

test('automatic Codex choice reports the model and passes its effort to the worker', async () => {
  fake('codex', { type: 'thread.started', thread_id: 'thread' }, { type: 'item.completed', item: { type: 'agent_message', text: 'answer' } })
  const pick = await call('worker_start', { task: 'quick', prompt: 'Look it up.' })
  expect(pick).toMatchObject({ worker: 'w1', status: 'working', harness: 'codex', model: 'gpt-6-luna', effort: 'low' })
  expect(pick.reason).toContain('fit 5/5')
  expect(await finished(pick.worker)).toMatchObject({ role: 'quick-lookup', status: 'idle', reply: 'answer', session: 'thread' })
  expect(args()).toContain('gpt-6-luna\n-c\nmodel_reasoning_effort="low"')
  expect(args()).toContain('Answer briefly.\n\nLook it up.')
})

test('explicit Claude override keeps the custom role prompt and rejects ineligible models', async () => {
  fake('claude', { type: 'system', subtype: 'init', session_id: 'session' }, { type: 'result', result: 'done' })
  writeFileSync(join(home, 'roles.json'), JSON.stringify({ roles: [{ name: 'custom', purpose: 'p', preamble: 'Custom prompt.', candidates: [] }] }))
  const request = { role: 'custom', task: 'implement_hard', prompt: 'Change it.' }
  expect(await call('worker_start', { ...request, model: 'claude-haiku-5-5' })).toContain('No available route')
  const pick = await call('worker_start', { ...request, model: 'claude-opus-5-5' })
  expect(pick.reason).toContain('User override')
  expect(await finished(pick.worker)).toMatchObject({ harness: 'claude', status: 'idle', session: 'session' })
  expect(args()).toContain('--model\nclaude-opus-5-5\n--effort\nxhigh')
  expect(args()).toContain('--\nCustom prompt.\n\nChange it.')
})

test('Antigravity starts sandboxed and resumes the same conversation without rerouting', async () => {
  fake('agy', { event: 'init', conversation_id: 'chat' }, { event: 'result', result: { status: 'SUCCESS', response: 'done' } })
  const pick = await call('worker_start', { task: 'implement_hard', size: 'large', prompt: 'Change it.' })
  expect(pick).toMatchObject({ harness: 'agy', model: 'gemini-4-neon', effort: 'xhigh' })
  expect(await finished(pick.worker)).toMatchObject({ status: 'idle', reply: 'done', session: 'chat' })
  expect(args()).toContain('--model\ngemini-4-neon\n--effort\nxhigh\n--sandbox')
  available = {}
  fake('agy', { event: 'result', result: { status: 'ERROR', error: 'turn failed' } })
  await call('worker_send', { worker: pick.worker, message: 'Continue.' })
  expect(await finished(pick.worker)).toMatchObject({ status: 'failed', error: 'turn failed' })
  expect(args()).toContain('--conversation\nchat\n-p\nContinue.')
})

test('the daemon returns an MCP error without spawning when every CLI is missing', async () => {
  const daemon = new Daemon({}, ':memory:', new Usage(() => null))
  try {
    const response = await daemon.http(new Request(GARDEN_URL + '/mcp', {
      method: 'POST', headers: { 'X-Fern-Run': 'r1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'worker_start', arguments: { task: 'review', prompt: 'Review it.' },
      } }),
    }))
    const { result } = await response.json() as { result: { isError: boolean; content: { text: string }[] } }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('No available route')
    expect(daemon.store.agents()).toEqual([])
  } finally {
    await daemon.stop()
  }
})
