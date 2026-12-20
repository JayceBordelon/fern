import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Daemon } from '../daemon'
import { normalizeRemote } from '../git'
import { gzipOutput, toRouterFailure } from '../failures'
import type { FailureRecord } from '../failures'
import { handle } from '../mcp'
import { decode } from '../otlp'
import { allowlist } from '../ingest'
import { GARDEN_URL } from '../paths'
import { route, TASKS } from '../router'
import type { Availability, Failure as RouterFailure } from '../router'
import { Usage } from '../usage'
import { Workers } from '../workers'
import { logsProto } from './otlp'

const before = process.env.FERN_HOME
let home: string
let workers: Workers
let daemon: Daemon
let available: Availability
let captured: FailureRecord[]
let routerFailures: RouterFailure[]
let restore: () => void

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-workers-'))
  process.env.FERN_HOME = home
  available = { claude: [], codex: [], gemini: [] }
  captured = []
  routerFailures = []
  workers = new Workers({
    started() {},
    session() {},
    ended() {},
    failures: () => routerFailures,
    sharingUser: () => 'u1',
    noteFailure: f => routerFailures.push(f),
    failed: rec => { captured.push(rec); return true },
  }, { available: async () => available }, name => join(home, name))
  const which = spyOn(Bun, 'which').mockImplementation(name => join(home, name))
  restore = () => which.mockRestore()
  const usage = new Usage(() => null)
  usage.available = async () => available
  daemon = new Daemon({}, ':memory:', usage)
})

afterEach(async () => {
  await workers.stopAll()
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
  const { result } = await handle(msg, 'r1', null, { workers }, () => {}, '1') as { result: { isError?: boolean; content: { text: string }[] } }
  const text = result.content[0]!.text
  return result.isError ? text : JSON.parse(text)
}

async function finished(id: string) {
  const end = Date.now() + 2000
  while (workers.status('r1', id).status === 'working' && Date.now() < end) await Bun.sleep(5)
  await workers.flushCaptures()
  return workers.status('r1', id)
}

const args = () => readFileSync(join(home, 'args'), 'utf8')
const gunzip = (b64: string) => gunzipSync(Buffer.from(b64, 'base64')).toString('utf8')

function gitSync(cwd: string, ...cmd: string[]) {
  const out = Bun.spawnSync(['git', ...cmd], { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (out.exitCode !== 0) throw new Error(`git ${cmd.join(' ')} failed: ${out.stderr.toString()}`)
  return out.stdout.toString().trim()
}

function makeRepo(name = 'repo') {
  const dir = join(home, name)
  gitSync(home, 'init', dir)
  gitSync(dir, 'config', 'user.name', 'Test')
  gitSync(dir, 'config', 'user.email', 'test@example.com')
  gitSync(dir, 'remote', 'add', 'origin', 'git@github.com:example/demo.git')
  writeFileSync(join(dir, 'file.txt'), 'line 1\n')
  gitSync(dir, 'add', 'file.txt')
  gitSync(dir, 'commit', '-m', 'init')
  return { dir, sha: gitSync(dir, 'rev-parse', 'HEAD') }
}

test('worker_start publishes task types, roles_list ships defaults and only drivers see reporting and advice', async () => {
  const roles = await call('roles_list')
  expect(roles.roles.map((r: { name: string }) => r.name)).toContain('reviewer')
  expect(existsSync(join(home, 'roles.json'))).toBe(false)

  const anon = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null, null, daemon, () => {}, '1') as { result: { tools: { name: string; inputSchema: object }[] } }
  expect(anon.result.tools.map(t => t.name)).toEqual(['milestones', 'roles_list', 'worker_start', 'worker_status', 'worker_send', 'worker_stop'])

  const driver = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'r1', null, daemon, () => {}, '1') as { result: { tools: { name: string; description: string; inputSchema: object }[] } }
  expect(driver.result.tools.map(t => t.name)).toEqual(['milestones', 'roles_list', 'worker_start', 'worker_status', 'worker_send', 'worker_stop', 'report_failure', 'routing_guide'])
  expect(driver.result.tools.find(t => t.name === 'report_failure')!.description).toContain('orchestrator')
  expect(driver.result.tools.find(t => t.name === 'worker_start')!.inputSchema).toMatchObject({ required: ['task', 'title', 'prompt'], properties: { task: { enum: TASKS }, title: { type: 'string' } } })
  expect(driver.result.tools.find(t => t.name === 'milestones')!.inputSchema).toMatchObject({ required: ['done', 'total', 'label'], properties: { title: { type: 'string' } } })

  expect(await call('worker_start', { task: 'quick', prompt: 'hi' })).toContain('title')
  expect(await call('worker_start', { title: 'Quick lookup', prompt: 'hi' })).toContain('task type')
  expect(await call('worker_start', { task: 'quick', title: 'Quick lookup', size: 'tiny', prompt: 'hi' })).toContain('size')
  available = {}
  expect(await call('worker_start', { task: 'quick', title: 'Quick lookup', prompt: 'hi' })).toContain('No available route')
})

test('automatic Codex choice reports the model, stores title and requires milestones', async () => {
  available = { codex: [] }
  fake('codex', { type: 'thread.started', thread_id: 'thread' }, { type: 'item.completed', item: { type: 'agent_message', text: 'answer' } })
  const pick = await call('worker_start', { task: 'quick', title: 'CLI picker and fern pref', prompt: 'Look it up.', cwd: home })
  expect(pick).toMatchObject({ worker: 'w1', status: 'working', harness: 'codex', model: 'gpt-6-luna', effort: 'low' })
  expect(pick.reason).toContain('cheapest without a recent failure')
  const st = await finished(pick.worker)
  expect(st).toMatchObject({ title: 'CLI picker and fern pref', role: 'quick-lookup', status: 'idle', reply: 'answer', session: 'thread' })
  expect(st).not.toHaveProperty('review')
  expect(args()).toContain('gpt-6-luna\n-c\nmodel_reasoning_effort="low"')
  expect(args()).not.toContain('developer_instructions=')
  expect(args()).toContain('Answer briefly.\n\nLook it up.')
  expect(args()).toContain('use the garden MCP tool "commit"')
  expect(args()).toContain('Progress milestones (required):')
  expect(args()).toContain('plan 3 to 7 short milestones')
  expect(args()).toContain('done 0')
  expect(args()).toContain('the moment you reach it')
})

test('explicit Claude override uses the shipped role prompt and rejects ineligible models', async () => {
  fake('claude', { type: 'system', subtype: 'init', session_id: 'session' }, { type: 'result', result: 'done' })
  const request = { role: 'reviewer', task: 'implement_hard', title: 'Refine worker titles', prompt: 'Change it.', cwd: home }
  expect(await call('worker_start', { ...request, model: 'gemini-4-argon' })).toContain('No available route')
  const pick = await call('worker_start', { ...request, model: 'claude-opus-5-5' })
  expect(pick.reason).toContain('User override')
  expect(await finished(pick.worker)).toMatchObject({ title: 'Refine worker titles', harness: 'claude', status: 'idle', session: 'session' })
  expect(args()).toContain('--model\nclaude-opus-5-5\n--effort\nxhigh')
  expect(args()).toContain('--permission-mode\nacceptEdits\n--permission-prompts\nnone\n--setting-sources\nproject,local')
  expect(args()).toContain('--strict-mcp-config\n--allowedTools\nEdit,Write,NotebookEdit,mcp__garden__*\n--mcp-config')
  const argv = args().split('\n')
  expect(argv).toContain('--settings')
  expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!)).toEqual({ sandbox: {
    enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
  } })
  expect(args()).not.toContain('--append-system-prompt')
  expect(args()).toContain('You are a reviewer.')
  expect(args()).toContain('Progress milestones (required):')

  const full = await call('worker_start', { ...request, model: 'claude-opus-5-5', full_access: true })
  expect(await finished(full.worker)).toMatchObject({ status: 'idle' })
  expect(args()).toContain('--dangerously-skip-permissions\n--mcp-config')
  expect(args()).not.toMatch(/--setting-sources|--settings|--strict-mcp-config|--allowedTools/)
})

