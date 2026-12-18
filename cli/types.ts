export type Family = 'anthropic' | 'openai' | 'neutral'
export type Kind = 'session' | 'usage' | 'compaction' | 'clear' | 'tool' | 'agent_start' | 'agent_end' | 'measurement'
// The harness every event comes from, spelled the same on every path.
export type Source = 'claude-code' | 'codex' | 'agy'

export type Run = { run_id: string; harness: string; profile: string | null; label: string | null; started_ms: number }

export type Agent = {
  run_id: string
  agent_id: string
  parent_id: string | null
  role: string | null
  family: Family
  model: string | null
  effort: string | null
  profile: string | null
  access: 'full' | null
  first_ms: number
}

export type Event = {
  seq?: number
  run_id: string
  agent_id: string
  session_id: string
  harness: Source
  kind: Kind
  ts_ms: number
  recv_ms: number
  dkey: string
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
  quota_pool: string | null
  quota_window: string | null
  quota_pct: number | null
  quota_reset_ms: number | null
}

// One plan window as a provider reported it: the share used, a whole percentage, and when it resets.
export type Reading = { harness: Source; pool: string; label: string; percent: number; reset_ms: number | null }

export type Milestone = { run_id: string; agent_id: string; done: number; total: number; label: string }

export type Msg = { run: Run } | { agent: Agent } | { event: Event } | { milestone: Milestone }
