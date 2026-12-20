export type Family = 'anthropic' | 'openai' | 'neutral'
export type Kind = 'session' | 'usage' | 'compaction' | 'clear' | 'tool' | 'agent_start' | 'agent_end'

export type Run = { run_id: string; harness: string; started_ms: number }

export type Agent = {
  run_id: string
  agent_id: string
  role: string | null
  title: string | null
  family: Family
  model: string | null
  effort: string | null
  access: 'full' | null
  first_ms: number
}

export type Event = {
  seq?: number
  run_id: string
  agent_id: string
  session_id: string
  harness: string
  kind: Kind
  ts_ms: number
  recv_ms: number
  dkey: string
  harness_version?: string | null
  error_code?: string | null
  duration_ms?: number
  tool: string | null
  ok: number | null
  tok_in: number | null
  tok_out: number | null
  fill_pm: number | null
}

// The nine event fields cli/reducer.ts reads during replay.
export type ReplayEvent = Pick<Event, 'seq' | 'run_id' | 'agent_id' | 'harness' | 'kind' | 'ts_ms' | 'recv_ms' | 'ok' | 'fill_pm'>

export type Milestone = { run_id: string; agent_id: string; done: number; total: number; label: string }

export type Msg = { run: Run } | { agent: Agent } | { event: Event } | { milestone: Milestone }
export type StreamMsg = { run: Run } | { agent: Agent } | { event: ReplayEvent } | { milestone: Milestone }