test('Antigravity workers receive garden MCP via --add-dir with agent id, milestones note, clean up and resume', async () => {
  writeFileSync(join(home, 'agy'), `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
fs.writeFileSync(path.join(process.env.FERN_HOME, 'args'), process.argv.slice(2).join('\\n'))
const idx = process.argv.indexOf('--add-dir')
if (idx !== -1) {
  const dir = process.argv[idx + 1]
  fs.writeFileSync(path.join(process.env.FERN_HOME, 'mcp-dir'), dir)
  fs.copyFileSync(path.join(dir, '.agents', 'mcp_config.json'), path.join(process.env.FERN_HOME, 'mcp.json'))
}
if (process.argv.includes('--conversation')) {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'chat', status: 'ERROR', error: 'turn failed' } }))
} else {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'chat' }))
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'chat', status: 'SUCCESS', response: 'done' } }))
}
`, { mode: 0o755 })

  const pick = await call('worker_start', { task: 'implement_hard', size: 'large', model: 'gemini-4-hydrogen', title: 'Refactor daemon stream', prompt: 'Change it.', cwd: home })
  expect(pick).toMatchObject({ harness: 'agy', model: 'gemini-4-hydrogen', effort: 'xhigh' })
  expect(await finished(pick.worker)).toMatchObject({ title: 'Refactor daemon stream', status: 'idle', reply: 'done', session: 'chat' })
  const mcpDir = readFileSync(join(home, 'mcp-dir'), 'utf8')
  const { garden } = JSON.parse(readFileSync(join(home, 'mcp.json'), 'utf8')).mcpServers
  expect(garden.args.slice(-5)).toEqual(['mcp', '--run', 'r1', '--agent', 'w1'])
  expect(existsSync(mcpDir)).toBe(false)
  expect(args()).toContain(`--no-server\n--add-dir\n${mcpDir}\n--output-format\nstream-json\n--model\ngemini-4-hydrogen\n--effort\nxhigh\n--dangerously-skip-permissions`)
  expect(args()).toContain('Progress milestones (required):')

  available = {}
  await call('worker_send', { worker: pick.worker, message: 'Continue.' })
  expect(await finished(pick.worker)).toMatchObject({ status: 'failed', error: 'turn failed' })
  expect(args()).toContain('--conversation\nchat\n-p\nContinue.')
  const resumed = readFileSync(join(home, 'mcp-dir'), 'utf8')
  expect(resumed).not.toBe(mcpDir)
  expect(existsSync(resumed)).toBe(false)
  expect(JSON.parse(readFileSync(join(home, 'mcp.json'), 'utf8')).mcpServers.garden).toEqual(garden)
})

