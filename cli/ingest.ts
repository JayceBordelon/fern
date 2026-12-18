// Turns OTLP records, Claude Code hook posts and worker news into Fern's messages: runs, agents, events and
// milestones. Each harness is described by a mapping file in ./mappings, so a new harness is data, not code.
import { createHash } from 'node:crypto'
import claudeCode from './mappings/claude-code.json'
import codex from './mappings/codex.json'
import type { Attrs, Record_, Value } from './otlp'
import type { Agent, Event, Family, Kind, Msg, Run } from './types'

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
  ref?: string
  effort?: string
}

export type Mapping = {
  harness: string
  family: Family
  service_prefix: string
  event: string
  time: string
  session: string
  agent?: string
  model: string
  effort: string
  prune_on_drop?: boolean
  events: Record<string, Spec>
}

export const MAPPINGS: readonly Mapping[] = [claudeCode as Mapping, codex as Mapping]
export const MAIN = 'main'
const RESOURCE_KEYS = ['service.name', 'fern.run']
const MILESTONES_TOOL = 'mcp__fern__milestones'
const AGENT_TOOLS = new Set(['Agent', 'Task'])
const DEFAULT_SUBAGENT = 'general-purpose'
const PENDING_TTL_MS = 30_000

export function cleanTitle(value: unknown) {
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim()
  return text === '' ? null : text
}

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
  return { tool: null, ok: null, dur_ms: null, tok_in: null, tok_out: null, tok_cache_r: null, tok_cache_w: null, tok_reason: null, fill_pm: null, native_ref: null, ...e }
}

type Plan = { names: string[]; reached: boolean[] }

export class Ingest {
  // Model name to context window, from the harnesses' own catalogs, for those that do not report it per request.
  windows: Record<string, number>
  private sessions = new Map<string, { run: string; agent: string }>()
  private runs = new Map<string, Run>()
  private agents = new Map<string, Agent>()
  private lastMs = new Map<string, number>()
  private lastWindow = new Map<string, number>()
  private plans = new Map<string, Plan>()
  private pending = new Map<string, Array<{ type: string; title: string; at: number }>>()
  // Worker turns can start and end within one millisecond, so their keys count instead of trusting the clock.
  private workerEvents = 0

  constructor(windows: Record<string, number> = {}) {
    this.windows = windows
  }

  // A run is named by whoever is heard from first. Its driver's telemetry, once it comes, names its harness.
  private run(out: Msg[], run_id: string, harness: string | null, now: number) {
    this.lastMs.set(run_id, now)
    const was = this.runs.get(run_id)
    const run: Run = was === undefined ? { run_id, harness: harness ?? 'unknown', label: null, started_ms: now } : { ...was, harness: harness ?? was.harness }
    if (was !== undefined && was.harness === run.harness) return
    this.runs.set(run_id, run)
    out.push({ run })
  }

  liveRuns() {
    return [...this.runs.values()].map(r => ({
      run_id: r.run_id,
      harness: r.harness,
      model: this.agents.get(`${r.run_id}/${MAIN}`)?.model ?? null,
      last_ms: this.lastMs.get(r.run_id) ?? r.started_ms,
    }))
  }

  private agent(out: Msg[], next: Agent) {
    const key = `${next.run_id}/${next.agent_id}`
    const was = this.agents.get(key)
    const merged: Agent = was === undefined
      ? next
      : { ...was, model: next.model ?? was.model, effort: next.effort ?? was.effort, role: next.role ?? was.role, title: next.title ?? was.title }
    if (was !== undefined && JSON.stringify(was) === JSON.stringify(merged)) return
    this.agents.set(key, merged)
    out.push({ agent: merged })
  }

