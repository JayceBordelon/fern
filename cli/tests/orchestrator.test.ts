import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyWorkspace, prepareDriver } from '../launch'
import catalog from '../models.json'
import guide from '../routing-guide.json'
import { claudeArgs, codexArgs, ORCHESTRATOR_PROMPT } from '../orchestrator'

const sessions = ['new', 'continue', 'resume'] as const

test('drivers can discover the guide without receiving its recommendations up front', () => {
  expect(ORCHESTRATOR_PROMPT).toContain('Optionally consult routing_guide')
  const enabled = catalog.routes.filter(route => route.available !== false).map(route => route.id)
  const picks = guide.rows.flatMap(row => [row.first, row.alternative, row.everyday])
  for (const id of new Set([...picks, ...Object.keys(guide.otherUses)])) {
    expect(enabled).toContain(id)
    expect(ORCHESTRATOR_PROMPT).not.toContain(id)
  }
})

test('Claude appends the policy once, including on continue and resume, unless opted out', async () => {
  const which = spyOn(Bun, 'which').mockReturnValue('/opt/bin/claude')
  try {
    for (const session of sessions) {
      const { cmd } = await prepareDriver('claude', 'r1', session, 'opus', ['--verbose'])
      expect(cmd.slice(-5)).toEqual(['--system-prompt-snapshot', 'off', '--append-system-prompt', ORCHESTRATOR_PROMPT, '--verbose'])
      if (session !== 'new') expect(cmd).toContain('--' + session)
      const plain = await prepareDriver('claude', 'r1', session, 'opus', [], false)
      expect(plain.cmd).not.toContain('--append-system-prompt')
      expect(plain.cmd).not.toContain('--system-prompt-snapshot')
    }
    const merged = 'existing\n\n' + ORCHESTRATOR_PROMPT
    expect(claudeArgs(['--append-system-prompt', 'existing']).at(-1)).toBe(merged)
    expect(claudeArgs(['--append-system-prompt', 'first', '--append-system-prompt', 'existing']).at(-1)).toBe(merged)
    expect(claudeArgs(['--append-system-prompt=existing']).at(-1)).toBe('--append-system-prompt=' + merged)
    expect(claudeArgs(['--', '--append-system-prompt=literal']).slice(-2)).toEqual(['--', '--append-system-prompt=literal'])
  } finally {
    which.mockRestore()
  }
})

test('Codex keeps the effective instructions and passes a single override to every driver session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fern-codex-'))
  const exe = join(dir, 'codex.ts')
  const home = process.env.CODEX_HOME
  const which = spyOn(Bun, 'which').mockReturnValue(exe)
  try {
    process.env.CODEX_HOME = dir
    mkdirSync(join(dir, 'work'))
    writeFileSync(join(dir, 'test.config.toml'), 'developer_instructions="profile"')
    writeFileSync(exe, `#!${process.execPath}
import { createInterface } from 'node:readline'
if (process.argv[2] !== 'app-server') process.exit(2)
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }))
  if (method !== 'config/read') continue
  const project = params.cwd.endsWith('work')
  const value = process.argv.at(-1).split('=')[1] ?? (project ? 'project' : 'user')
  const config = { developer_instructions: value }
  const origins = { developer_instructions: { name: { type: project ? 'project' : 'user' } } }
  console.log(JSON.stringify({ id, result: { config, origins } }))
}`, { mode: 0o755 })
    const setting = (prior: string) => 'developer_instructions=' + JSON.stringify(prior + '\n\n' + ORCHESTRATOR_PROMPT)
    for (const session of sessions) {
      const { cmd } = await prepareDriver('codex', 'r2', session, 'gpt', ['--profile', 'test', '--cd', dir])
      expect(cmd.filter(s => s.startsWith('developer_instructions='))).toEqual([setting('profile')])
      expect(cmd.includes('resume')).toBe(session !== 'new')
      expect(cmd.includes('--last')).toBe(session === 'continue')
      expect(cmd.slice(-4)).toEqual(['--profile', 'test', '--cd', dir])
    }
    expect(await codexArgs(exe, ['--cd=' + dir])).toContain(setting('user'))
    expect(await codexArgs(exe, ['-p', 'test', '-C', join(dir, 'work')])).toContain(setting('project'))
    const args = ['-c', 'developer_instructions=first', '--config=developer_instructions=second', '--', '-c', 'literal']
    expect(await codexArgs(exe, args)).toEqual(['-c', setting('second'), '--', '-c', 'literal'])
    writeFileSync(exe, '#!/bin/sh\nexit 1\n')
    await expect(codexArgs(exe, [])).rejects.toThrow('--no-orchestrator')
    writeFileSync(exe, `#!/bin/sh
read -r request
exec 0<&-
echo '{"id":1,"result":{}}'
`)
    await expect(codexArgs(exe, [])).rejects.toThrow('--no-orchestrator')
    const plain = await prepareDriver('codex', 'r2', 'new', 'gpt', args, false)
    expect(plain.cmd.slice(-args.length)).toEqual(args)
  } finally {
    which.mockRestore()
    if (home === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = home
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Antigravity uses a temporary instructions file only for opted-in drivers', async () => {
  const which = spyOn(Bun, 'which').mockReturnValue('/opt/bin/agy')
  const worker = agyWorkspace('r1', 'w1')
  try {
    expect(existsSync(join(worker.dir, 'AGENTS.md'))).toBe(false)
    for (const session of sessions) {
      for (const enabled of [true, false]) {
        const { cmd, clean } = await prepareDriver('agy', 'r1', session, 'neon', [], enabled)
        const root = cmd[2]!
        try {
          expect(cmd[1]).toBe('--add-dir')
          expect(existsSync(join(root, '.agents', 'mcp_config.json'))).toBe(true)
          const file = join(root, 'AGENTS.md')
          if (enabled) expect(readFileSync(file, 'utf8')).toBe(ORCHESTRATOR_PROMPT)
          else expect(existsSync(file)).toBe(false)
          expect(cmd.includes('--continue')).toBe(session === 'continue')
          expect(cmd.includes('agentview')).toBe(session === 'resume')
        } finally {
          clean?.()
        }
        expect(existsSync(root)).toBe(false)
      }
    }
  } finally {
    worker.clean()
    which.mockRestore()
  }
})