test('Codex workers keep workspace access on start and resume without writable Git paths', async () => {
  const { dir } = makeRepo('main-repo')
  const wt = join(home, 'wt')
  gitSync(dir, 'worktree', 'add', '-q', wt, '-b', 'wt-branch')

  available = { codex: [] }
  fake('codex', { type: 'thread.started', thread_id: 't-wt' }, { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } })
  const pick = await call('worker_start', { task: 'implement', title: 'Commit in worktree', prompt: 'Edit and commit.', cwd: wt })
  expect(await finished(pick.worker)).toMatchObject({ status: 'idle' })
  const isolation = '--ignore-user-config\n--disable\napps\n--disable\nplugins'
  expect(args()).toContain(isolation)
  expect(args()).toContain('mcp_servers.garden.default_tools_approval_mode="approve"')
  expect(args()).not.toMatch(/writable_roots|--add-dir/)

  await call('worker_send', { worker: pick.worker, message: 'Commit the rest.' })
  expect(await finished(pick.worker)).toMatchObject({ status: 'idle' })
  expect(args()).toContain('resume')
  expect(args()).toContain('sandbox_mode="workspace-write"')
  expect(args()).toContain(isolation)
  expect(args()).not.toMatch(/writable_roots|--add-dir/)

  const mainPick = await call('worker_start', { task: 'implement', title: 'Main checkout', prompt: 'Work.', cwd: dir })
  expect(await finished(mainPick.worker)).toMatchObject({ status: 'idle' })
  expect(args()).not.toContain('writable_roots')

  const fullPick = await call('worker_start', { task: 'implement', title: 'Full access', prompt: 'Work.', cwd: wt, full_access: true })
  expect(await finished(fullPick.worker)).toMatchObject({ status: 'idle' })
  expect(args()).toContain(isolation)
  expect(args()).not.toContain('writable_roots')
})

test('the daemon returns an MCP error without spawning when every CLI is missing', async () => {
  const daemon = new Daemon({}, ':memory:', new Usage(() => null))
  try {
    const response = await daemon.http(new Request(GARDEN_URL + '/mcp', {
      method: 'POST', headers: { 'X-Fern-Run': 'r1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'worker_start', arguments: { task: 'review', title: 'Review parser bounds', prompt: 'Review it.' },
      } }),
    }))
    const { result } = await response.json() as { result: { isError: boolean; content: { text: string }[] } }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('No available route')
    expect(await daemon.store.agents()).toEqual([])
  } finally {
    await daemon.stop()
  }
})

function script(name: string, body: string) {
  writeFileSync(join(home, name), `#!${process.execPath}\n${body}`, { mode: 0o755 })
}

function scripted() {
  available = { claude: [{ plan: 'Claude', window: '5h', used: 99, resets_at: null }], codex: [], gemini: [] }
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

async function drive(run: string, name: string, args: object, agent?: string) {
  const headers = { 'x-fern-run': run, ...(agent ? { 'x-fern-agent': agent } : {}) }
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const res = await daemon.http(new Request(GARDEN_URL + '/mcp', { method: 'POST', headers, body }))
  const { result } = await res.json() as { result: { isError?: boolean; content: [{ text: string }] } }
  if (result.isError) throw new Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}

test('routing_guide only answers a driver and leaves workers untouched', async () => {
  await expect(drive('', 'routing_guide', {})).rejects.toThrow('No run')
  await expect(drive('r1', 'routing_guide', {}, 'w1')).rejects.toThrow('Only the main driver')
  await expect(drive('r1', 'routing_guide', { task: 'quick' })).rejects.toThrow('no arguments')
  const guide = await drive('r1', 'routing_guide', {})
  expect(guide.rows).toContainEqual(expect.objectContaining({ domain: 'PR review', first: 'gemini-4-neon' }))
  expect(daemon.workers.list()).toHaveLength(0)
})

const task = { task: 'quick', title: 'Quick check', prompt: 'work' }

// The driver checks on a worker with worker_status until its turn is over.
async function settled(run: string, worker: string) {
  for (;;) {
    const { status, reply, error } = await drive(run, 'worker_status', { worker })
    if (status !== 'working') return { worker, status, reply, error }
    await Bun.sleep(5)
  }
}

const ends = async () => (await daemon.store.eventsAfter(0)).filter(e => e.kind === 'agent_end')

test('each worker answers only its run, including a failure and a second turn', async () => {
  scripted()
  const { worker } = await drive('a', 'worker_start', { ...task, cwd: home })
  expect(await settled('a', worker)).toEqual({ worker, status: 'idle', reply: 'first', error: null })
  for (const tool of ['worker_status', 'worker_send', 'worker_stop']) {
    await expect(drive('b', tool, { worker, message: 'wrong run' })).rejects.toThrow('in this run')
  }
  const failed = await drive('b', 'worker_start', { ...task, model: 'claude-haiku-5-5', cwd: home })
  expect(await settled('b', failed.worker)).toMatchObject({ status: 'failed', error: 'task failed' })
  await drive('a', 'worker_send', { worker, message: 'again' })
  expect(await settled('a', worker)).toEqual({ worker, status: 'idle', reply: 'second', error: null })
  const logged = JSON.stringify([await daemon.store.runs(), await daemon.store.agents(), await daemon.store.eventsAfter(0)])
  expect(logged).not.toContain('"second"')
  expect(logged).not.toContain('task failed')
})

test('a routed Antigravity worker ends once per turn, including after worker_send', async () => {
  scripted()
  available = { gemini: [] }
  const pick = await drive('a', 'worker_start', { task: 'implement_hard', size: 'large', title: 'Long task', prompt: 'work', cwd: home })
  expect(pick).toMatchObject({ harness: 'agy', model: 'gemini-4-hydrogen' })
  expect(await settled('a', pick.worker)).toEqual({ worker: pick.worker, status: 'idle', reply: 'first', error: null })
  await drive('a', 'worker_send', { worker: pick.worker, message: 'again' })
  expect(await settled('a', pick.worker)).toEqual({ worker: pick.worker, status: 'idle', reply: 'second', error: null })
  expect(await ends()).toHaveLength(2)
})

test('a rejected upload queue write leaves the follow-up and local routing intact', async () => {
  scripted()
  spyOn(daemon.syncer, 'sharingUser').mockReturnValue('u1')
  spyOn(daemon.syncer, 'queueFailure').mockRejectedValue(new Error('disk full'))
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const { worker } = await drive('a', 'worker_start', { ...task, cwd: home })
    await settled('a', worker)
    await drive('a', 'worker_send', { worker, message: 'again' })
    expect(await settled('a', worker)).toMatchObject({ status: 'idle', reply: 'second' })
    expect((await daemon.syncer.counts()).workers).toEqual({ 'gpt-6-luna': 1 })
    expect(log).toHaveBeenCalledTimes(1)
  } finally {
    log.mockRestore()
  }
})

