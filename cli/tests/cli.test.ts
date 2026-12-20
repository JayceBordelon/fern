import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NOTICE_VERSION, saveSession } from '../account'
import { PREF_VERSION, loadPrefSync, prefPath, savePref } from '../config'
import pkg from '../../package.json'
import { help, parse } from '../fern'
import { formatFailures, formatPref, formatStatus } from '../status'

const CLI = join(import.meta.dir, '..', 'fern.ts')
let home: string
const wasHome = process.env.FERN_HOME
const wasColor = process.env.NO_COLOR

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fern-cli-'))
  process.env.FERN_HOME = home
  process.env.NO_COLOR = '1'
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (wasHome === undefined) delete process.env.FERN_HOME
  else process.env.FERN_HOME = wasHome
  if (wasColor === undefined) delete process.env.NO_COLOR
  else process.env.NO_COLOR = wasColor
})

function run(args: string[]) {
  return Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...process.env, FERN_HOME: home, NO_COLOR: '1' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

test('help shows only the public commands and launch flags, aligned', () => {
  const out = help()
  expect(out).toContain('  fern            start your default, or pick a harness and model')
  expect(out).toContain('  fern pref       see and change your default')
  expect(out).toContain('  fern status     what is running and who you are signed in as')
  expect(out).toContain('  fern stop       bring everything down')
  expect(out).toContain('  fern login      sign in')
  expect(out).toContain('  fern logout     sign out')
  expect(out).toContain('  fern failures   recent failures by worker and driver model')
  expect(out).toContain('without a terminal: fern pref <harness> <model>, fern pref --clear, fern pref --share-failures on|off')
  expect(out).toContain('flags: --new, --continue, --resume, --full, --no-garden, --no-orchestrator, --version, -- <harness args>')
  for (const hidden of ['fern garden', 'fern daemon', 'fern hook', 'fern mcp', 'fern start', 'fern roles', 'fern log ']) {
    expect(out).not.toContain(hidden)
  }
})

test('fern pref sets and clears without a terminal, and checks what it is given', () => {
  const set = run(['pref', 'codex', 'gpt-6.3-astra'])
  expect(set.exitCode).toBe(0)
  expect(set.stdout.toString()).toContain('Default set to Codex · Astra 6.3.')
  expect(loadPrefSync()).toEqual({ version: PREF_VERSION, harness: 'codex', model: 'gpt-6.3-astra', share_failures: false })

  const shown = run(['pref'])
  expect(shown.exitCode).toBe(0)
  expect(shown.stdout.toString()).toContain('Set it without a terminal with fern pref <harness> <model>, fern pref --clear, fern pref --share-failures on|off.')

  const clear = run(['pref', '--clear'])
  expect(clear.stdout.toString()).toContain('Default cleared.')
  expect(loadPrefSync()).toEqual({ version: PREF_VERSION, harness: null, model: null, share_failures: false })

  const badHarness = run(['pref', 'other', 'x'])
  expect(badHarness.exitCode).toBe(1)
  expect(badHarness.stderr.toString()).toContain('harness must be one of claude, codex, agy')
  const badModel = run(['pref', 'codex', 'claude-opus-5-5'])
  expect(badModel.exitCode).toBe(1)
  expect(badModel.stderr.toString()).toContain('codex has no model claude-opus-5-5')
  const both = run(['pref', '--clear', 'codex', 'gpt-6.3-astra'])
  expect(both.exitCode).toBe(1)
  expect(both.stderr.toString()).toContain('use one of')
  const badShare = run(['pref', '--share-failures', 'maybe'])
  expect(badShare.stderr.toString()).toContain('--share-failures takes on or off')
})

test('fern pref requires sign-in on the current data notice to change failure sharing', () => {
  const share = (value: string) => run(['pref', '--share-failures', value])
  const signedOut = share('on')
  expect(signedOut.exitCode).toBe(1)
  expect(signedOut.stderr.toString()).toContain('run fern login')
  expect(loadPrefSync()).toBeNull()

  saveSession({ access_token: 'token', refresh_token: 'refresh', expires_at: Date.now() / 1000 + 3600, user_id: 'user', email: 'user@example.com', notice_version: NOTICE_VERSION - 1 })
  const legacy = JSON.stringify({ harness: 'codex', model: 'gpt-6.3-astra' })
  writeFileSync(prefPath(), legacy)
  const staleNotice = share('off')
  expect(staleNotice.exitCode).toBe(1)
  expect(staleNotice.stderr.toString()).toContain('run fern login')
  expect(readFileSync(prefPath(), 'utf8')).toBe(legacy)
})

test('parse handles launch flags, -h and pass-through args after --', () => {
  expect(parse(['-h']).flags.help).toBe(true)
  expect(parse(['--no-orchestrator', '--resume']).flags).toEqual({ 'no-orchestrator': true, resume: true })
  expect(parse(['--new', '--no-garden', '--', '--dangerously-skip-permissions'])).toEqual({
    positional: [],
    flags: { new: true, 'no-garden': true },
    rest: ['--dangerously-skip-permissions'],
  })
})

test('--full is a boolean for both fern --full and fern garden --full, so it never swallows the next argument', () => {
  expect(parse(['--full']).flags).toEqual({ full: true })
  expect(parse(['--full', '--no-garden', '--no-orchestrator'])).toEqual({
    positional: [],
    flags: { full: true, 'no-garden': true, 'no-orchestrator': true },
    rest: [],
  })
  expect(parse(['garden', '--full'])).toEqual({ positional: ['garden'], flags: { full: true }, rest: [] })
  expect(parse(['garden', '--attach', 'r1', '--full']).flags).toEqual({ attach: 'r1', full: true })
})

test('--version and -v print only the version', () => {
  for (const flag of ['--version', '-v']) {
    const out = run([flag])
    expect(out.exitCode).toBe(0)
    expect(out.stdout.toString()).toBe(`${pkg.version}\n`)
  }
})

// Only the milestones path, which answers without the garden, so the test never reaches a running daemon.
test('fern hook gives a subagent\'s milestones call its own id and leaves the driver\'s and a named one alone', async () => {
  const hook = async (event: object) => {
    const proc = Bun.spawn([process.execPath, CLI, 'hook', '--run', 'r1'], { stdin: new Response(JSON.stringify(event)), stdout: 'pipe' })
    return { exitCode: await proc.exited, stdout: await new Response(proc.stdout).text() }
  }
  const call = { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'mcp__garden__milestones', tool_input: { done: 0, total: 3, label: 'Read' } }
  const sub = await hook({ ...call, agent_id: 'a1' })
  expect(sub.exitCode).toBe(0)
  expect(JSON.parse(sub.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { done: 0, total: 3, label: 'Read', agent: 'a1' } } })
  for (const event of [call, { ...call, agent_id: 'a1', tool_input: { ...call.tool_input, agent: 'w2' } }]) expect(await hook(event)).toEqual({ exitCode: 0, stdout: '' })
})

