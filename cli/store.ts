// Async SQLite client backed by a dedicated Bun Worker. Every read and write crosses a message channel
// so the daemon's event loop never waits on SQLite I/O.
import type { Evaluation, TaskInfo, Verdict } from './outbox'
import type { MemorySyncRow, OutboxRow, Snapshot, WorkerReq, WorkerRes } from './store-worker'
import type { Agent, Event, Msg, Run } from './types'

export const RETENTION_MS = 24 * 60 * 60 * 1000
export type { MemorySyncRow, OutboxRow, Snapshot }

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
    return this.call<Event[]>('replayPage', after, last, run)
  }

  snapshot(seq: number): Promise<Snapshot> {
    return this.call<Snapshot>('snapshot', seq)
  }

  prune(now: number): Promise<void> {
    return this.call<void>('prune', now)
  }

  task(run: string, agent: string, verdict: Verdict['verdict']): Promise<TaskInfo> {
    return this.call<TaskInfo>('task', run, agent, verdict)
  }

  enqueueOutbox(user: string, row: Evaluation, createdMs = Date.now()): Promise<number> {
    return this.call<number>('enqueueOutbox', user, row, createdMs)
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

  memoryList(): Promise<MemorySyncRow[]> {
    return this.call<MemorySyncRow[]>('memoryList')
  }

  memoryUpsert(row: MemorySyncRow): Promise<void> {
    return this.memoryBatch([row])
  }

  memoryBatch(rows: (MemorySyncRow | string)[]): Promise<void> {
    return this.call<void>('memoryBatch', rows)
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
