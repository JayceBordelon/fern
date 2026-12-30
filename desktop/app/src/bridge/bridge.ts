// The only module that talks to the Rust shell. Tests hand the app another `Bridge`.
import { renamed } from "../product"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import type {
  AgentMessage, Awake, ChangedFiles, ChatInfo, Connections, ConsoleEvent, Document, Failure, Harness, Impact, LedgerBody,
  LedgerRow, LiveStatus, MemoryBody, MemoryChange, MemoryList, Recalled, RosterRow, Row, SessionBody, SessionEvent, StoredChat, ViewRequest,
} from "./data"

type Reply<Args, Result> = { args: Args; result: Result }
type Shell = { key: number; workspace: string; cols: number; rows: number; mode: string; driver: string; model: string; effort: string }

// Every command of the shell with its arguments and its result. A new command needs one line here.
export interface Commands {
  chat_info: Reply<undefined, ChatInfo>
  signed_in: Reply<undefined, boolean>
  // The email is for the window alone.
  account: Reply<undefined, { email: string } | null>
  // Ends once the browser has come back, and rejects with a reason to show.
  sign_in: Reply<undefined, null>
  sign_in_cancel: Reply<undefined, null>
  sign_out: Reply<undefined, null>
  session_open: Reply<undefined, null>
  session: Reply<{ body: SessionBody }, SessionResult>
  follow: Reply<{ run: string }, null>
  choose_workspace: Reply<undefined, string | null>
  view_load: Reply<{ request: ViewRequest }, Document>
  view_reveal: Reply<{ request: ViewRequest; browser: boolean }, null>
  code_files: Reply<{ run: string; author: string | null }, ChangedFiles[]>
  code_preview: Reply<{ run: string; author: string; path: string; side: "diff" | "file" | "base" }, string>
  local_data: Reply<
    { workspace: string; area: "ledger"; body: LedgerBody } | { workspace: string; area: "memory"; body: MemoryBody },
    LocalResult
  >
  open_notes: Reply<undefined, null>
  discover_connections: Reply<{ workspace: string; harness: Harness }, Connections>
  recent_failures: Reply<undefined, Failure[]>
  render_failed: Reply<{ driver: string }, null>
  open_reference: Reply<{ href: string }, null>
  open_page: Reply<{ page: string }, null>
  awake: Reply<{ mode?: string }, Awake>
  results: Reply<{ on?: boolean }, { on: boolean }>
  dock_icon: Reply<{ mode: string | null }, string | null>
  translated: Reply<undefined, boolean>
  download_native: Reply<undefined, null>
  console_open: Reply<{ options: Shell }, null>
  console_input: Reply<{ key: number; data: string }, null>
  console_resize: Reply<{ key: number; cols: number; rows: number }, null>
  console_close: Reply<{ key: number }, null>
}

// Every event of the shell with its payload.
export interface Events {
  "session-event": SessionEvent
  "live-row": RosterRow
  "live-msg": { run: string; replay: boolean; msg: AgentMessage }
  "live-connection": { run: string; status: LiveStatus }
  "launched-again": string | null
  "console-event": ConsoleEvent
}

// These two commands answer each operation differently, so whoever asks knows what comes back.
export type SessionResult = { rows?: Row[]; more?: boolean; chats?: StoredChat[] } | null
export type LocalResult =
  | MemoryList
  | Recalled
  | Impact
  | MemoryChange
  | { items?: LedgerRow[]; events?: LedgerRow[] }
  | { cancelled?: boolean; count?: number }
  | null

export type Command = keyof Commands
type Args<Name extends Command> = Commands[Name]["args"] extends undefined ? [] : [args: Commands[Name]["args"]]

export interface Bridge {
  invoke<Name extends Command>(name: Name, ...args: Args<Name>): Promise<Commands[Name]["result"]>
  listen<Name extends keyof Events>(name: Name, handle: (payload: Events[Name]) => void): Promise<() => void>
}

// Why the shell or the daemon refused. `offline` means that nobody answered, every other code is a no.
export class BridgeError extends Error {
  readonly code: string | undefined
  readonly agents: { id: string; title: string; state: string }[] | undefined

  constructor(reason: unknown) {
    const { message, code, agents } = (typeof reason === "object" && reason ? reason : {}) as Partial<BridgeError>
    super(renamed(String(message ?? reason)))
    this.name = "BridgeError"
    this.code = code
    this.agents = agents
  }

  // The page and the app show the reason alone.
  override toString() {
    return this.message
  }
}

export const failure = (reason: unknown) => (reason instanceof BridgeError ? reason : new BridgeError(reason))

export const tauri: Bridge = {
  invoke: (name, ...args) =>
    invoke<never>(name, args[0]).catch((reason) => {
      throw failure(reason)
    }),
  listen: (name, handle) => listen<never>(name, ({ payload }) => handle(payload)),
}
