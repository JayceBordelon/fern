// Turns OTLP records, Claude Code hook posts and worker news into Fern's messages: runs, agents, events and
// milestones. Each harness is described by a mapping file in ./mappings, so a new harness is data, not code.
import { createHash } from 'node:crypto'
import antigravity from './mappings/antigravity.json'
import claudeCode from './mappings/claude-code.json'
import codex from './mappings/codex.json'
import type { Attrs, Record_, Value } from './otlp'
import type { Agent, Event, Family, Kind, Msg, Reading, Run, Source } from './types'

type Spec = {
  kind: Kind
  when?: Record<string, string[]>
  main_when?: Record<string, string[]>
  tokens?: Partial<Record<'in' | 'out' | 'cache_r' | 'cache_w' | 'reason', string>>
  fill?: string[]
  window?: string
  dur?: string
  tool?: string
  ok?: string
  ok_is?: string
  ref?: string
  effort?: string
}

export type Mapping = {
  harness: Source
  family: Family
  service_prefix: string
  event: string
  time?: string
  session: string
  agent?: string
  model: string
  effort?: string
  prune_on_drop?: boolean
  events: Record<string, Spec>
}

export const MAPPINGS: readonly Mapping[] = [claudeCode as Mapping, codex as Mapping, antigravity as Mapping]
export const MAIN = 'main'
const RESOURCE_KEYS = ['service.name', 'fern.run', 'fern.profile']
const MILESTONES_TOOL = 'mcp__fern__milestones'

// The only attribute names the decoder keeps: those a mapping reads, and the resource keys above.
export function allowlist(mappings: readonly Mapping[] = MAPPINGS) {
  const keys = new Set<string>(RESOURCE_KEYS)
  for (const m of mappings) {
    for (const key of [m.event, m.time, m.session, m.agent, m.model, m.effort]) if (key !== undefined) keys.add(key)
    for (const spec of Object.values(m.events)) {
      for (const key of [...Object.keys(spec.when ?? {}), ...Object.keys(spec.main_when ?? {}), ...Object.values(spec.tokens ?? {}), ...(spec.fill ?? []), spec.window, spec.dur, spec.tool, spec.ok, spec.ref, spec.effort]) {
        if (key !== undefined) keys.add(key)
      }
    }
  }
  return keys
}

function num(v: Value | undefined) {
  if (typeof v === 'number') return v
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  return null
}

function str(v: Value | undefined) {
  return typeof v === 'string' && v !== '' ? v : null
}

function flag(v: Value | undefined) {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v === 'true') return 1
  if (v === 'false') return 0
  return null
}

function matches(attrs: Attrs, when: Record<string, string[]> | undefined) {
  return Object.entries(when ?? {}).every(([key, allowed]) => allowed.includes(String(attrs[key] ?? '')))
}

function hash(parts: unknown[]) {
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex')
}

function blank(e: Pick<Event, 'run_id' | 'agent_id' | 'session_id' | 'harness' | 'kind' | 'ts_ms' | 'recv_ms' | 'dkey'>): Event {
  return { tool: null, ok: null, dur_ms: null, tok_in: null, tok_out: null, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: null, native_ref: null, quota_pool: null, quota_window: null, quota_pct: null, quota_reset_ms: null, ...e }
}

type Plan = { names: string[]; reached: boolean[] }

export class Ingest {
  // Model name to context window, from the harnesses' own catalogs, for those that do not report it per request.
  windows: Record<string, number>
  private sessions = new Map<string, { run: string; agent: string }>()
  private runs = new Map<string, Run>()
  private agents = new Map<string, Agent>()
  private lastWindow = new Map<string, number>()
  private plans = new Map<string, Plan>()
  private readings = new Map<string, Reading>()
  // Worker turns can start and end within one millisecond, so their keys count instead of trusting the clock.
  private workerEvents = 0

  constructor(windows: Record<string, number> = {}) {
    this.windows = windows
  }

  // A run is named by whoever is heard from first. Its driver's telemetry, once it comes, names its harness and
  // profile.
  private run(out: Msg[], run_id: string, harness: Source | null, profile: string | null, now: number) {
    const was = this.runs.get(run_id)
    const run: Run = was === undefined ? { run_id, harness: harness ?? 'unknown', profile, label: null, started_ms: now } : { ...was, harness: harness ?? was.harness, profile: profile ?? was.profile }
    if (was !== undefined && was.harness === run.harness && was.profile === run.profile) return
    this.runs.set(run_id, run)
    out.push({ run })
  }

