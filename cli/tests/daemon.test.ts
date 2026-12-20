import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../../package.json'
import { Daemon, ensureDaemon, formatStop, stopDaemon } from '../daemon'
import { HOST } from '../paths'
import { Usage } from '../usage'
import { groupAlive } from '../workers'

function serve(health: () => Response) {
  return Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: req => new URL(req.url).pathname === '/health' ? health() : new Response(null, { status: 404 }),
  })
}

test('a running daemon answers without a spawn', async () => {
  const server = serve(() => Response.json({ fern: '1.1.1', viewers: 2 }))
  const launch = mock(async () => {})
  try {
    expect((await ensureDaemon({ url: server.url.origin, launch })).viewers).toBe(2)
    expect(launch).not.toHaveBeenCalled()
  } finally {
    server.stop(true)
  }
})

test('only an older, idle daemon is replaced, once it stops answering', async () => {
  let version = '1.0.0'
  let workers: unknown = null
  let stops = 0
  let online = true
  const server = Bun.serve({
    hostname: HOST, port: 0,
    fetch(req) {
      switch (new URL(req.url).pathname) {
        case '/status': return Response.json({ workers })
        case '/stop':
          stops++
          setTimeout(() => { online = false }, 50)
          return new Response(null, { status: 204 })
        default: return online ? Response.json({ fern: version }) : new Response(null, { status: 503 })
      }
    },
  })
  const launch = mock(async () => {
    expect(online).toBe(false)
    version = pkg.version
    online = true
  })
  const ensure = () => ensureDaemon({ url: server.url.origin, launch })
  try {
    for (workers of [null, [{}], [{ status: 'working', pid: null }], [{ status: 'idle', pid: 123 }]]) await ensure()
    workers = [{ status: 'idle', pid: null }]
    for (version of [pkg.version, '999.0.0']) await ensure()
    expect(stops).toBe(0)
    version = '1.0.0'
    expect((await ensure()).fern).toBe(pkg.version)
    expect(stops).toBe(1)
    expect(launch).toHaveBeenCalledTimes(1)
  } finally {
    server.stop(true)
  }
})

test('start once and wait until the daemon is ready', async () => {
  let ready = false
  const server = serve(() => ready ? Response.json({ fern: '1.1.1', note: 'ready', viewers: 0 }) : new Response(null, { status: 503 }))
  const launch = mock(async () => {
    setTimeout(() => { ready = true }, 50)
  })
  try {
    expect(await ensureDaemon({ url: server.url.origin, launch })).toMatchObject({ note: 'ready', viewers: 0 })
    expect(launch).toHaveBeenCalledTimes(1)
  } finally {
    server.stop(true)
  }
})

test('an unrelated service times out with the chosen limit and no second spawn', async () => {
  const server = serve(() => Response.json({ ok: true }))
  const launch = mock(async () => {})
  try {
    await expect(ensureDaemon({ url: server.url.origin, launch, timeoutMs: 100 })).rejects.toThrow('within 100 ms')
    expect(launch).toHaveBeenCalledTimes(1)
  } finally {
    server.stop(true)
  }
})