test('a stopped worker stays stopped and the killed process cannot finish a new turn', async () => {
  scripted()
  const { worker } = await drive('a', 'worker_start', { ...task, cwd: home })
  expect(await settled('a', worker)).toMatchObject({ status: 'idle' })
  await drive('a', 'worker_send', { worker, message: 'wait' })
  await drive('a', 'worker_stop', { worker })
  expect(await settled('a', worker)).toEqual({ worker, status: 'stopped', reply: null, error: null })
  await expect(drive('a', 'worker_stop', { worker })).rejects.toThrow('already stopped')
  await drive('a', 'worker_send', { worker, message: 'resume' })
  expect(await settled('a', worker)).toEqual({ worker, status: 'idle', reply: 'second', error: null })
  expect(await ends()).toHaveLength(3)
})

test('milestones tool updates the worker title in store, status and live viewer stream without duplicating title on milestone', async () => {
  scripted()
  const seen: unknown[] = []
  const stop = daemon.subscribe(msg => seen.push(msg))
  try {
    const { worker } = await drive('a', 'worker_start', { task: 'quick', title: 'Initial task', prompt: 'work', cwd: home })
    expect(await settled('a', worker)).toMatchObject({ status: 'idle' })
    const res = await daemon.http(new Request(GARDEN_URL + '/mcp', {
      method: 'POST',
      headers: { 'x-fern-run': 'a', 'x-fern-agent': worker },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'milestones', arguments: { done: 1, total: 3, label: 'Run checks', title: 'Refined task title' },
      } }),
    }))
    const { result } = await res.json() as { result: { isError?: boolean; content: [{ text: string }] } }
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toBe(`${worker}: 1/3`)
    expect((await daemon.store.agents()).find(one => one.agent_id === worker)?.title).toBe('Refined task title')
    expect(await drive('a', 'worker_status', { worker })).toMatchObject({ worker, title: 'Refined task title' })
    expect(seen).toContainEqual({ milestone: { run_id: 'a', agent_id: worker, done: 1, total: 3, label: 'Run checks' } })
    expect(seen).toContainEqual({ agent: expect.objectContaining({ agent_id: worker, title: 'Refined task title' }) })
  } finally {
    stop()
  }
})