  private agent(out: Msg[], next: Agent) {
    const key = `${next.run_id}/${next.agent_id}`
    const was = this.agents.get(key)
    const merged: Agent = was === undefined ? next : { ...was, model: next.model ?? was.model, effort: next.effort ?? was.effort, role: next.role ?? was.role }
    if (was !== undefined && JSON.stringify(was) === JSON.stringify(merged)) return
    this.agents.set(key, merged)
    out.push({ agent: merged })
  }

  hasAgent(run_id: string, agent_id: string) {
    return this.agents.has(`${run_id}/${agent_id}`)
  }

  record(rec: Record_, recv: number): Msg[] {
    const out: Msg[] = []
    const m = MAPPINGS.find(one => String(rec.resource['service.name'] ?? '').startsWith(one.service_prefix))
    if (m === undefined) return out
    const name = str(rec.attrs[m.event]) ?? rec.name
    const spec = m.events[name]
    const session = str(rec.attrs[m.session])
    if (spec === undefined || session === null || !matches(rec.attrs, spec.when)) return out
    const sub = m.agent === undefined ? null : str(rec.attrs[m.agent])
    const known = this.sessions.get(session)
    if (known === undefined && sub === null && spec.main_when !== undefined && !matches(rec.attrs, spec.main_when)) return out
    const run_id = known?.run ?? str(rec.resource['fern.run']) ?? session
    const agent_id = sub ?? known?.agent ?? MAIN
    if (known === undefined) this.sessions.set(session, { run: run_id, agent: MAIN })
    if (agent_id === MAIN) this.run(out, run_id, m.harness, str(rec.resource['fern.profile']), recv)
    const model = str(rec.attrs[m.model])
    const effort = str(rec.attrs[spec.effort ?? m.effort ?? ''])
    this.agent(out, { run_id, agent_id, parent_id: agent_id === MAIN ? null : MAIN, role: null, family: m.family, model, effort, profile: null, access: null, first_ms: recv })
    const stamp = rec.attrs[m.time ?? ''] ?? null
    const time = Date.parse(String(stamp ?? ''))
    const event = blank({
      run_id,
      agent_id,
      session_id: session,
      harness: m.harness,
      kind: spec.kind,
      ts_ms: Number.isNaN(time) ? recv : time,
      recv_ms: recv,
      dkey: hash([m.harness, session, name, stamp, spec.ref === undefined ? null : (rec.attrs[spec.ref] ?? null), Object.entries(rec.attrs).sort()]),
    })
    const tokens = spec.tokens ?? {}
    event.tok_in = num(rec.attrs[tokens.in ?? ''])
    event.tok_out = num(rec.attrs[tokens.out ?? ''])
    event.tok_cache_r = num(rec.attrs[tokens.cache_r ?? ''])
    event.tok_cache_w = num(rec.attrs[tokens.cache_w ?? ''])
    event.tok_reason = num(rec.attrs[tokens.reason ?? ''])
    event.dur_ms = num(rec.attrs[spec.dur ?? ''])
    event.tool = str(rec.attrs[spec.tool ?? ''])
    const ok = rec.attrs[spec.ok ?? '']
    event.ok = spec.ok_is === undefined ? flag(ok) : ok === undefined ? null : ok === spec.ok_is ? 1 : 0
    event.native_ref = session
    const reported = num(rec.attrs[spec.window ?? ''])
    if (reported !== null) this.lastWindow.set(session, reported)
    const window = reported ?? this.lastWindow.get(session) ?? (model === null ? undefined : this.windows[model])
    if (spec.fill !== undefined && window !== undefined && window > 0) {
      const used = spec.fill.reduce((sum, key) => sum + (num(rec.attrs[key]) ?? 0), 0)
      event.fill_pm = Math.round((1000 * used) / window)
    }
    out.push({ event })
    return out
  }

