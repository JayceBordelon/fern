// The scripted daemon is plain JavaScript. These are the parts that the tests touch.
declare module "*/session-daemon.js" {
  type Fields = Record<string, any>
  type Row = import("../src/bridge/data").Row
  type TaskRow = import("../src/bridge/data").TaskRow
  type AgentMessage = import("../src/bridge/data").AgentMessage
  export const fault: (code: string, message: string, more?: Fields) => Fields
  export class Daemon {
    constructor(scene?: string)
    [name: string]: any
    calls: Fields[]
    rows: Row[]
    items: Fields[]
    mail: AgentMessage[]
    open: Map<number, Fields>
    seq: number
    run: string
    tasks: Map<string, Partial<TaskRow>>
    steps: Record<string, [done: number, total: number, label: string]>
    waits: Record<string, string>
    refuse: Record<string, Fields | undefined>
    emit(name: string, payload: unknown): void
    connect(emit: (name: never, payload: never) => void): void
    workspace: string
    earlier: (Fields & { rows: Row[] })[]
    now(): number
    later(ms: number, act: () => void): void
    begin(row: Fields): void
    store(row: Fields): Fields
    delta(id: string, text: string): void
    finish(status?: string, more?: Fields): void
    waiting(hold?: string): void
    writes(texts: readonly string[]): void
    wrote(end: { model: string; text: string } | { reason: string }): void
    briefs(): void
    briefed(end: { text: string; why?: string }): void
    starts(): void
    started(end?: { reason?: string }): void
    leads(): void
    write(text: string, then?: () => void, id?: string): void
    received(message: Fields): void
    request(event: Fields): void
    row(kind: string, data: Fields): void
    handle(body: Fields): unknown
    restart(body?: Fields): unknown
    invoke(name: string, args?: unknown): Promise<any>
  }
}
declare module "*/chromium.mjs" {
  export const chrome: string | undefined
  export const limits: { test: number; wait: number }
  export function browser(t: { after: (end: () => Promise<void>) => void }, chrome: string | undefined, html: string, width: number, height: number, reduce: boolean): Promise<{
    evaluate(expression: string): Promise<unknown>
    send(method: string, params: object): Promise<unknown>
    until(condition: string, value?: string): Promise<unknown>
  }>
}