test('failure capture: follow_up, retry, worker_failed and stopped each produce one failure and step up routing', async () => {
  available = { claude: [], codex: [], gemini: [] }
  script('claude', `
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs1' }))
    if (process.argv.at(-1).includes('BOOM')) {
      console.log(JSON.stringify({ type: 'result', is_error: true, result: 'compile error' }))
    } else if (process.argv.at(-1).includes('HOLD')) {
      await Bun.sleep(60000)
    } else {
      console.log(JSON.stringify({ type: 'result', result: 'haiku answer' }))
    }
  `)
  script('codex', `
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'ct1' }))
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'luna answer' } }))
  `)

  // 1. follow_up on idle worker
  const first = await call('worker_start', { task: 'quick', title: 'Check config', prompt: 'Read config.', cwd: home })
  expect(first.model).toBe('claude-haiku-5-5')
  await finished(first.worker)
  expect(captured).toHaveLength(0)
  workers.retitle('r1', first.worker, 'Read the configuration')
  await call('worker_send', { worker: first.worker, message: 'You missed the default port.' })
  await finished(first.worker)
  expect(captured).toHaveLength(1)
  expect(captured[0]).toMatchObject({
    detected_by: 'follow_up', blame: 'worker', kind: 'incomplete',
    explanation: 'You missed the default port.', harness: 'claude', model: 'claude-haiku-5-5', task: 'Read the configuration', task_type: 'quick',
  })
  expect(gunzip(captured[0]!.prompt!)).toBe('Read config.')
  expect(gunzip(captured[0]!.output!)).toContain('haiku answer')

  // 2. retry after follow_up routes one step up (gpt-6-luna) and records retry for turn 2
  const second = await call('worker_start', { task: 'quick', title: 'Check config', prompt: 'Read config.', cwd: home })
  expect(second.model).toBe('gpt-6-luna')
  expect(second.reason).toContain('skipped claude-haiku-5-5')
  await finished(second.worker)
  expect(captured).toHaveLength(2)
  expect(captured[1]).toMatchObject({ detected_by: 'retry', blame: 'worker', model: 'claude-haiku-5-5' })

  // 3. worker_failed on failed worker
  routerFailures.length = 0
  captured.length = 0
  const boom = await call('worker_start', { task: 'quick', title: 'Fail fast', prompt: 'BOOM', cwd: home })
  await finished(boom.worker)
  expect(captured).toHaveLength(1)
  expect(captured[0]).toMatchObject({ detected_by: 'worker_failed', blame: 'worker', explanation: 'compile error', model: 'claude-haiku-5-5' })

  // 4. worker_failed on stopped worker
  routerFailures.length = 0
  captured.length = 0
  const hold = await call('worker_start', { task: 'quick', title: 'Hang forever', prompt: 'HOLD', cwd: home })
  await call('worker_stop', { worker: hold.worker })
  await workers.flushCaptures()
  expect(captured).toHaveLength(1)
  expect(captured[0]).toMatchObject({ detected_by: 'worker_failed', blame: 'worker', explanation: 'worker stopped', model: 'claude-haiku-5-5' })
})

test('retry with a rewritten brief to the same model records an orchestrator failure using driver telemetry', async () => {
  const driverRecords = decode(logsProto(
    { 'service.name': 'claude-code', 'service.version': '2.1.352', 'fern.run': 'r1' },
    [{
      'event.name': 'api_request', 'session.id': 's1', model: 'claude-opus-5-5', effort: 'high',
      query_source: 'repl_main_thread', input_tokens: 100, output_tokens: 20, context_window_size: 200_000,
    }],
  ), '', allowlist())
  await daemon.take(driverRecords.flatMap(rec => daemon.ingest.record(rec, Date.now())))

  spyOn(daemon.syncer, 'sharingUser').mockReturnValue('u1')
  const seen: FailureRecord[] = []
  spyOn(daemon.syncer, 'queueFailure').mockImplementation(async rec => {
    seen.push(rec)
    return true
  })

  available = { claude: [], codex: [] }
  fake('claude', { type: 'system', subtype: 'init', session_id: 's-w1' }, { type: 'result', result: 'partial' })
  const first = await drive('r1', 'worker_start', { task: 'quick', title: 'Explain auth', prompt: 'Explain auth.', cwd: home })
  expect(first.model).toBe('claude-haiku-5-5')
  await settled('r1', first.worker)

  const tool = decode(logsProto({ 'service.name': 'claude-code', 'fern.run': 'r1' }, [{
    'event.name': 'tool_result', 'session.id': 's-w1', tool_name: 'Read', success: false,
    error_code: 'timeout', duration_ms: 530,
  }]), '', allowlist())[0]!
  await daemon.take(daemon.ingest.record(tool, Date.now()))
  await daemon.take(daemon.ingest.record(tool, Date.now()))

  // Retry with a rewritten brief goes to the same model -> blame orchestrator, carries driver's harness/model/effort.
  const retry = await drive('r1', 'worker_start', { task: 'quick', title: 'Explain auth', prompt: 'Explain PKCE auth in cli/account.ts.', cwd: home })
  expect(retry.model).toBe('claude-haiku-5-5')
  await settled('r1', retry.worker)
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({
    detected_by: 'retry',
    blame: 'orchestrator',
    harness: 'claude',
    harness_version: '2.1.352',
    model: 'claude-opus-5-5',
    effort: 'high',
    task: 'Explain auth', task_type: 'quick',
  })
  expect(gunzip(seen[0]!.prompt!)).toBe('Explain auth.')
  expect(seen[0]!.doing.filter(step => step.kind === 'tool')).toEqual([
    expect.objectContaining({ tool: 'Read', duration_ms: 530, error_code: 'timeout', outcome: 'failed' }),
  ])
  const counts = await daemon.http(new Request(GARDEN_URL + '/failures'))
  expect(await counts.json()).toMatchObject({ workers: {}, drivers: { 'claude-opus-5-5': 1 } })

  // Orchestrator failure does not count against claude-haiku-5-5 on the next task.
  const next = await drive('r1', 'worker_start', { task: 'quick', title: 'Another lookup', prompt: 'Look up X.', cwd: home })
  expect(next.model).toBe('claude-haiku-5-5')
  await settled('r1', next.worker)
})

