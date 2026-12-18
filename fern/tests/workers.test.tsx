import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

function setup(on: On, env: Record<string, string>) {
  const clock = mock.clock(on)
  mock.env(on, { FERN_UPDATE_CHECK: '0', FERN_CLI: '["bun","fern.ts"]', ...env })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('command.list', () => ({ value: [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__fern__${e.name}` } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  const logs: string[] = []
  on('ui.log', (_, e) => (logs.push(e.text), { value: undefined }))
  return { clock, logs }
}

const start = { cwd: '/work', surface: 'terminal', isInteractive: true } as const

test('the driver wakes through plugin prompts, one per result across split and joined writes', async ($, on) => {
  const { clock, logs } = setup(on, { FERN_RUN: 'r1' })
  const calls: (readonly string[])[] = []
  const prompts: unknown[] = []
  on('process.spawn', async function* (_, e) {
    calls.push(e.argv)
    yield { stream: 'stdout', text: '\n' }
    await clock.sleep(500)
    yield { stream: 'stdout', text: '{"worker":"w1","status":"idle","reply":"first' }
    yield { stream: 'stdout', text: '\\nreply"}\n{"worker":"w2","status":"failed","error":"bad exit"}\n' }
    yield { stream: 'stdout', text: '{"worker":"w3","status":"stopped"}\n{"worker":"w1","status":"idle","reply":"second"}\n' }
    return { value: { code: 1, signal: null } }
  })
  on('prompt.submit', (_, e) => {
    prompts.push([e.text, e.wait, e.origin.kind])
    if (e.text.includes('w2')) return { drop: 'blocked' }
    return { text: e.text, origin: e.origin }
  })
  await $.session.start(start)
  await clock.settle()
  expect(calls).toEqual([['bun', 'fern.ts', 'workers', '--run', 'r1']])
  expect(prompts).toEqual([])
  await clock.advance(500)
  expect(prompts).toEqual([
    ['Garden worker w1 (idle)\nfirst\nreply', false, 'plugin'],
    ['Garden worker w2 (failed)\nbad exit', false, 'plugin'],
    ['Garden worker w3 (stopped)', false, 'plugin'],
    ['Garden worker w1 (idle)\nsecond', false, 'plugin'],
  ])
  expect(logs.join('\n')).toContain('blocked')
  expect(logs.join('\n')).toContain('Worker stream closed')
})

for (const [name, env, isInteractive] of [
  ['a worker', { FERN_RUN: 'r2', FERN_AGENT: 'w3' }, true],
  ['a standalone session', {}, true],
  ['a headless session', { FERN_RUN: 'r3' }, false],
] as const) {
  test(`${name} never subscribes to driver results`, async ($, on) => {
    const { clock } = setup(on, env)
    let calls = 0
    on('process.spawn', async function* () {
      calls++
      return { value: { code: 1, signal: null } }
    })
    await $.session.start({ ...start, isInteractive })
    await clock.settle()
    expect(calls).toBe(0)
  })
}
