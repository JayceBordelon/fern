// The data that crosses the bridge. Rust checks what it reads and writes, so these types describe its replies.
export type Harness = "codex" | "claude" | "agy"
export type Effort = "low" | "medium" | "high" | "xhigh" | "max"

export interface Model {
  id: string
  name: string
  harness: Harness
  efforts: string[]
  defaultEffort: string
}

export interface ChatInfo {
  models: Model[]
  workspace: string | null
  problem: string | null
  handoff: HandoffTexts
}

export interface HandoffTexts {
  declined?: string
  reply?: string
}

export interface Route {
  driver: Harness
  model: string
  effort: string
  workspace: string | null
}

// Which message of an agent started a turn.
export interface Cause {
  from: string
  kind: string
  status?: string | null
}

export type CallStatus = "inProgress" | "completed" | "failed" | "declined" | "interrupted" | "unknown"

export interface Source {
  title: string
  url: string
}

// One message or tool call of a turn. An update can leave out what has not changed.
export interface Item {
  id: string
  role?: "user" | "assistant" | "activity"
  text?: string
  kind?: string
  action?: string
  target?: string
  report?: string
  worker?: string
  model?: string
  error?: string
  status?: string
  more?: number
  durationMs?: number
  exitCode?: number
  args?: unknown[]
  sources?: unknown[]
}

export interface Step {
  step: string
  status: "pending" | "inProgress" | "completed"
}

export type CommandStatus = "running" | "stopping" | "stopped" | "interrupted" | "failed" | "done"

export interface CommandRow {
  type: "command"
  seq?: number
  id: string
  command: string
  status: CommandStatus | string
  output: string
  code?: number | null
  cut?: number
  file?: string | null
  reason?: string | null
}

export interface TurnRow {
  type: "turn"
  id?: string
  from?: string
  text: string
  images: number
  model: string
  effort: string
  at_ms?: number
  cause?: Cause[] | null
  // How the message begins that this one corrects, and how many follow-ups became this one.
  corrects?: string
  joined?: number
}

export interface SaidRow {
  type: "said"
  id: string
  from?: string
  text: string
  images: number
  corrects?: string
  joined?: number
}

// Another model took the chat over. `text` is what it started from, and `why` says why Heldout had to write that.
export interface SwitchRow {
  type: "switch"
  id: string
  from: string
  to: string
  text: string
  why: string | null
}

export interface DoneRow {
  type: "done"
  status: "completed" | "failed" | "interrupted"
  message?: string | null
  ms?: number
  accepted?: boolean
}

export interface OutputEvent {
  type: "output"
  id: string
  text: string
  cut?: number
  file?: string | null
}

export interface ProgressEvent {
  type: "progress"
  id?: string
  phase?: string
  detail?: string
}

export interface UsageEvent {
  type: "usage"
  input?: number
  output?: number
}

// What a stored conversation holds and what the running turn adds to it.
export type Row = (
  | TurnRow
  | SaidRow
  | DoneRow
  | CommandRow
  | OutputEvent
  | ProgressEvent
  | UsageEvent
  | { type: "item"; item: Item }
  | { type: "delta"; id: string; text: string }
  | { type: "plan"; steps: Step[] }
  | { type: "quiet"; seconds: number | null }
  | { type: "note"; text: string }
  | SwitchRow
) & { seq?: number }

export interface QuestionOption {
  label: string
  description?: string
  preview?: string
}

// A question of the Orchestrator or a field of a form.
export interface Field {
  id: string
  question?: string
  label?: string
  header?: string
  type?: string
  required?: boolean
  multiSelect?: boolean
  options?: (string | QuestionOption)[]
}

export interface ApprovalRequest {
  type: "approval"
  request: number
  batch?: string
  kind?: string
  command?: string
  path?: string
  reason?: string
  session?: string
  note?: string
  stops?: boolean
  fields?: Field[]
}

export interface QuestionsRequest {
  type: "questions"
  request: number
  claude?: boolean
  batch?: string
  questions: Field[]
}

export type Prompt = ApprovalRequest | QuestionsRequest

