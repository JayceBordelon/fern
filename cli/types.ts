export type Family = 'anthropic' | 'openai' | 'neutral'
export type Kind = 'session' | 'usage' | 'compaction' | 'clear' | 'tool' | 'agent_start' | 'agent_end'

export type Run = { run_id: string; harness: string; label: string | null; started_ms: number }

export type Agent = {
  run_id: string
  agent_id: string
  parent_id: string | null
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
  tool: string | null
  ok: number | null
  dur_ms: number | null
  tok_in: number | null
  tok_out: number | null
  tok_cache_r: number | null
  tok_cache_w: number | null
  tok_reason: number | null
  fill_pm: number | null
  native_ref: string | null
}

export type Milestone = { run_id: string; agent_id: string; done: number; total: number; label: string; title?: string }

export type Msg = { run: Run } | { agent: Agent } | { event: Event } | { milestone: Milestone }
