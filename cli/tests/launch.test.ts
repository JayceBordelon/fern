import { expect, test } from 'bun:test'
import { claudeMcp, claudePermissions, codexConfig, harnessEnv } from '../harness'
import { ghosttyScript, gardenAction } from '../launch'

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

test('Claude gets the garden over HTTP with its run in a header, Codex through the stdio shim with prompts off', () => {
  expect(JSON.parse(claudeMcp('r1', 'w2'))).toEqual({ mcpServers: { garden: { type: 'http', url: 'http://127.0.0.1:4319/mcp', headers: { 'X-Fern-Run': 'r1', 'X-Fern-Agent': 'w2' } } } })
  const codex = codexConfig('r1').join(' ')
  expect(codex).toContain('otel.log_user_prompt=false')
  expect(codex).toContain('http://127.0.0.1:4318/v1/logs')
  expect(codex).toContain('"mcp","--run","r1"')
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
  const script = ghosttyScript(['/opt/bun', "/Users/me/it's here/fern.ts", 'garden'])
  expect(script).toContain('set chatTerminal to focused terminal of selected tab of front window')
  expect(script).toContain(`set command of cfg to "'/opt/bun' '/Users/me/it'\\\\''s here/fern.ts' 'garden'"`)
  expect(script).toContain('split chatTerminal direction right with configuration cfg\n  focus chatTerminal')
})
