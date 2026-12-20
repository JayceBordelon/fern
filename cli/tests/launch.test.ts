import { expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { MILESTONES_TOOL, claudeMcp, claudeSettings, codexConfig, harnessEnv } from '../harness'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agyWorkspace, DRIVERS, gardenAction, gardenCols, ghosttyScript, harnessCommand, modelName, modelsFor, tmuxPane, tmuxSplitCommand, waitForGarden } from '../launch'
import { HOST } from '../paths'
import { select } from '../style'

test('the launch environment drops credentials, keeps the config dir and turns every content flag off', () => {
  const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR', 'OTEL_LOG_USER_PROMPTS']
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_PROFILE: 'x', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: 'elsewhere', OTEL_LOG_USER_PROMPTS: '1' })
  const env = harnessEnv('claude', 'r1')
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_BEDROCK']) expect(env[name]).toBeUndefined()
  expect(env.CLAUDE_CONFIG_DIR).toBe('elsewhere')
  expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe('fern.run=r1')
  expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://127.0.0.1:4318')
  for (const flag of ['OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_TOOL_CONTENT', 'OTEL_LOG_RAW_API_BODIES']) expect(env[flag]).toBe('0')
})

test('Claude gets the garden over HTTP with its run in a header and its hooks through fern hook, Codex through the stdio shim with prompts off', () => {
  expect(JSON.parse(claudeMcp('r1', 'w2'))).toEqual({ mcpServers: { garden: { type: 'http', url: 'http://127.0.0.1:4319/mcp', headers: { 'X-Fern-Run': 'r1', 'X-Fern-Agent': 'w2' } } } })
  const { hooks } = JSON.parse(claudeSettings('r1'))
  expect(Object.keys(hooks)).toEqual(['SessionStart', 'PreToolUse', 'SubagentStart', 'SubagentStop'])
  expect(hooks.PreToolUse[0].matcher).toBe(`Agent|Task|${MILESTONES_TOOL}`)
  expect(hooks.SessionStart[0].hooks[0].args.slice(-3)).toEqual(['hook', '--run', 'r1'])
  const codex = codexConfig('r1').join(' ')
  expect(codex).toContain('otel.log_user_prompt=false')
  expect(codex).toContain('http://127.0.0.1:4318/v1/logs')
  expect(codex).toContain('"mcp","--run","r1"')
})