export interface FollowUp {
  id: string
  text: string
  images?: number
  status?: string
  command?: boolean
  corrects?: string | null
  joined?: number
}

// Follow-ups that a model makes one message of.
export interface Join {
  ids: string[]
  state: "writing" | "ready" | "failed"
  model?: string
  text?: string
  reason?: string
}

export interface HandoffEvent {
  type: "handoff"
  request: number
  state: "ask" | "checking" | "running" | "done"
  id?: string
  driver?: Harness
  clients?: Harness[]
  client?: Harness
  server?: string
  operation?: string
  resource?: string
  recipient?: string
  arguments?: string
  routes?: Record<string, string>
  repeat?: boolean
  status?: string
  reason?: string
  other?: string
  tools?: string[]
  reply?: string
}

export interface Server {
  name: string
  status: string
  tools?: string[]
  plugin?: boolean
}

export interface Connections {
  harness?: Harness
  state?: string
  complete?: boolean
  checked_ms?: number
  workspace?: string
  rosetta?: boolean
  workers?: string
  plugins_unavailable?: boolean
  servers?: Server[]
}

export interface Trouble {
  message: string
  offer?: string[]
}

export interface SessionFrame extends Route {
  type: "session"
  run: string
  workspace_id?: string | null
  empty: boolean
  draft: string
  rows: Row[]
  more: boolean
}

export interface ViewRequest {
  run?: string
  agent?: string
  path?: string
  // The path starts at the root of the repository, and not where the chat or the agent did.
  rooted?: boolean
  view?: "file" | "diff" | "render"
  title?: string
  line?: number
  endLine?: number
  hunk?: number
}

// A chat that the daemon holds: the open one, and those that /restart closed.
export interface StoredChat {
  run: string
  // The first thing that the user wrote.
  title: string
  workspace: string | null
  // When its last row was stored, and when it was closed.
  at_ms: number
  closed_ms: number | null
}

export type SessionEvent =
  | SessionFrame
  | Row
  | { type: "offline" }
  | { type: "engine_wait" }
  | ({ type: "trouble" } & Trouble)
  | { type: "commands"; running: number }
  | { type: "waiting"; items: FollowUp[]; hold: string | null; join?: Join | null }
  | ({ type: "route" } & Route)
  | { type: "switching"; state: "waits" | "writes" | "starts" | null; from?: string; to?: string }
  | { type: "grants"; items: Grant[] }
  | { type: "learned" }
  | HandoffEvent
  | { type: "tools"; servers?: Connections | null; computer?: boolean }
  | Prompt
  | { type: "resolved"; request: number }
  | { type: "stopping" }
  | { type: "compaction"; state: string }
  | { type: "notice"; message: string; stopping?: boolean; approval?: boolean }
  | { type: "view_request"; request?: ViewRequest | null; replay?: boolean }

export interface Grant {
  text: string
  scope: string
}

export interface AgentRow {
  run_id: string
  agent_id: string
  parent_id?: string | null
  task_id?: string
  role?: string
  title?: string
  model?: string
  effort?: string
  effort_source?: string
  access?: string
  harness?: string
  workspace?: string
}

export interface Basis {
  kind: string
  text: string
}

export interface Criterion {
  id: string
  area?: string
  pass?: string
  check?: string
  basis?: Basis | null
  result?: string | null
  evidence?: string | null
  by?: string | null
  confirmed?: { by: string; evidence: string } | null
  follow_up?: string | null
  stale?: boolean
}

export interface Rubric {
  state: string
  by?: string
  passed: number
  total: number
  criteria: Criterion[]
  returns: { agent: string; failed: { id: string; follow_up?: string; evidence?: string }[] }[]
  changes: { id: string; action: string; old?: Criterion | null; by: string; reason: string }[]
  // When the Orchestrator graded it last.
  graded_ms?: number | null
}

