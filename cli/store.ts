// Async SQLite client backed by a dedicated Bun Worker. Every read and write crosses a message channel
// so the daemon's event loop never waits on SQLite I/O.
import type { DoingStep } from './failures'
import type { OutboxRow, WorkerReq, WorkerRes } from './store-worker'
import type { Agent, Event, Msg, ReplayEvent, Run } from './types'

export const RETENTION_MS = 24 * 60 * 60 * 1000
export type { OutboxRow }

// Shared by SQLite pruning and the daemon's in-memory pruning.
export function runExpired(startedMs: number, latestEventMs: number | null, cutoff: number) {
  return startedMs < cutoff && (latestEventMs === null || latestEventMs < cutoff)
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

export class Store {
  private worker: Worker
  private readonly ready: Promise<null>
  private nextId = 1
  private pending = new Map<number, Pending>()
  private closed = false

  constructor(path: string) {
    this.worker = new Worker(new URL('./store-worker.ts', import.meta.url).href)
    this.worker.onmessage = (event: MessageEvent<WorkerRes>) => {
      const msg = event.data
      const entry = this.pending.get(msg.id)
      if (entry === undefined) return
      this.pending.delete(msg.id)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error))
    }
    this.worker.onerror = (event: ErrorEvent) => {
      const error = new Error(event.message || 'store worker failed')
      for (const entry of this.pending.values()) entry.reject(error)
      this.pending.clear()
    }
    this.ready = this.send<null>('open', path)
    void this.ready.catch(() => {})
  }

  private call<T>(op: string, ...args: unknown[]): Promise<T> {
    return this.ready.then(() => this.send<T>(op, ...args))
  }

  private send<T>(op: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('store is closed'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.worker.postMessage({ id, op, args } satisfies WorkerReq)
    })
  }

  write(msgs: readonly Msg[]): Promise<Msg[]> {
    return this.call<Msg[]>('write', msgs)
  }

  runs(): Promise<Run[]> {
    return this.call<Run[]>('runs')
  }

  agents(): Promise<Agent[]> {
    return this.call<Agent[]>('agents')
  }

  eventsAfter(seq: number): Promise<Event[]> {
    return this.call<Event[]>('eventsAfter', seq)
  }

  replayStart(run: string | null) {
    return this.call<{ runs: Run[]; agents: Agent[]; last: number }>('replayStart', run)
  }

  replayPage(after: number, last: number, run: string | null) {
    return this.call<ReplayEvent[]>('replayPage', after, last, run)
  }

  prune(now: number, keep: readonly string[] = []): Promise<void> {
    return this.call<void>('prune', now, keep)
  }

  agentTrace(run: string, agent: string, startMs: number): Promise<{ harness_version: string | null; doing: DoingStep[] }> {
    return this.call<{ harness_version: string | null; doing: DoingStep[] }>('agentTrace', run, agent, startMs)
  }

  enqueueOutbox(user: string, id: string, payload: string, createdMs = Date.now()): Promise<number> {
    return this.call<number>('enqueueOutbox', user, id, payload, createdMs)
  }

  outboxBatch(user: string, limit: number): Promise<OutboxRow[]> {
    return this.call<OutboxRow[]>('outboxBatch', user, limit)
  }

  clearOutbox(user: string, through = Number.MAX_SAFE_INTEGER): Promise<number> {
    return this.call<number>('clearOutbox', user, through)
  }

  outboxCount(user: string): Promise<number> {
    return this.call<number>('outboxCount', user)
  }

  dbSize(): Promise<number> {
    return this.call<number>('dbSize')
  }

  async close(): Promise<void> {
    if (this.closed) return
    try {
      await this.call<null>('close')
    } finally {
      this.closed = true
      for (const entry of this.pending.values()) entry.reject(new Error('store is closed'))
      this.pending.clear()
      this.worker.terminate()
    }
  }
}
