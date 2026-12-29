// The scripted daemon of the old page is plain JavaScript. These are the parts that the tests touch.
declare module "*/session-daemon.js" {
  type Fields = Record<string, any>
  export const fault: (code: string, message: string, more?: Fields) => Fields
  export class Daemon {
    constructor(scene?: string)
    [name: string]: any
    calls: Fields[]
    rows: Fields[]
    items: Fields[]
    tasks: Map<string, Fields>
    refuse: Record<string, Fields | undefined>
    invoke(name: string, args?: Fields): Promise<any>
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
declare module "*/sidebar-page.mjs" {
  export const bridge: (...args: unknown[]) => void
}