export interface TaskRow {
  run_id: string
  task_id: string
  parent_task_id?: string | null
  created_by?: string | null
  claimed_by?: string | null
  chosen_by?: string | null
  state: string
  title?: string
  brief?: string
  result?: string | null
  reason?: string | null
  role?: string
  kind?: string
  model?: string
  effort?: string
  workspace?: string
  full_access?: boolean | null
  // A folder that Heldout kept for the task.
  folder?: string | null
  held?: boolean
  after?: string[]
  position?: number
  attempt?: number
  created_ms?: number
  finished_ms?: number | null
  rubric?: Rubric | null
}

export interface QueueRow {
  run_id: string
  paused?: string | null
  running?: number
  attempts?: number
}

export interface FileRow {
  run_id: string
  seq?: number
  agent_id: string
  path: string
  kind?: string
  ts_ms?: number
}

interface AgentSignal {
  run_id: string
  agent_id: string
  ts_ms?: number
}

// Every row has one key. It says what the row is about.
export interface RosterRow {
  agent?: AgentRow
  task?: TaskRow
  queue?: QueueRow
  file?: FileRow
  event?: AgentSignal & { seq?: number; kind: string; ok?: boolean | number | null; estimated_usd?: number | null }
  milestone?: AgentSignal & { done?: number; total?: number; label?: string }
  worker_state?: AgentSignal & { state: string; reason?: string | null }
  speech?: AgentSignal & { text: string }
}

export interface AgentMessage {
  seq: number
  kind: string
  from: string
  to: string
  text?: string
  run?: string
  ts_ms?: number
  re?: number | null
  status?: string | null
  asked?: number
  by?: string
  task?: string
  copy_of?: number | null
  closed?: boolean
  referred?: boolean
  escalated_from?: number | null
  recipients?: string[]
  rejected?: string[]
  replies_to?: number[]
}

export type LiveStatus = "connecting" | "live" | "disconnected"

export interface Failure {
  at: number
  harness: string
  stage: string
  code: string
  count: number
}

// How often the work of each model went wrong, by the id of the model.
export interface AgentFailures {
  // How far back it counts.
  days: number
  // Mistakes of its agents, and tasks that it described badly as the Orchestrator.
  agents: Readonly<Record<string, number>>
  briefs: Readonly<Record<string, number>>
}

export type ClientSignIn =
  | { state: "signed-in"; who?: string | null; plan?: string | null }
  | { state: "signed-out" }
  | { state: "missing" }
  // It gave no answer. The reason is one sentence.
  | { state: "failed"; reason: string }

export interface PlanLimit {
  // Antigravity counts its own models apart from the others.
  pool?: string | null
  window: "5h" | "week"
  // In percent.
  used: number
  // In milliseconds since 1970.
  resetsAt?: number | null
}

export interface ClientStatus {
  // Null until the first answer.
  signIn: ClientSignIn | null
  limits: readonly PlanLimit[]
}

// Only macOS has one.
export type DockIcon = "system" | "light" | "dark"

export interface Awake {
  mode: string
  lid: boolean
  state?: string | null
  note?: string | null
}

export interface ChangedFiles {
  // The folder of the repository, with as much of its path as tells it from the others. Its authors follow each other.
  project: string
  author: string
  files: Record<string, string>
  notice?: string | null
  removed?: boolean
}

// A file as the viewer shows it. Which fields are there depends on the kind.
export interface Document {
  kind: string
  title?: string
  // From the root of the repository.
  path?: string
  // Leads from there to the folder where the chat or the agent started, as in "web/".
  start?: string
  agent?: string
  reveal?: boolean
  text?: string
  encoding?: string
  clipped?: boolean
  size?: number
  data?: string
  hex?: string
  type?: string
  notice?: string
  total?: number
  partial?: boolean
  // The rows of a spreadsheet.
  rows?: string[][]
  entries?: [name: string, size: number][]
}

export interface MemorySource {
  kind: string
  // The client and model that saved it, when kind is model.
  author?: string
  at: number
  edited?: number
}

export interface Quote {
  quote: string
  at: number
}