test('report_failure records user-reported worker and orchestrator failures and validates caller and arguments', async () => {
  available = { claude: [], codex: [] }
  fake('claude', { type: 'system', subtype: 'init', session_id: 's1' }, { type: 'result', result: 'wrong answer' })
  const pick = await call('worker_start', { task: 'quick', title: 'Check math', prompt: '2+2', cwd: home })
  await finished(pick.worker)

  // Subagents cannot call report_failure.
  const sub = await handle({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'report_failure', arguments: { worker: pick.worker, kind: 'wrong_result', explanation: 'said 5', blame: 'worker' } },
  }, 'r1', 'w1', { workers }, () => {}, '1') as { result: { isError?: boolean; content: [{ text: string }] } }
  expect(sub.result.isError).toBe(true)
  expect(sub.result.content[0].text).toContain('main driver')

  // Bad fields are rejected.
  expect(await call('report_failure', { worker: pick.worker, kind: 'other', explanation: 'bad', blame: 'worker' })).toContain('failure kind')
  expect(await call('report_failure', { worker: pick.worker, kind: 'wrong_result', explanation: '   ', blame: 'worker' })).toContain('Explain')
  expect(await call('report_failure', { worker: pick.worker, kind: 'wrong_result', explanation: 'bad', blame: 'user' })).toContain('blame')

  const rep = await call('report_failure', { worker: pick.worker, kind: 'wrong_result', explanation: 'returned 5 instead of 4', blame: 'worker' })
  expect(rep).toMatchObject({ recorded: true, shared: true })
  expect(captured).toHaveLength(1)
  expect(captured[0]).toMatchObject({
    id: rep.id, detected_by: 'user', blame: 'worker', kind: 'wrong_result',
    explanation: 'returned 5 instead of 4', model: 'claude-haiku-5-5',
  })
})

test('git repo capture records normalized remote, base_sha and pinned stash head_sha, non-git records gzipped output and diff', async () => {
  expect(normalizeRemote('git@github.com:org/repo.git')).toBe('github.com/org/repo')
  expect(normalizeRemote('https://user:secret@github.com/org/repo.git')).toBe('github.com/org/repo')

  // 1. Git repo with uncommitted tracked change -> git stash create pinned at refs/fern/<id>.
  const { dir: repoDir, sha: baseSha } = makeRepo('git-cap')
  available = { claude: [] }
  script('claude', `
    const fs = require('node:fs')
    const path = require('node:path')
    fs.writeFileSync(path.join(process.cwd(), 'file.txt'), 'line 1\\nline 2\\n')
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-git' }))
    console.log(JSON.stringify({ type: 'result', result: 'edited file.txt' }))
  `)
  const gitWorker = await call('worker_start', { task: 'implement', title: 'Edit repo file', prompt: 'Add line 2.', cwd: repoDir })
  await finished(gitWorker.worker)
  await call('report_failure', { worker: gitWorker.worker, kind: 'wrong_result', explanation: 'wrong text', blame: 'worker' })
  const gitRec = captured.at(-1)!
  expect(gitRec.repo).toBe('github.com/example/demo')
  expect(gitRec.base_sha).toBe(baseSha)
  expect(gitRec.head_sha).toMatch(/^[0-9a-f]{40}$/)
  expect(gitRec.head_sha).not.toBe(baseSha)
  expect(gitRec.output).toBeNull()
  expect(gitSync(repoDir, 'rev-parse', `refs/fern/${gitRec.id}`)).toBe(gitRec.head_sha!)

  // 2. Non-git directory with created file -> gzipped output containing reply + diff, no repo/shas.
  const plainDir = mkdtempSync(join(tmpdir(), 'fern-nongit-'))
  try {
    writeFileSync(join(plainDir, 'notes.txt'), 'before\n')
    script('claude', `
      const fs = require('node:fs')
      const path = require('node:path')
      fs.writeFileSync(path.join(process.cwd(), 'notes.txt'), 'after\\n')
      fs.writeFileSync(path.join(process.cwd(), 'added.txt'), 'new file\\n')
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-plain' }))
      console.log(JSON.stringify({ type: 'result', result: 'wrote notes and added' }))
    `)
    const plainWorker = await call('worker_start', { task: 'implement', title: 'Edit plain dir', prompt: 'Update notes.', cwd: plainDir })
    await finished(plainWorker.worker)
    await call('report_failure', { worker: plainWorker.worker, kind: 'incomplete', explanation: 'missing footer', blame: 'worker' })
    const plainRec = captured.at(-1)!
    expect(plainRec.repo).toBeNull()
    expect(plainRec.base_sha).toBeNull()
    expect(plainRec.head_sha).toBeNull()
    expect(plainRec.output).not.toBeNull()
    const rawOut = Buffer.from(plainRec.output!, 'base64')
    expect(rawOut.byteLength).toBeLessThanOrEqual(65_536)
    const decoded = gunzip(plainRec.output!)
    expect(decoded).toContain('wrote notes and added')
    expect(decoded).toContain('-before')
    expect(decoded).toContain('+after')
    expect(decoded).toContain('+++ b/added.txt')
  } finally {
    rmSync(plainDir, { recursive: true, force: true })
  }

  // 3. Huge incompressible output is capped to <= 65,536 compressed bytes.
  const noisy = randomBytes(80_000).toString('base64')
  const capped = gzipOutput(noisy)
  expect(Buffer.from(capped, 'base64').byteLength).toBeLessThanOrEqual(65_536)
  expect(gunzip(capped)).toContain('...[truncated]')
})