test('friendly names and recommended model order follow the catalog', () => {
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-fable-5-2')).toBe('Fable 5.2')
  expect(modelName('claude-opus-5')).toBe('Opus 5')
  expect(modelName('gpt-6.3-astra')).toBe('Astra 6.3')
  expect(modelName('gpt-6.2-sol')).toBe('Sol 6.2')
  expect(modelName('gpt-6-luna')).toBe('Luna 6')
  expect(modelName('gemini-4-neon')).toBe('Neon')
  expect(modelName('gemini-4-carbon')).toBe('Carbon')
  expect(modelName('gemini-helium')).toBe('Helium')
  expect(modelName('agy:claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('custom-id')).toBe('custom-id')

  const claude = modelsFor('claude')
  expect(claude.slice(0, 2).map(m => [m.id, m.name, m.recommended])).toEqual([
    ['claude-opus-5-5', 'Opus 5.5', true],
    ['claude-fable-5-2', 'Fable 5.2', true],
  ])
  expect(claude.slice(2).every(m => !m.recommended)).toBe(true)

  const codex = modelsFor('codex')
  expect(codex.slice(0, 2).map(m => [m.id, m.name, m.recommended])).toEqual([
    ['gpt-6.3-astra', 'Astra 6.3', true],
    ['gpt-6.2-sol', 'Sol 6.2', true],
  ])

  const agy = modelsFor('agy')
  expect(agy.slice(0, 2).map(m => [m.id, m.name, m.recommended])).toEqual([
    ['gemini-4-neon', 'Neon', true],
    ['gemini-4-carbon', 'Carbon', true],
  ])
  expect(agy.some(m => m.id === 'gemini-4-argon')).toBe(false)
})

test('harnessCommand passes the chosen model and flags for each driver', () => {
  const which = spyOn(Bun, 'which').mockImplementation(name => `/opt/bin/${name}`)
  try {
    expect(harnessCommand('claude', 'r1', 'new', 'claude-opus-5-5', ['--verbose']).slice(0, 4)).toEqual([
      '/opt/bin/claude', '--model', 'claude-opus-5-5', '--mcp-config',
    ])
    expect(harnessCommand('claude', 'r1', 'continue', 'claude-fable-5-2', ['--foo']).slice(-2)).toEqual(['--continue', '--foo'])
    expect(harnessCommand('codex', 'r1', 'new', 'gpt-6.3-astra', ['--bar']).slice(0, 3)).toEqual(['/opt/bin/codex', '-m', 'gpt-6.3-astra'])
    expect(harnessCommand('codex', 'r1', 'continue', 'gpt-6.2-sol', []).slice(0, 5)).toEqual(['/opt/bin/codex', 'resume', '--last', '-m', 'gpt-6.2-sol'])
    expect(harnessCommand('codex', 'r1', 'resume', 'gpt-6.2-sol', []).slice(0, 4)).toEqual(['/opt/bin/codex', 'resume', '-m', 'gpt-6.2-sol'])
    expect(DRIVERS.every(driver => typeof driver.command === 'function')).toBe(true)
    expect(harnessCommand('agy', 'r1', 'new', 'gemini-4-neon', ['--mode', 'plan'])).toEqual([
      '/opt/bin/agy', '--no-server', '--dangerously-skip-permissions', '--model', 'gemini-4-neon', '--mode', 'plan',
    ])
    expect(harnessCommand('agy', 'r1', 'continue', 'agy:claude-opus-5-5', []).slice(-2)).toEqual(['claude-opus-5-5', '--continue'])
    expect(harnessCommand('agy', 'r1', 'resume', 'gemini-4-carbon', []).at(-1)).toBe('agentview')
  } finally {
    which.mockRestore()
  }
})

test('tmux owns its panes even inside Ghostty', () => {
  expect(gardenAction('linux', { TMUX: 'socket' }, 0, { paneWidth: 120 })).toBe('tmux')
  expect(gardenAction('darwin', { TMUX: 'socket', TERM_PROGRAM: 'ghostty' }, 0, { paneWidth: 120 })).toBe('tmux')
  expect(gardenAction('darwin', { TMUX: 'socket', TERM_PROGRAM: 'ghostty' }, 0, { full: true })).toBe('tmux')
})

test('compact garden sizes in tmux: 24 columns, 20 at widths 81 to 84, and a hint when the chat would keep under 60', () => {
  expect([80, 81, 82, 83, 84, 85, 120].map(width => gardenCols(width))).toEqual([null, 20, 20, 20, 20, 24, 24])
  expect(gardenCols(81)! + 1 + 60).toBe(81)
  expect(gardenAction('linux', { TMUX: 'socket' }, 0, { paneWidth: 80 })).toBe('hint')
  expect(gardenAction('linux', { TMUX: 'socket' }, 0, { paneWidth: 81 })).toBe('tmux')
  expect(gardenAction('linux', { TMUX: 'socket' }, 0)).toBe('hint')
  expect(gardenAction('linux', { TMUX: 'socket' }, 0, { full: true })).toBe('tmux')
})

test('tmux split text: compact passes -l, --full keeps the legacy half split, and a pane id must look like %3', () => {
  const garden = ['/opt/bun', '/opt/fern.ts', 'garden']
  expect(tmuxSplitCommand('%3', 20, garden)).toEqual(['tmux', 'split-window', '-h', '-d', '-t', '%3', '-l', '20', '/opt/bun', '/opt/fern.ts', 'garden'])
  expect(tmuxSplitCommand('%3', undefined, [...garden, '--full'])).toEqual(['tmux', 'split-window', '-h', '-d', '-t', '%3', '/opt/bun', '/opt/fern.ts', 'garden', '--full'])
  expect(tmuxSplitCommand(undefined, 24, garden)).toEqual(['tmux', 'split-window', '-h', '-d', '-l', '24', '/opt/bun', '/opt/fern.ts', 'garden'])
  expect(tmuxPane('%3')).toBe('%3')
  expect(tmuxPane('%3 ; kill-server')).toBeUndefined()
  expect(tmuxPane(undefined)).toBeUndefined()
})

test('only Ghostty on macOS gets an AppleScript split, and only with --full', () => {
  expect(gardenAction('darwin', { TERM_PROGRAM: 'ghostty' }, 0, { full: true })).toBe('ghostty')
  expect(gardenAction('darwin', { TERM_PROGRAM: 'ghostty' }, 0)).toBe('hint')
  expect(gardenAction('linux', { TERM_PROGRAM: 'ghostty' }, 0, { full: true })).toBe('hint')
  expect(gardenAction('darwin', { TERM_PROGRAM: 'Apple_Terminal' }, 0, { full: true })).toBe('hint')
  expect(gardenAction('win32', {}, 0)).toBe('hint')
})

test('a connected viewer, an older daemon or --no-garden skips both the split and the hint', () => {
  for (const env of [{ TMUX: 'socket' }, { TERM_PROGRAM: 'ghostty' }, {}]) {
    expect(gardenAction('darwin', env, 1)).toBe('skip')
    expect(gardenAction('darwin', env, undefined)).toBe('skip')
    expect(gardenAction('darwin', env, 0, { noGarden: true, full: true, paneWidth: 120 })).toBe('skip')
  }
})

test('Ghostty opens the garden to the right and returns focus to the chat', () => {
  const script = ghosttyScript(['/opt/bun', "/opt/me/it's here/fern.ts", 'garden'])
  expect(script).toContain('set chatTerminal to focused terminal of selected tab of front window')
  expect(script).toContain(`set command of cfg to "'/opt/bun' '/opt/me/it'\\\\''s here/fern.ts' 'garden'"`)
  expect(script).toContain('split chatTerminal direction right with configuration cfg\n  focus chatTerminal')
})

test('waitForGarden resolves once a viewer connects and fails loudly naming the cause on timeout', async () => {
  let viewers = 0
  const server = Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: () => Response.json({ fern: '1.3.0', viewers }),
  })
  try {
    setTimeout(() => { viewers = 1 }, 60)
    await waitForGarden('tmux', { url: server.url.origin, timeoutMs: 1000 })
    viewers = 0
    await expect(waitForGarden('ghostty', { url: server.url.origin, timeoutMs: 120 })).rejects.toThrow('Ghostty may need Automation permission')
    await expect(waitForGarden('tmux', { url: server.url.origin, timeoutMs: 120 })).rejects.toThrow('tmux pane')
  } finally {
    server.stop(true)
  }
})

