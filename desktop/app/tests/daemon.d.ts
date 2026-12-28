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