  // A Claude Code hook post. Only these fields are read: session_id, hook_event_name, source, agent_id,
  // agent_type, tool_name and the milestones tool's own input.
  hook(body: Record<string, unknown>, runHeader: string | null, recv: number): Msg[] {
    const out: Msg[] = []
    const session = typeof body.session_id === 'string' ? body.session_id : null
    const name = body.hook_event_name
    if (session === null || typeof name !== 'string') throw new Error('hook post without session_id or hook_event_name')
    const run_id = this.sessions.get(session)?.run ?? (runHeader || session)
    if (!this.sessions.has(session)) this.sessions.set(session, { run: run_id, agent: MAIN })
    const sub = typeof body.agent_id === 'string' && body.agent_id !== '' ? body.agent_id : null
    const event = (kind: Kind, agent_id: string, ok: number | null = null) =>
      out.push({ event: { ...blank({ run_id, agent_id, session_id: session, harness: 'claude-code', kind, ts_ms: recv, recv_ms: recv, dkey: hash([session, name, agent_id, recv]) }), ok } })
    this.run(out, run_id, 'claude-code', null, recv)
    this.agent(out, { run_id, agent_id: MAIN, parent_id: null, role: null, family: 'anthropic', model: null, effort: null, profile: null, access: null, first_ms: recv })
    if (name === 'SessionStart' && body.source === 'clear') event('clear', MAIN)
    else if (name === 'SubagentStart' && sub !== null) {
      this.agent(out, { run_id, agent_id: sub, parent_id: MAIN, role: typeof body.agent_type === 'string' ? body.agent_type : null, family: 'anthropic', model: null, effort: null, profile: null, access: null, first_ms: recv })
      event('agent_start', sub)
    } else if (name === 'SubagentStop' && sub !== null) event('agent_end', sub, 1)
    else if (name === 'PostToolUse' && body.tool_name === MILESTONES_TOOL && sub !== null) {
      const milestone = this.plan(run_id, sub, body.tool_input)
      if (milestone !== undefined) out.push({ milestone })
    }
    return out
  }

  // The plugin's milestones tool, replayed: set names the plan, done marks one.
  private plan(run_id: string, agent_id: string, input: unknown) {
    const call = (input ?? {}) as { action?: unknown; milestones?: unknown; milestone?: unknown }
    const key = `${run_id}/${agent_id}`
    if (call.action === 'set' && Array.isArray(call.milestones)) {
      const names = call.milestones.filter((one): one is string => typeof one === 'string')
      this.plans.set(key, { names, reached: names.map(() => false) })
    } else if (call.action === 'done') {
      const plan = this.plans.get(key)
      if (plan === undefined) return undefined
      const n = typeof call.milestone === 'number' ? call.milestone - 1 : plan.names.findIndex((one, i) => one === call.milestone || `${i + 1}` === String(call.milestone).replace(/^m/i, ''))
      if (n >= 0 && n < plan.names.length) plan.reached[n] = true
    } else return undefined
    const plan = this.plans.get(key)!
    const done = plan.reached.filter(Boolean).length
    return { run_id, agent_id, done, total: plan.names.length, label: plan.names[plan.reached.indexOf(false)] ?? plan.names.at(-1) ?? '' }
  }

  // A worker Fern started: its agent row now, its native session once the harness names it, its end when it exits.
  workerStart(agent: Agent, harness: Source, now: number): Msg[] {
    const out: Msg[] = []
    this.run(out, agent.run_id, null, null, now)
    this.agent(out, agent)
    out.push({ event: blank({ run_id: agent.run_id, agent_id: agent.agent_id, session_id: '', harness, kind: 'agent_start', ts_ms: now, recv_ms: now, dkey: hash(['worker', agent.run_id, agent.agent_id, now, this.workerEvents++]) }) })
    return out
  }

  workerSession(run_id: string, agent_id: string, session: string) {
    this.sessions.set(session, { run: run_id, agent: agent_id })
  }

  workerEnd(run_id: string, agent_id: string, harness: Source, ok: boolean, now: number): Msg[] {
    return [{ event: { ...blank({ run_id, agent_id, session_id: '', harness, kind: 'agent_end', ts_ms: now, recv_ms: now, dkey: hash(['worker-end', run_id, agent_id, now, this.workerEvents++]) }), ok: ok ? 1 : 0 } }]
  }

  // Plan usage belongs to an account, not a run. A reading is logged only when its percent or reset changes.
  quota(readings: readonly Reading[], now: number): Msg[] {
    const out: Msg[] = []
    for (const r of readings) {
      const key = `${r.harness}/${r.pool}/${r.label}`
      const was = this.readings.get(key)
      if (was?.percent === r.percent && was.reset_ms === r.reset_ms) continue
      this.readings.set(key, r)
      const event = blank({ run_id: '', agent_id: '', session_id: '', harness: r.harness, kind: 'measurement', ts_ms: now, recv_ms: now, dkey: hash(['quota', key, r.percent, r.reset_ms, now]) })
      out.push({ event: { ...event, quota_pool: r.pool, quota_window: r.label, quota_pct: r.percent, quota_reset_ms: r.reset_ms } })
    }
    return out
  }
}