test('the raw-mode selector navigates with arrows and j/k, skips disabled rows and restores the terminal', async () => {
  class FakeTTY extends EventEmitter {
    isTTY = true
    raw: boolean[] = []
    paused = false
    setRawMode(on: boolean) { this.raw.push(on) }
    resume() { this.paused = false }
    pause() { this.paused = true }
  }
  const choices = [
    { value: 'claude', label: 'Claude Code' },
    { value: 'codex', label: 'Codex' },
    { value: 'unavailable', label: 'Unavailable', hint: 'disabled', disabled: true },
  ]

  const input = new FakeTTY()
  let out = ''
  const pending = select('Harness', choices, { input, output: { write: t => { out += t } } })
  input.emit('data', Buffer.from('\x1b[B')) // claude -> codex
  input.emit('data', Buffer.from('j'))      // codex -> skips disabled -> wraps to claude
  input.emit('data', Buffer.from('\x1b[A')) // claude -> skips disabled -> wraps to codex
  input.emit('data', Buffer.from('\r'))     // enter
  expect(await pending).toBe('codex')
  expect(input.raw).toEqual([true, false])
  expect(input.paused).toBe(true)
  expect(out).toContain('\x1b[?25l')
  expect(out).toContain('\x1b[?25h')
  expect(out).toContain('disabled')

  // Esc and Ctrl-C cancel cleanly restoring the terminal.
  for (const key of ['\x1b', '\x03']) {
    const cancelInput = new FakeTTY()
    let cancelOut = ''
    const cancelled = select('Harness', choices, { input: cancelInput, output: { write: t => { cancelOut += t } } })
    cancelInput.emit('data', Buffer.from(key))
    expect(await cancelled).toBeNull()
    expect(cancelInput.raw).toEqual([true, false])
    expect(cancelInput.paused).toBe(true)
    expect(cancelOut).toContain('\x1b[?25h')
  }
})

test('each Antigravity driver has a private garden and removes only its own config', () => {
  const a = agyWorkspace('r1')
  const b = agyWorkspace('r2')
  try {
    for (const [workspace, run] of [[a, 'r1'], [b, 'r2']] as const) {
      const file = join(workspace.dir, '.agents', 'mcp_config.json')
      const { garden } = JSON.parse(readFileSync(file, 'utf8')).mcpServers
      expect(garden.command).toBe(process.execPath)
      expect(garden.args.slice(-3)).toEqual(['mcp', '--run', run])
    }
    a.clean()
    expect(existsSync(a.dir)).toBe(false)
    expect(existsSync(b.dir)).toBe(true)
  } finally {
    a.clean()
    b.clean()
  }
})

test('Antigravity sends local metadata with separate driver and worker identities', () => {
  expect(harnessEnv('agy', 'r3')).toMatchObject({
    ANTIGRAVITY_OTEL_ENABLED: 'true', ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
    OTEL_RESOURCE_ATTRIBUTES: 'fern.run=r3', OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_TOOL_CONTENT: '0',
  })
  expect(harnessEnv('agy', 'r3', 'w1')).toMatchObject({
    ANTIGRAVITY_OTEL_ENABLED: 'true', ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
    OTEL_RESOURCE_ATTRIBUTES: 'fern.run=r3,fern.agent=w1', OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_TOOL_CONTENT: '0',
  })
})