export interface Note {
  id: string
  text: string
  scope: "workspace" | "everywhere"
  stage: string
  enabled?: boolean
  always?: boolean
  helpful?: boolean | null
  source: MemorySource
  // The state of its file, which an edit names. Lists and changed notes have it.
  version?: string
  for?: Quote[]
  against?: Quote[]
  conflicts?: { text: string; scope?: "workspace" | "everywhere" }[]
}

export interface Suggestion extends Omit<Note, "source"> {
  source?: MemorySource
  ready: boolean
  days: number
}

export interface UnusedFile {
  file: string
  reason: string
}

export interface MemoryList {
  recall: boolean
  learning: boolean
  // Whether the Orchestrator may save notes.
  saves: boolean
  items?: Note[]
  suggestions?: Suggestion[]
  // Files in the folder of the notes that are not used.
  unreadable?: UnusedFile[]
}

export interface RecalledNote {
  id: string
  text: string
  tokens: number
  why?: string[]
  overrides?: string[]
  source?: MemorySource
  scope?: "workspace" | "everywhere"
}

export interface Recalled {
  recall: boolean
  tokens: number
  heading: string
  items: RecalledNote[]
}

export interface MemoryChange {
  refused?: { message: string }
  conflicts?: { text: string; scope: "workspace" | "everywhere" }[]
  item?: Note
  // The note as it is now, if it changed after an edit began. Nothing was saved.
  changed?: Note
  // The files that a reset left, because they cannot be used.
  kept?: UnusedFile[]
}

export interface Impact {
  learning: boolean
  weeks: {
    offered: number
    included: number
    skipped: number
    helpful: number
    unhelpful: number
    estimated_added_tokens: number
  }[]
}

export type MemoryBody =
  | { op: "list" }
  | { op: "recall"; query: string; stage: string }
  | { op: "impact" }
  | { op: "impact_record"; outcome: string; tokens: number }
  | { op: "feedback"; id: string; kind: "helpful" | "unhelpful" | "none" }
  | { op: "save"; id?: string; version?: string; text?: string; scope?: string; always?: boolean; enabled?: boolean; resolve?: string }
  | { op: "forget" | "reject"; id: string }
  | { op: "confirm"; id: string; resolve?: string }
  | { op: "settings"; recall?: boolean; learning?: boolean; saves?: boolean }
  | { op: "reset"; scope: "corrections" | "workspace" | "all" }

export interface LedgerRow {
  seq?: number
  kind?: string
  tool?: string
  status?: string
  ts_ms?: number
  recv_ms?: number
  harness?: string
  model?: string
  agent_id?: string
}

export type LedgerBody =
  | { op: "search"; query: string; after: number; limit: number }
  | { op: "export"; query: string }
  | { op: "delete" }

export type SessionBody =
  | { op: "send"; id: string; text: string; wire?: string; offered?: boolean; images?: string[]; now?: boolean; corrects?: string }
  | { op: "command"; id: string; text: string }
  | { op: "stop" | "resume" | "replace" | "chats" }
  // `cancel` ends what the agents still do.
  | { op: "restart"; cancel?: boolean }
  | { op: "stop_command"; id?: string }
  | { op: "answer"; request: number; allow: boolean; choice?: string; answers?: Record<string, string> }
  | { op: "route"; model?: string; effort?: string; workspace?: string }
  // Another model takes over. `now` goes on without what it waits for.
  | { op: "switch"; model?: string; effort?: string; now?: boolean; cancel?: boolean }
  // Why models cannot start.
  | { op: "models" }
  | { op: "draft"; text: string; number: number }
  // Without a run, the open chat.
  | { op: "page"; before?: number; run?: string }
  | { op: "edit"; id: string; text?: string; cancel?: boolean }
  | { op: "remove" | "again" | "split"; id: string }
  // `ids` starts a join, `text` takes the result as the message `id`, and `cancel` leaves the messages as they are.
  | { op: "join"; ids?: string[]; id?: string; text?: string; cancel?: boolean }
  | { op: "viewing"; agent: string | null }
  | { op: "handoff"; request: number; client?: Harness | null; action: "approve" | "decline" | "stop" | "dismiss" }