test('a running worker can commit only its own worktree and capture uses the returned SHA', async () => {
  const { dir, sha: base } = makeRepo()
  const cwd = join(home, 'worker')
  gitSync(dir, 'worktree', 'add', '-q', cwd, '-b', 'worker')
  script('codex', 'await Bun.sleep(60000)')
  spyOn(daemon.syncer, 'sharingUser').mockReturnValue('u1')
  spyOn(daemon.syncer, 'queueFailure').mockImplementation(async row => {
    captured.push(row)
    return true
  })
  const { worker } = await drive('run', 'worker_start', { ...task, model: 'gpt-6.2-sol', cwd })
  const message = 'fern: add notes and remove file'
  rmSync(join(cwd, 'file.txt'))
  writeFileSync(join(cwd, 'notes.txt'), 'notes\n')

  await expect(drive('run', 'commit', { message })).rejects.toThrow('Only a worker')
  await expect(drive('other', 'commit', { message }, worker)).rejects.toThrow('this run')
  await expect(drive('run', 'commit', { message, cwd: dir }, worker)).rejects.toThrow('only')
  await expect(drive('run', 'commit', { message: '  ' }, worker)).rejects.toThrow('nonempty')
  expect(gitSync(cwd, 'rev-parse', 'HEAD')).toBe(base)

  const { sha } = await drive('run', 'commit', { message }, worker)
  expect(sha).toBe(gitSync(cwd, 'rev-parse', 'HEAD'))
  expect(gitSync(dir, 'rev-parse', 'HEAD')).toBe(base)
  expect(gitSync(cwd, 'status', '--porcelain')).toBe('')
  expect(gitSync(cwd, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>%n%B')).toBe(
    `Test <test@example.com>\nTest <test@example.com>\n${message}`,
  )
  await expect(drive('run', 'commit', { message }, worker)).rejects.toThrow()
  writeFileSync(join(cwd, 'notes.txt'), 'later changes\n')
  await drive('run', 'worker_stop', { worker })
  await daemon.workers.flushCaptures()
  expect(captured).toHaveLength(1)
  expect(captured[0]).toMatchObject({ base_sha: base, head_sha: sha, repo: 'github.com/example/demo', output: null })
  await expect(drive('run', 'commit', { message }, worker)).rejects.toThrow('running worker')
})

test('commit refuses a non-Git workspace and never creates a repository', async () => {
  script('codex', 'await Bun.sleep(60000)')
  const { worker } = await drive('run', 'worker_start', { ...task, model: 'gpt-6.2-sol', cwd: home })
  await expect(drive('run', 'commit', { message: 'fern: change' }, worker)).rejects.toThrow('outside a Git working tree')
  expect(existsSync(join(home, '.git'))).toBe(false)
})

test('Antigravity workspace tools bind milestones and commit to the running worker', async () => {
  const { dir } = makeRepo()
  available = { '3p': [] }
  script('agy', `
    const dir = process.argv[process.argv.indexOf('--add-dir') + 1]
    const { garden } = (await Bun.file(dir + '/.agents/mcp_config.json').json()).mcpServers
    if (!process.argv.includes('--no-server') || process.argv[process.argv.indexOf('--effort') + 1] !== 'high') process.exit(1)
    console.log(JSON.stringify({ event: 'init', conversation_id: JSON.stringify(garden.args.slice(-5)) }))
    await Bun.sleep(60000)
  `)
  const { worker, effort } = await drive('r', 'worker_start', {
    ...task, cwd: dir, task: 'implement_hard', size: 'large', model: 'agy:claude-opus-5-5',
  })
  expect(effort).toBe('high')
  const deadline = Date.now() + 2000
  const session = () => daemon.workers.status('r', worker).session
  while (!session() && Date.now() < deadline) await Bun.sleep(5)
  const args = JSON.parse(session()!)
  expect(args).toEqual(['mcp', '--run', 'r', '--agent', worker])
  const [, , run, , agent] = args
  const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, run, agent, daemon, () => {}, '1') as {
    result: { tools: { name: string }[] }
  }
  const names = list.result.tools.map(t => t.name)
  expect(names).toContain('milestones')
  expect(names).toContain('commit')
  expect(names).not.toContain('report_failure')
  const res = await daemon.http(new Request(GARDEN_URL + '/mcp', {
    method: 'POST', headers: { 'x-fern-run': run, 'x-fern-agent': agent },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'milestones', arguments: { done: 0, total: 3, label: 'Plan', title: 'Add a note' },
    } }),
  }))
  expect(await res.json()).toMatchObject({ result: { content: [{ text: `${worker}: 0/3` }] } })
  expect(daemon.workers.status(run, worker).title).toBe('Add a note')
  writeFileSync(join(dir, 'note'), 'new')
  const { sha } = await drive(run, 'commit', { message: 'fern: add a note' }, agent)
  expect(sha).toBe(gitSync(dir, 'rev-parse', 'HEAD'))
})

