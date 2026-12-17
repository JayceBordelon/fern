import { expect, mock, test } from 'bun:test'
import { ensureDaemon } from '../daemon'
import { HOST } from '../paths'

function serve(health: () => Response) {
  return Bun.serve({
    hostname: HOST,
    port: 0,
    fetch: req => new URL(req.url).pathname === '/health' ? health() : new Response(null, { status: 404 }),
  })
}

test('a running daemon answers without a spawn', async () => {
  const server = serve(() => Response.json({ fern: '1.1.0' }))
  const launch = mock(async () => {})
  try {
    await ensureDaemon({ url: server.url.origin, launch })
    expect(launch).not.toHaveBeenCalled()
  } finally {
    server.stop(true)
  }
})

test('start once and wait until the daemon is ready', async () => {
  let ready = false
  const server = serve(() => ready ? Response.json({ fern: '1.1.1', note: 'ready' }) : new Response(null, { status: 503 }))
  const launch = mock(async () => {
    setTimeout(() => { ready = true }, 50)
  })
  try {
    expect(await ensureDaemon({ url: server.url.origin, launch })).toBe('ready')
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
