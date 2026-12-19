// Async SQLite client backed by a dedicated Bun Worker. Every read and write crosses a message channel
// so the daemon's event loop never waits on SQLite I/O.
import type { OutboxKind } from './outbox'
import type { MemorySyncRow, OutboxBatch, Snapshot, WorkerReq, WorkerRes } from './store-worker'
import type { Agent, Event, Msg, Run } from './types'

export const RETENTION_MS = 24 * 60 * 60 * 1000
export type { MemorySyncRow, OutboxBatch, OutboxKind, Snapshot }

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

export class Store {
  private worker: Worker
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
    void this.call<null>('open', path).catch(() => {})
  }

  private call<T>(op: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('store is closed'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.worker.postMessage({ id, op, args } satisfies WorkerReq)
    })
  }

  write(msgs: readonly Msg[], queueTraces = false): Promise<Msg[]> {
    return this.call<Msg[]>('write', msgs, queueTraces)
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

  snapshot(seq: number): Promise<Snapshot> {
    return this.call<Snapshot>('snapshot', seq)
  }

  prune(now: number): Promise<void> {
    return this.call<void>('prune', now)
  }

  enqueueOutbox(kind: OutboxKind, payload: string, createdMs = Date.now()): Promise<number> {
    return this.call<number>('enqueueOutbox', kind, payload, createdMs)
  }

  claimBatch(kind: OutboxKind, limit: number): Promise<OutboxBatch | null> {
    return this.call<OutboxBatch | null>('claimBatch', kind, limit)
  }

  ackBatch(batchId: string): Promise<number> {
    return this.call<number>('ackBatch', batchId)
  }

  clearOutbox(kind: OutboxKind): Promise<number> {
    return this.call<number>('clearOutbox', kind)
  }

  outboxCount(kind?: OutboxKind): Promise<number> {
    return this.call<number>('outboxCount', kind)
  }

  memoryList(): Promise<MemorySyncRow[]> {
    return this.call<MemorySyncRow[]>('memoryList')
  }

  memoryUpsert(row: MemorySyncRow): Promise<void> {
    return this.call<void>('memoryUpsert', row)
  }

  memoryDelete(id: string): Promise<void> {
    return this.call<void>('memoryDelete', id)
  }

  getMeta(key: string): Promise<string | null> {
    return this.call<string | null>('getMeta', key)
  }

  setMeta(key: string, value: string): Promise<void> {
    return this.call<void>('setMeta', key, value)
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
