import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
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
let daemon: Daemon
let available: Availability
let restore: () => void

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-workers-'))
  process.env.FERN_HOME = home
  available = { claude: [], codex: [], gemini: [] }
  workers = new Workers({ started() {}, session() {}, ended() {} }, { available: async () => available }, name => join(home, name))
  const which = spyOn(Bun, 'which').mockImplementation(name => join(home, name))
  restore = () => which.mockRestore()
  const usage = new Usage(() => null)
  usage.available = async () => available
  daemon = new Daemon({}, ':memory:', usage)
})

afterEach(async () => {
  workers.stopAll()
  await daemon.stop()
  restore()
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
  while (workers.status('r1', id).status === 'working' && Date.now() < end) await Bun.sleep(5)
  return workers.status('r1', id)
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

test('an Antigravity turn that ends with no reply fails and names what headless mode denied', async () => {
  // What agy 1.6.0 printed when the sandbox denied a shell command: success, exit 0 and an empty response.
  fake('agy', { event: 'init', conversation_id: 'chat' }, { event: 'result', result: { conversation_id: 'chat', status: 'SUCCESS', response: '', duration_seconds: 5.7, num_turns: 1, denied_actions: [{ action: 'command', display_name: 'Bash' }] } })
  const pick = await call('worker_start', { task: 'explore', prompt: 'List the files.' })
  expect(pick.harness).toBe('agy')
  expect(await finished(pick.worker)).toMatchObject({ status: 'failed', reply: null, error: 'agy denied Bash in headless mode and returned no reply' })
  fake('agy', { event: 'result', result: { conversation_id: 'chat', status: 'SUCCESS', response: 'part', finished_reason: 'print_timeout' } })
  await call('worker_send', { worker: pick.worker, message: 'Continue.' })
  expect(await finished(pick.worker)).toMatchObject({ status: 'failed', reply: 'part', error: 'agy turn ended early (print_timeout)' })
})

test('an Antigravity worker sends its telemetry to the garden', async () => {
  writeFileSync(join(home, 'agy'), `#!/bin/sh
env | grep ANTIGRAVITY_OTEL | sort > "$FERN_HOME/env"
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
`, { mode: 0o755 })
  const pick = await call('worker_start', { task: 'explore', prompt: 'Look.' })
  expect(pick.harness).toBe('agy')
  expect(await finished(pick.worker)).toMatchObject({ status: 'idle', reply: 'ok' })
  expect(readFileSync(join(home, 'env'), 'utf8').trim().split('\n')).toEqual([
    'ANTIGRAVITY_OTEL_ENABLED=true',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
    'ANTIGRAVITY_OTEL_LOGS_EXPORTER=otlp',
    'ANTIGRAVITY_OTEL_TRACES_EXPORTER=none',
  ])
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

function script(name: string, body: string) {
  writeFileSync(join(home, name), `#!${process.execPath}\n${body}`, { mode: 0o755 })
}

function scripted() {
  script('codex', `
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }))
    if (process.argv.at(-1) === 'wait') await Bun.sleep(60000)
    const text = process.argv.includes('resume') ? 'second' : 'first'
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  `)
  script('claude', `
    console.log(JSON.stringify({ type: 'result', is_error: true, result: 'task failed' }))
  `)
  script('agy', `
    const response = process.argv.includes('--conversation') ? 'second' : 'first'
    console.log(JSON.stringify({ event: 'init', conversation_id: 'chat' }))
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'chat', status: 'SUCCESS', response } }))
  `)
}

function stream(run: string, agent?: string) {
  const headers = { 'x-fern-run': run, ...(agent ? { 'x-fern-agent': agent } : {}) }
  return daemon.http(new Request(GARDEN_URL + '/workers', { headers }))
}

async function drive(run: string, name: string, args: object, agent?: string) {
  const headers = { 'x-fern-run': run, ...(agent ? { 'x-fern-agent': agent } : {}) }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const res = await daemon.http(new Request(GARDEN_URL + '/mcp', { method: 'POST', headers, body }))
  const { result } = await res.json() as { result: { isError?: boolean; content: [{ text: string }] } }
  if (result.isError) throw new Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}

const task = { task: 'quick', prompt: 'work' }

async function listen(run: string) {
  const res = await stream(run)
  const reader = res.body!.getReader()
  const read = async () => (await reader.read()).value!.toString()
  expect(await read()).toBe('\n')
  return async () => JSON.parse(await read())
}

const ends = () => daemon.store.eventsAfter(0).filter(e => e.kind === 'agent_end')

test('each finish goes only to its run, including a failure and a second turn', async () => {
  scripted()
  const a = await listen('a')
  const b = await listen('b')
  expect(await (await daemon.http(new Request(GARDEN_URL + '/health'))).json()).toMatchObject({ viewers: 0 })
  const { worker } = await drive('a', 'worker_start', task)
  expect(await a()).toEqual({ worker, status: 'idle', reply: 'first', error: null })
  for (const tool of ['worker_status', 'worker_send', 'worker_stop']) {
    await expect(drive('b', tool, { worker, message: 'wrong run' })).rejects.toThrow('in this run')
  }
  const failed = await drive('b', 'worker_start', { ...task, model: 'claude-haiku-5-5' })
  expect(await b()).toMatchObject({ worker: failed.worker, status: 'failed', error: 'task failed' })
  await drive('a', 'worker_send', { worker, message: 'again' })
  expect(await a()).toEqual({ worker, status: 'idle', reply: 'second', error: null })
  expect(JSON.stringify(daemon.store.export('a'))).not.toContain('"second"')
  expect(JSON.stringify(daemon.store.export('b'))).not.toContain('task failed')
})

test('a routed Antigravity worker notifies once per turn, including after worker_send', async () => {
  scripted()
  const next = await listen('a')
  const pick = await drive('a', 'worker_start', { task: 'implement_hard', size: 'large', prompt: 'work' })
  expect(pick).toMatchObject({ harness: 'agy', model: 'gemini-4-neon' })
  expect(await next()).toEqual({ worker: pick.worker, status: 'idle', reply: 'first', error: null })
  await drive('a', 'worker_send', { worker: pick.worker, message: 'again' })
  expect(await next()).toEqual({ worker: pick.worker, status: 'idle', reply: 'second', error: null })
  expect(ends()).toHaveLength(2)
})

test('a stop reports once and the killed process cannot finish a new turn', async () => {
  scripted()
  const next = await listen('a')
  const { worker } = await drive('a', 'worker_start', task)
  expect(await next()).toMatchObject({ worker, status: 'idle' })
  await drive('a', 'worker_send', { worker, message: 'wait' })
  await drive('a', 'worker_stop', { worker })
  expect(await next()).toEqual({ worker, status: 'stopped', reply: null, error: null })
  await expect(drive('a', 'worker_stop', { worker })).rejects.toThrow('already stopped')
  await drive('a', 'worker_send', { worker, message: 'resume' })
  expect(await next()).toEqual({ worker, status: 'idle', reply: 'second', error: null })
  expect(ends()).toHaveLength(3)
})

test('only one driver can listen, disconnect releases it and nested results stay out', async () => {
  scripted()
  expect((await stream('')).status).toBe(400)
  expect((await stream('a', 'w1')).status).toBe(400)
  const first = await stream('a')
  expect((await stream('a')).status).toBe(409)
  await first.body!.cancel()
  const next = await listen('a')
  const child = await drive('a', 'worker_start', task, 'w1')
  await drive('a', 'worker_stop', { worker: child.worker })
  const own = await drive('a', 'worker_start', task)
  expect(await next()).toMatchObject({ worker: own.worker, status: 'idle' })
})