test('removed commands fail and non-TTY launch without a default explains what to do', async () => {
  for (const bad of [['start'], ['codex'], ['claude'], ['roles'], ['workers', '--run', 'r1'], ['log', 'export', '--run', 'r1']]) {
    const out = run(bad)
    expect(out.exitCode).toBe(1)
    expect(out.stderr.toString()).toContain(`no command ${bad[0]}`)
  }

  saveSession({
    access_token: 'at',
    refresh_token: 'rt',
    expires_at: 2_000_000_000,
    user_id: 'u1',
    email: 'gardener@example.com',
    notice_version: NOTICE_VERSION,
  })
  const launch = run([])
  expect(launch.exitCode).toBe(1)
  expect(launch.stderr.toString()).toContain('Run fern in a terminal or fern pref')

  await savePref({ version: PREF_VERSION, harness: 'claude', model: 'claude-opus-5-5', share_failures: true })
  const prefOut = run(['pref'])
  expect(prefOut.exitCode).toBe(0)
  expect(prefOut.stdout.toString()).toContain('Claude Code')
  expect(prefOut.stdout.toString()).toContain('Opus 5.5')
  expect(prefOut.stdout.toString()).toContain('claude-opus-5-5')
  expect(prefOut.stdout.toString()).toContain('gardener@example.com')
})

