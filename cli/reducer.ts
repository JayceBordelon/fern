// Folds Fern's messages into what the garden draws: for each run its driver, the big gardener whose fill the fern
// follows, and its crew, a friend for each subagent or worker with its badge and milestones. Pure, so a replay of
// the log draws the same garden as the live run did.
import { MAIN } from './ingest'
import type { Agent, Milestone, Msg, Run } from './types'

// Codex reports no compaction, so a fill that drops by more than this share is taken for one.
const DROP_SHARE = 0.4

export type Member = Agent & { status: 'running' | 'done' | 'failed' | 'idle'; started_ms: number | null; ended_ms: number | null; milestone: Milestone | null }

export type RunState = {
  run: Run
  members: Map<string, Member>
  fill_pm: number | null
  // Bumped on every compaction, clear or drop, each with the fill it left.
  prunes: number
  pruned_to: number
  last_ms: number
}

export type State = { runs: Map<string, RunState>; seq: number }

export function empty(): State {
  return { runs: new Map(), seq: 0 }
}

function runOf(state: State, run_id: string, now: number): RunState {
  let r = state.runs.get(run_id)
  if (r === undefined) {
    r = { run: { run_id, harness: 'unknown', label: null, started_ms: now }, members: new Map(), fill_pm: null, prunes: 0, pruned_to: 0, last_ms: now }
    state.runs.set(run_id, r)
  }
  return r
}

export function apply(state: State, msg: Msg): State {
  if ('run' in msg) {
    const r = runOf(state, msg.run.run_id, msg.run.started_ms)
    r.run = msg.run
    return state
  }
  if ('agent' in msg) {
    const a = msg.agent
    const r = runOf(state, a.run_id, a.first_ms)
    const was = r.members.get(a.agent_id)
    r.members.set(
      a.agent_id,
      was === undefined
        ? { ...a, title: a.title ?? null, status: a.agent_id === MAIN ? 'running' : 'idle', started_ms: null, ended_ms: null, milestone: null }
        : { ...was, ...a, role: a.role ?? was.role, title: a.title ?? was.title, model: a.model ?? was.model, effort: a.effort ?? was.effort },
    )
    return state
  }
  if ('milestone' in msg) {
    const m = msg.milestone
    const member = state.runs.get(m.run_id)?.members.get(m.agent_id)
    if (member !== undefined) {
      member.milestone = m
      if (m.title !== undefined && m.title !== '') member.title = m.title
    }
    return state
  }
  const e = msg.event
  if (e.seq !== undefined) state.seq = Math.max(state.seq, e.seq)
  const r = runOf(state, e.run_id, e.ts_ms)
  r.last_ms = Math.max(r.last_ms, e.recv_ms)
  const member = r.members.get(e.agent_id)
  if (member === undefined) return state
  if (e.kind === 'agent_start') {
    member.status = 'running'
    member.started_ms = e.ts_ms
    member.ended_ms = null
  } else if (e.kind === 'agent_end') {
    member.status = e.ok === 0 ? 'failed' : 'done'
    member.ended_ms = e.ts_ms
  }
  if (e.agent_id !== MAIN) return state
  if (e.kind === 'clear') prune(r, 0)
  else if (e.kind === 'compaction' && e.fill_pm !== null) prune(r, e.fill_pm)
  else if (e.kind === 'usage' && e.fill_pm !== null) {
    const before = r.fill_pm
    if (e.harness === 'codex' && before !== null && e.fill_pm < before * (1 - DROP_SHARE)) prune(r, e.fill_pm)
    else r.fill_pm = e.fill_pm
  }
  return state
}

function prune(r: RunState, fill_pm: number) {
  r.fill_pm = fill_pm
  r.prunes += 1
  r.pruned_to = fill_pm
}

// The run the garden shows: the one asked for, else the one heard from last.
export function shown(state: State, wanted?: string): RunState | undefined {
  if (wanted !== undefined) return state.runs.get(wanted)
  let latest: RunState | undefined
  for (const run of state.runs.values()) if (!latest || run.last_ms > latest.last_ms) latest = run
  return latest
}