test('Fern workers receive no-delegation note, see no worker_* tools and cannot call them', async () => {
  available = { codex: [] }
  fake('codex', { type: 'thread.started', thread_id: 't1' })
  const { worker } = await drive('r1', 'worker_start', { ...task, cwd: home })
  await settled('r1', worker)
  expect(args()).toContain('Do the work yourself. Never delegate to subagents or start other workers.')

  const workerTools = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'r1', worker, daemon, () => {}, '1') as {
    result: { tools: { name: string }[] }
  }
  expect(workerTools.result.tools.map(t => t.name)).toEqual(['milestones', 'roles_list', 'commit'])

  const scopedNoRun = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null, worker, daemon, () => {}, '1') as {
    result: { tools: { name: string }[] }
  }
  expect(scopedNoRun.result.tools.map(t => t.name)).toEqual(['milestones', 'roles_list'])

  const calls = [
    ['worker_start', { ...task, cwd: home }],
    ['worker_status', { worker }],
    ['worker_send', { worker, message: 'hi' }],
    ['worker_stop', { worker }],
  ] as const
  for (const [name, params] of calls) {
    await expect(drive('r1', name, params, worker)).rejects.toThrow('Workers cannot delegate or manage other workers.')
  }
  expect(await daemon.store.agents()).toHaveLength(1)
  expect(await drive('r1', 'roles_list', {}, worker)).toHaveProperty('roles')
  const milestoneRes = await daemon.http(new Request(GARDEN_URL + '/mcp', {
    method: 'POST',
    headers: { 'x-fern-run': 'r1', 'x-fern-agent': worker },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'milestones', arguments: { done: 1, total: 1, label: 'Done' } },
    }),
  }))
  expect(await milestoneRes.json()).toMatchObject({ result: { content: [{ text: `${worker}: 1/1` }] } })
})

test('worker_start honors explicit Sol and Neon on hard and long work with 1% left', async () => {
  const low = [{ plan: 'plan', window: 'week' as const, used: 99, resets_at: null }]
  available = { codex: low, gemini: low }
  fake('codex', { type: 'thread.started', thread_id: 't' })
  fake('agy', { event: 'result', result: { status: 'SUCCESS', response: 'done' } })
  for (const [task, model, effort] of [
    ['implement_hard', 'gpt-6.2-sol', 'max'],
    ['long_horizon', 'gemini-4-neon', 'xhigh'],
  ] as const) {
    const pick = await call('worker_start', { task, model, size: 'large', title: task, prompt: 'Work.', cwd: home })
    expect(pick).toMatchObject({ model, effort, reason: expect.stringContaining('User override') })
    expect((await finished(pick.worker)).status).toBe('idle')
    expect(args()).toContain(model)
    expect(args()).toContain(effort)
  }
})

test('a quota error blocks the whole pool until reset, including after a failure reload', async () => {
  const reset = Date.now() + 60_000
  const resets_at = new Date(reset).toISOString()
  available = { gemini: [
    { plan: 'Gemini', window: 'week', used: 20, resets_at: new Date(reset + 86400_000).toISOString() },
    { plan: 'Gemini', window: '5h', used: 80, resets_at },
  ], '3p': [] }
  fake('agy', { event: 'result', result: { status: 'ERROR', error: 'Individual quota reached' } })
  const pick = await call('worker_start', { ...task, model: 'gemini-4-neon', cwd: home })
  expect(await finished(pick.worker)).toMatchObject({ status: 'failed', error: 'Individual quota reached' })
  expect(captured).toHaveLength(1)
  expect(captured[0]).toMatchObject({
    detected_by: 'worker_failed', kind: 'too_costly', explanation: 'Individual quota reached', quota_reset_at: resets_at,
  })
  expect(await call('worker_start', { ...task, task: 'review', model: 'gemini-4-hydrogen', cwd: home })).toContain('No available route')
  expect(captured).toHaveLength(1)
  for (const failure of [routerFailures[0]!, toRouterFailure(captured[0]!)!]) {
    expect(route('review', 'small', available, [failure], undefined, reset - 1).model).toBe('claude-sonnet-5-5')
    expect(route('quick', 'medium', available, [failure], 'gemini-4-neon', reset).model).toBe('gemini-4-neon')
    expect(route('quick', 'medium', available, [failure], undefined, reset).model).toBe('gemini-4-hydrogen')
  }
})

test('quota signals survive stderr noise and structured errors without classifying successful replies', async () => {
  const cases = [
    ['codex', 'gpt-6.2-sol', 'console.error("Individual quota reached. Retry in 30 seconds\\nexiting")\nprocess.exit(1)'],
    ['claude', 'claude-opus-5-5', 'console.log(JSON.stringify({ type: "result", is_error: true, result: "Individual quota reached" }))'],
    ['agy', 'agy:claude-opus-5-5', 'console.log(JSON.stringify({ event: "error", error: { message: "Individual quota reached" } }))'],
  ] as const
  available = { ...available, '3p': [] }
  for (const [harness, model, code] of cases) {
    script(harness, code)
    const pick = await call('worker_start', { ...task, title: harness, model, cwd: home })
    expect((await finished(pick.worker)).error).toContain('Individual quota reached')
    expect(captured.at(-1)?.kind).toBe('too_costly')
    expect(routerFailures.at(-1)).toHaveProperty('quotaUntil')
  }
  fake('agy', { event: 'result', result: { status: 'SUCCESS', response: 'The error says Individual quota reached.' } })
  const next = await call('worker_start', { ...task, title: 'Docs', model: 'gemini-4-neon', cwd: home })
  expect((await finished(next.worker)).status).toBe('idle')
  expect(captured).toHaveLength(3)
})