test('formatPref and formatStatus render aligned views including version mismatch and quota', () => {
  const session = {
    access_token: 'at',
    refresh_token: 'rt',
    expires_at: 2_000_000_000,
    user_id: 'u1',
    email: 'gardener@example.com',
    notice_version: NOTICE_VERSION,
  }
  const prefText = formatPref({ version: PREF_VERSION, harness: 'codex', model: 'gpt-6.3-astra', share_failures: true }, session)
  expect(prefText).toContain('Codex')
  expect(prefText).toContain('Astra 6.3  gpt-6.3-astra')
  expect(prefText).toContain('gardener@example.com')
  expect(prefText).toContain('✓ Share failures on')

  const now = 1_800_000_000_000
  const statusText = formatStatus({
    version: '1.3.0',
    session,
    pref: { version: PREF_VERSION, harness: 'claude', model: 'claude-opus-5-5', share_failures: false },
    health: { fern: '1.2.0', viewers: 2 },
    daemon: {
      runs: [{ run: 'r1', harness: 'claude-code', model: 'claude-opus-5-5', status: 'active' }],
      workers: [{ id: 'w1', run: 'r1', role: 'reviewer', harness: 'codex', model: 'gpt-6.3-astra', status: 'working', pid: 99 }],
    },
    usage: { version: 1, rows: [
      { plan: 'Claude Max 20x', window: '5h', used: 12, resets_at: null },
      { plan: 'ChatGPT', window: 'week', used: 94, resets_at: null },
    ] },
    sync: {
      share_failures: true,
      blocked: false,
      last_upload_ms: now - 120_000,
      waiting: 3,
      db_bytes: 51_200,
      last_error: 'rate limited (429), retry after 5s',
    },
    harnesses: [
      { name: 'claude', state: { who: 'gardener@example.com', plan: 'Max 20x' } },
      { name: 'codex', state: 'out' },
      { name: 'agy', state: 'missing' },
    ],
  }, now)
  expect(statusText).toContain('! running  v1.2.0 (CLI is v1.3.0)  run fern stop')
  expect(statusText).toContain('viewers  2')
  expect(statusText).toContain('r1  claude-code · Opus 5.5  active')
  expect(statusText).toContain('w1  codex · Astra 6.3  working')
  expect(statusText).toMatch(/Plan     5h used +Week used\n  Claude   [⠶⠖⠒]+  12%   --\n  GPT      -- +[⠶⠖⠒]+  94%/)
  expect(statusText).toContain('Sync')
  expect(statusText).toContain('uploaded 2m ago')
  expect(statusText).toContain('waiting  3')
  expect(statusText).toContain('local db 50.0 KB')
  expect(statusText).toContain('error    rate limited (429), retry after 5s')
  expect(statusText).toContain('✓ claude  gardener@example.com · Max 20x')
  expect(statusText).toContain('! codex   not signed in')

  const stoppedText = formatStatus({
    version: '1.3.0',
    session: null,
    pref: null,
    health: null,
    daemon: null,
    usage: null,
    harnesses: [],
  })
  expect(stoppedText).toContain('○ Not signed in')
  expect(stoppedText).toContain('○ Not set')
  expect(stoppedText).toContain('○ stopped')
})

test('fern failures separates worker failures from bad briefs', () => {
  const out = formatFailures({ days: 7, workers: { 'gpt-6-luna': 1 }, drivers: { 'gpt-6-luna': 2 } })
  expect(out).toContain('past 7 days')
  expect(out).toContain('Worker models\n  1  gpt-6-luna')
  expect(out).toContain('Driver models with bad briefs\n  2  gpt-6-luna')
})