  retitle(run_id: string, agent_id: string, title: string): Msg[] {
    const clean = cleanTitle(title)
    const key = `${run_id}/${agent_id}`
    const was = this.agents.get(key)
    if (clean === null || was === undefined || was.title === clean) return []
    const next: Agent = { ...was, title: clean }
    this.agents.set(key, next)
    return [{ agent: next }]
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
    if (agent_id === MAIN) this.run(out, run_id, m.harness, recv)
    else this.lastMs.set(run_id, recv)
    const model = str(rec.attrs[m.model])
    const effort = str(rec.attrs[spec.effort ?? m.effort])
    this.agent(out, { run_id, agent_id, parent_id: agent_id === MAIN ? null : MAIN, role: null, title: null, family: m.family, model, effort, access: null, first_ms: recv })
    const time = Date.parse(String(rec.attrs[m.time] ?? ''))
    const event = blank({
      run_id,
      agent_id,
      session_id: session,
      harness: m.harness,
      kind: spec.kind,
      ts_ms: Number.isNaN(time) ? recv : time,
      recv_ms: recv,
      dkey: hash([m.harness, session, name, rec.attrs[m.time] ?? null, spec.ref === undefined ? null : (rec.attrs[spec.ref] ?? null), Object.entries(rec.attrs).sort()]),
    })
    const tokens = spec.tokens ?? {}
    event.tok_in = num(rec.attrs[tokens.in ?? ''])
    event.tok_out = num(rec.attrs[tokens.out ?? ''])
    event.tok_cache_r = num(rec.attrs[tokens.cache_r ?? ''])
    event.tok_cache_w = num(rec.attrs[tokens.cache_w ?? ''])
    event.tok_reason = num(rec.attrs[tokens.reason ?? ''])
    event.dur_ms = num(rec.attrs[spec.dur ?? ''])
    event.tool = str(rec.attrs[spec.tool ?? ''])
    event.ok = flag(rec.attrs[spec.ok ?? ''])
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
  // agent_type, description, tool_name, the Agent/Task tool's description and subagent_type, and the milestones
  // tool's own input.
  hook(body: Record<string, unknown>, runHeader: string | null, recv: number): Msg[] {
    const out: Msg[] = []
    const session = typeof body.session_id === 'string' ? body.session_id : null
    const name = body.hook_event_name
    if (session === null || typeof name !== 'string') throw new Error('hook post without session_id or hook_event_name')
    if (name === 'PreToolUse') {
      if (typeof body.tool_name === 'string' && AGENT_TOOLS.has(body.tool_name)) this.notePending(session, body.tool_input, recv)
      return out
    }
    const run_id = this.sessions.get(session)?.run ?? (runHeader || session)
    if (!this.sessions.has(session)) this.sessions.set(session, { run: run_id, agent: MAIN })
    const sub = typeof body.agent_id === 'string' && body.agent_id !== '' ? body.agent_id : null
    const event = (kind: Kind, agent_id: string, ok: number | null = null) =>
      out.push({ event: { ...blank({ run_id, agent_id, session_id: session, harness: 'claude-code', kind, ts_ms: recv, recv_ms: recv, dkey: hash([session, name, agent_id, recv]) }), ok } })
    this.run(out, run_id, 'claude-code', recv)
    this.agent(out, { run_id, agent_id: MAIN, parent_id: null, role: null, title: null, family: 'anthropic', model: null, effort: null, access: null, first_ms: recv })
    if (name === 'SessionStart' && body.source === 'clear') event('clear', MAIN)
    else if (name === 'SubagentStart' && sub !== null) {
      const role = typeof body.agent_type === 'string' && body.agent_type !== '' ? body.agent_type : null
      const title = cleanTitle(body.description) ?? this.takePending(session, role, recv)
      this.agent(out, { run_id, agent_id: sub, parent_id: MAIN, role, title, family: 'anthropic', model: null, effort: null, access: null, first_ms: recv })
      event('agent_start', sub)
    } else if (name === 'SubagentStop' && sub !== null) event('agent_end', sub, 1)
    else if (name === 'PostToolUse' && body.tool_name === MILESTONES_TOOL && sub !== null) {
      const title = cleanTitle((body.tool_input as { title?: unknown } | undefined)?.title)
      if (title !== null) out.push(...this.retitle(run_id, sub, title))
      const milestone = this.plan(run_id, sub, body.tool_input)
      if (milestone !== undefined) out.push({ milestone: title === null ? milestone : { ...milestone, title } })
    }
    return out
  }

  private notePending(session: string, input: unknown, now: number) {
    const call = (typeof input === 'object' && input !== null ? input : {}) as { description?: unknown; subagent_type?: unknown }
    const title = cleanTitle(call.description)
    if (title === null) return
    const type = typeof call.subagent_type === 'string' && call.subagent_type.trim() !== '' ? call.subagent_type.trim() : DEFAULT_SUBAGENT
    const live = (this.pending.get(session) ?? []).filter(one => now - one.at <= PENDING_TTL_MS)
    live.push({ type, title, at: now })
    this.pending.set(session, live)
  }

  private takePending(session: string, role: string | null, now: number) {
    const list = this.pending.get(session)
    if (list === undefined) return null
    const live = list.filter(one => now - one.at <= PENDING_TTL_MS)
    const want = role ?? DEFAULT_SUBAGENT
    let index = live.findIndex(one => one.type === want)
    if (index === -1 && role === null && live.length > 0) index = 0
    const match = index === -1 ? undefined : live.splice(index, 1)[0]
    if (live.length === 0) this.pending.delete(session)
    else this.pending.set(session, live)
    return match?.title ?? null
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
  workerStart(agent: Agent, harness: string, now: number): Msg[] {
    const out: Msg[] = []
    this.run(out, agent.run_id, null, now)
    this.agent(out, agent)
    out.push({ event: blank({ run_id: agent.run_id, agent_id: agent.agent_id, session_id: '', harness, kind: 'agent_start', ts_ms: now, recv_ms: now, dkey: hash(['worker', agent.run_id, agent.agent_id, now, this.workerEvents++]) }) })
    return out
  }

  workerSession(run_id: string, agent_id: string, session: string) {
    this.sessions.set(session, { run: run_id, agent: agent_id })
  }

  workerEnd(run_id: string, agent_id: string, harness: string, ok: boolean, now: number): Msg[] {
    this.lastMs.set(run_id, now)
    return [{ event: { ...blank({ run_id, agent_id, session_id: '', harness, kind: 'agent_end', ts_ms: now, recv_ms: now, dkey: hash(['worker-end', run_id, agent_id, now, this.workerEvents++]) }), ok: ok ? 1 : 0 } }]
  }
}