test('stopDaemon kills worker process trees, closes viewer streams, stops the daemon and is idempotent', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fern-stop-'))
  const before = process.env.FERN_HOME
  process.env.FERN_HOME = home
  const which = spyOn(Bun, 'which').mockImplementation(name => join(home, name))
  // A worker that spawns a grandchild process and records its PID.
  writeFileSync(join(home, 'codex'), `#!/bin/sh
sleep 30 &
echo $! > "$FERN_HOME/grandchild.pid"
wait
`, { mode: 0o755 })

  const usage = new Usage(() => null)
  usage.available = async () => ({ codex: [] })
  const daemon = new Daemon({}, ':memory:', usage, () => {})
  const [, mcp] = daemon.listen(null, { otlp: 0, mcp: 0 })
  const url = mcp!.url.origin

  try {
    // Open a viewer stream and start a worker on the scratch daemon.
    const stream = await fetch(`${url}/stream?after=0`)
    const reader = stream.body!.getReader()

    const startRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'x-fern-run': 'r1', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worker_start', arguments: { task: 'quick', title: 'Hold process', prompt: 'hold' } } }),
    })
    expect(startRes.ok).toBe(true)

    // Wait for grandchild PID file.
    const pidFile = join(home, 'grandchild.pid')
    const wait = Date.now() + 2000
    let grandchild = 0
    while (Date.now() < wait) {
      try {
        grandchild = Number(readFileSync(pidFile, 'utf8').trim())
        if (grandchild > 0) break
      } catch {}
      await Bun.sleep(20)
    }
    expect(grandchild).toBeGreaterThan(0)

    // GET /status reports the live run and worker with harness, model, status and pid.
    const status = await (await fetch(`${url}/status`)).json() as {
      runs: Array<{ run: string; status: string }>
      workers: Array<{ id: string; harness: string; model: string; status: string; pid: number | null }>
    }
    expect(status.runs).toEqual([expect.objectContaining({ run: 'r1', status: 'active' })])
    expect(status.workers).toEqual([expect.objectContaining({ id: 'w1', harness: 'codex', model: 'gpt-6-luna', status: 'working' })])
    const workerPid = status.workers[0]!.pid!
    expect(groupAlive(workerPid)).toBe(true)

    const upgrade = await fetch(`${url}/stop`, {
      method: 'POST', headers: { 'x-fern-stop': '1', 'x-fern-if-idle': pkg.version },
    })
    expect(upgrade.status).toBe(409)
    expect(groupAlive(workerPid)).toBe(true)

    // Stop everything on the scratch daemon.
    const result = await stopDaemon({ url })
    expect(result).toEqual({ running: true, workers: 1, viewers: 1 })

    // Viewer stream closed cleanly, port no longer listens, and grandchild is dead.
    let done = false
    while (!done) {
      const next = await reader.read()
      done = next.done
    }
    expect(done).toBe(true)
    expect(groupAlive(workerPid)).toBe(false)
    expect(() => process.kill(grandchild, 0)).toThrow()
    expect(await fetch(`${url}/health`).then(() => true, () => false)).toBe(false)

    // Second call is idempotent when nothing listens.
    const again = await stopDaemon({ url })
    expect(again).toEqual({ running: false, workers: 0, viewers: 0 })
    const saved = process.env.NO_COLOR
    process.env.NO_COLOR = '1'
    try {
      expect(formatStop(result)).toBe('  ✓ Stopped daemon, 1 worker and 1 viewer.')
      expect(formatStop(again)).toBe('  ○ Nothing running.')
    } finally {
      if (saved === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = saved
    }
  } finally {
    which.mockRestore()
    if (before === undefined) delete process.env.FERN_HOME
    else process.env.FERN_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
})

test('an attached stream replays only its run and detaches on cancel', async () => {
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {})
  try {
    for (const run of ['other', 'wanted']) {
      await daemon.take(daemon.ingest.hook({ session_id: run, hook_event_name: 'SessionStart', source: 'clear' }, run, Date.now()))
    }
    const response = await daemon.http(new Request('http://localhost/stream?run=wanted'))
    const reader = response.body!.getReader()
    let data = ''
    while (!data.includes('"event"')) {
      const { value, done } = await reader.read()
      if (done) break
      data += typeof value === 'string' ? value : new TextDecoder().decode(value)
    }
    expect(data).toContain('wanted')
    expect(data).not.toContain('other')
    await reader.cancel()
    const health = await daemon.http(new Request('http://localhost/health'))
    expect(await health.json()).toMatchObject({ viewers: 0 })
  } finally {
    await daemon.stop()
  }
})

test('a viewer attaching mid-replay gets each milestone update once, in order', async () => {
  const daemon = new Daemon({}, ':memory:', new Usage(() => null), () => {})
  const seen: number[] = []
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const update = (done: number) => ({ milestone: { run_id: 'r1', agent_id: 'w1', done, total: 3, label: 'Step' } })
  try {
    await daemon.take(daemon.ingest.hook({ session_id: 's1', hook_event_name: 'SessionStart', source: 'clear' }, 'r1', Date.now()))
    await daemon.take([update(0)])
    daemon.subscribe(msg => { if ('milestone' in msg) seen.push(msg.milestone.done) }, 0, null, () => {}, () => gate)
    await daemon.take([update(1)])
    await daemon.take([update(2)])
    release()
    for (let wait = 0; wait < 100 && seen.length < 3; wait++) await Bun.sleep(5)
    await Bun.sleep(20)
    expect(seen).toEqual([0, 1, 2])
  } finally {
    await daemon.stop()
  }
})

test('listening starts no quota helper until something asks for quotas', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fern-listen-'))
  const before = process.env.FERN_HOME
  process.env.FERN_HOME = home
  const find = mock(() => null)
  const daemon = new Daemon({}, ':memory:', new Usage(find), () => {})
  const [, mcp] = daemon.listen(null, { otlp: 0, mcp: 0 })
  try {
    await Bun.sleep(50)
    expect(find).not.toHaveBeenCalled()
    expect(await (await fetch(`${mcp!.url.origin}/usage`)).json()).toEqual({ version: 1, rows: [] })
  } finally {
    await daemon.stop()
    if (before === undefined) delete process.env.FERN_HOME
    else process.env.FERN_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
})
