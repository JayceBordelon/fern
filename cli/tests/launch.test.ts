import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveProfiles } from '../config'
import { agyMcp, claudeMcp, claudePermissions, codexConfig, harnessEnv, self } from '../harness'
import { GHOSTTY_SCRIPT, agy, gardenAction, harnessCommand } from '../launch'

const AGY = { name: 'agy', harness: 'agy', config_dir: null, label: 'agy', permissions: 'default' } as const

function withAgy<T>(body: () => T): T {
  const which = spyOn(Bun, 'which').mockImplementation(name => `/bin/${name}`)
  try {
    return body()
  } finally {
    which.mockRestore()
  }
}

test('a profile passes exactly its own permission choice, and none by default', () => {
  expect(claudePermissions('default')).toEqual([])
  expect(claudePermissions('acceptEdits')).toEqual(['--permission-mode', 'acceptEdits'])
  expect(claudePermissions('dangerously-skip-permissions')).toEqual(['--dangerously-skip-permissions'])
})

test('the launch environment drops credentials and other accounts, and turns every content flag off', () => {
  const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR', 'OTEL_LOG_USER_PROMPTS']
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', ANTHROPIC_PROFILE: 'x', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: 'elsewhere', OTEL_LOG_USER_PROMPTS: '1' })
  const env = harnessEnv('claude', { name: 'p', harness: 'claude', config_dir: 'dir', label: 'lab', permissions: 'default' }, 'r1')
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_USE_BEDROCK']) expect(env[name]).toBeUndefined()
  expect(env.CLAUDE_CONFIG_DIR).toBe('dir')
  expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe('fern.run=r1,fern.profile=lab')
  expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://127.0.0.1:4318')
  for (const flag of ['OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_TOOL_CONTENT', 'OTEL_LOG_RAW_API_BODIES']) expect(env[flag]).toBe('0')
})

test('agy sends its logs to the garden with the run as a resource attribute, and no traces', () => {
  const env = harnessEnv('agy', AGY, 'r1')
  expect(env).toMatchObject({
    FERN_RUN: 'r1',
    OTEL_RESOURCE_ATTRIBUTES: 'fern.run=r1,fern.profile=agy',
    ANTIGRAVITY_OTEL_ENABLED: 'true',
    ANTIGRAVITY_OTEL_LOGS_EXPORTER: 'otlp',
    ANTIGRAVITY_OTEL_TRACES_EXPORTER: 'none',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
  })
  expect(env.FERN_AGENT).toBeUndefined()
})

test('Claude gets the garden over HTTP with its run in a header, Codex through the stdio shim with prompts off', () => {
  expect(JSON.parse(claudeMcp('r1', 'w2'))).toEqual({ mcpServers: { garden: { type: 'http', url: 'http://127.0.0.1:4319/mcp', headers: { 'X-Fern-Run': 'r1', 'X-Fern-Agent': 'w2' } } } })
  const codex = codexConfig('r1').join(' ')
  expect(codex).toContain('otel.log_user_prompt=false')
  expect(codex).toContain('http://127.0.0.1:4318/v1/logs')
  expect(codex).toContain('"mcp","--run","r1"')
})

test('agy runs on an embedded server so its MCP servers keep the session environment, and resumes through Agent View', () => {
  withAgy(() => {
    expect(harnessCommand(AGY, 'r1', 'new', [])).toEqual(['/bin/agy', '--no-server'])
    expect(harnessCommand(AGY, 'r1', 'continue', ['--model', 'gemini-4-neon-high'])).toEqual(['/bin/agy', '--no-server', '--continue', '--model', 'gemini-4-neon-high'])
    expect(harnessCommand(AGY, 'r1', 'resume', [])).toEqual(['/bin/agy', '--no-server', 'agentview'])
  })
})

test('agy registers the stdio shim under the name garden, with no run in it', () => {
  withAgy(() => expect(agyMcp()).toEqual(['/bin/agy', 'mcp', 'add', 'garden', '--', ...self(), 'mcp']))
})

test('fern agy refuses a profile named agy that runs another harness', async () => {
  const was = process.env.FERN_HOME
  process.env.FERN_HOME = mkdtempSync(join(tmpdir(), 'fern-agy-'))
  try {
    saveProfiles([{ ...AGY, harness: 'claude' }])
    await expect(agy({ args: [] })).rejects.toThrow('the profile named agy runs claude')
  } finally {
    rmSync(process.env.FERN_HOME, { recursive: true, force: true })
    if (was === undefined) delete process.env.FERN_HOME
    else process.env.FERN_HOME = was
  }
})

test('the shim fails loudly with neither --run nor FERN_RUN', () => {
  const env = { ...process.env }
  delete env.FERN_RUN
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'fern.ts'), 'mcp'], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  expect(out.exitCode).toBe(1)
  expect(out.stderr.toString()).toContain('fern mcp needs --run <run> or FERN_RUN')
})

test('tmux owns its panes even inside Ghostty', () => {
  expect(gardenAction('linux', { TMUX: 'socket' }, 0)).toBe('tmux')
  expect(gardenAction('darwin', { TMUX: 'socket', TERM_PROGRAM: 'ghostty' }, 0)).toBe('tmux')
})

test('only Ghostty on macOS gets an AppleScript split', () => {
  expect(gardenAction('darwin', { TERM_PROGRAM: 'ghostty' }, 0)).toBe('ghostty')
  expect(gardenAction('linux', { TERM_PROGRAM: 'ghostty' }, 0)).toBe('hint')
  expect(gardenAction('darwin', { TERM_PROGRAM: 'Apple_Terminal' }, 0)).toBe('hint')
  expect(gardenAction('win32', {}, 0)).toBe('hint')
})

test('a connected viewer, an older daemon or --no-garden skips both the split and the hint', () => {
  for (const env of [{ TMUX: 'socket' }, { TERM_PROGRAM: 'ghostty' }, {}]) {
    expect(gardenAction('darwin', env, 1)).toBe('skip')
    expect(gardenAction('darwin', env, undefined)).toBe('skip')
    expect(gardenAction('darwin', env, 0, true)).toBe('skip')
  }
})

test('Ghostty opens the garden to the right and returns focus to the chat', () => {
  expect(GHOSTTY_SCRIPT).toContain('set chatTerminal to focused terminal of selected tab of front window')
  expect(GHOSTTY_SCRIPT).toContain('set command of cfg to "fern garden"')
  expect(GHOSTTY_SCRIPT).toContain('split chatTerminal direction right with configuration cfg\n  focus chatTerminal')
})
