// Turns OTLP records, Claude Code hook posts and worker news into Fern's messages: runs, agents, events and
// milestones. Each harness is described by a mapping file in ./mappings, so a new harness is data, not code.
import { createHash } from 'node:crypto'
import { IDENT, errorCode, normalizeHarness } from './failures'
import type { DriverInfo } from './failures'
import antigravity from './mappings/antigravity.json'
import claudeCode from './mappings/claude-code.json'
import codex from './mappings/codex.json'
import type { Attrs, Record_, Value } from './otlp'
import type { Agent, Event, Family, Kind, Msg, Run } from './types'

type Spec = {
  kind: Kind
  when?: Record<string, string[]>
  main_when?: Record<string, string[]>
  tokens?: Partial<Record<'in' | 'out', string>>
  fill?: string[]
  window?: string
  tool?: string
  duration?: string
  ok?: string
  ref?: string
  effort?: string
}

export type Mapping = {
  harness: string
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
const COMMON_KEYS = ['service.name', 'service.version', 'fern.run', 'fern.agent', 'error_code']
const AGENT_TOOLS = new Set(['Agent', 'Task'])
const DEFAULT_SUBAGENT = 'general-purpose'
const PENDING_TTL_MS = 30_000

export function cleanTitle(value: unknown) {
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim()
  return text === '' ? null : text
}

// Keep only the common fields and the attributes read by a mapping.
export function allowlist(mappings: readonly Mapping[] = MAPPINGS) {
  const keys = new Set(COMMON_KEYS)
  for (const m of mappings) {
    for (const key of [m.event, m.time, m.session, m.agent, m.model, m.effort]) if (key !== undefined) keys.add(key)
    for (const spec of Object.values(m.events)) {
      for (const key of [...Object.keys(spec.when ?? {}), ...Object.keys(spec.main_when ?? {}), ...Object.values(spec.tokens ?? {}), ...(spec.fill ?? []), spec.window, spec.duration, spec.tool, spec.ok, spec.ref, spec.effort]) {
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
  return when === undefined || Object.entries(when).every(([key, allowed]) => allowed.includes(String(attrs[key] ?? '')))
}

function hash(parts: unknown[]) {
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex')
}

function blank(e: Pick<Event, 'run_id' | 'agent_id' | 'session_id' | 'harness' | 'kind' | 'ts_ms' | 'recv_ms' | 'dkey'>): Event {
  return { tool: null, ok: null, tok_in: null, tok_out: null, fill_pm: null, ...e }
}

export class Ingest {
  // Model name to context window, from the harnesses' own catalogs, for those that do not report it per request.
  windows: Record<string, number>
  private sessions = new Map<string, { run: string; agent: string }>()
  private runs = new Map<string, Run>()
  private agents = new Map<string, Agent>()
  private driverVersions = new Map<string, string>()
  private lastEventMs = new Map<string, number>()
  private lastWindow = new Map<string, number>()
  private pending = new Map<string, Array<{ type: string; title: string; at: number }>>()
  // Worker turns can start and end within one millisecond, so their keys count instead of trusting the clock.
  private workerEvents = 0

  constructor(windows: Record<string, number> = {}) {
    this.windows = windows
  }

  // A run is named by whoever is heard from first. Its driver's telemetry, once it comes, names its harness.
  private run(out: Msg[], run_id: string, harness: string | null, now: number) {
    const was = this.runs.get(run_id)
    const run: Run = was === undefined ? { run_id, harness: harness ?? 'unknown', started_ms: now } : { ...was, harness: harness ?? was.harness }
    if (was !== undefined && was.harness === run.harness) return
    this.runs.set(run_id, run)
    out.push({ run })
  }

  private noteEvent(run_id: string, ts_ms: number) {
    const prev = this.lastEventMs.get(run_id)
    if (prev === undefined || ts_ms > prev) this.lastEventMs.set(run_id, ts_ms)
  }

  prune(now: number, expired: Set<string>) {
    for (const run_id of expired) {
      this.runs.delete(run_id)
      this.lastEventMs.delete(run_id)
      this.driverVersions.delete(run_id)
    }
    for (const [key, agent] of this.agents) if (expired.has(agent.run_id)) this.agents.delete(key)
    for (const [session, owner] of this.sessions) {
      if (!expired.has(owner.run)) continue
      this.sessions.delete(session)
      this.lastWindow.delete(session)
    }
    for (const [session, list] of this.pending) {
      if (!list.some(entry => now - entry.at <= PENDING_TTL_MS)) this.pending.delete(session)
    }
  }

  liveRuns() {
    return [...this.runs.values()].map(r => ({
      run_id: r.run_id,
      harness: r.harness,
      model: this.agents.get(`${r.run_id}/${MAIN}`)?.model ?? null,
      last_ms: this.lastEventMs.get(r.run_id) ?? r.started_ms,
    }))
  }

  driverOf(run_id: string): DriverInfo | null {
    const run = this.runs.get(run_id)
    const main = this.agents.get(`${run_id}/${MAIN}`)
    if (run === undefined && main === undefined) return null
    return {
      harness: normalizeHarness(run?.harness),
      harness_version: this.driverVersions.get(run_id) ?? null,
      model: main?.model ?? null,
      effort: main?.effort ?? null,
    }
  }

  private agent(out: Msg[], next: Agent) {
    const key = `${next.run_id}/${next.agent_id}`
    const was = this.agents.get(key)
    const merged: Agent = was === undefined
      ? next
      : { ...was, model: next.model ?? was.model, effort: next.effort ?? was.effort, role: next.role ?? was.role, title: next.title ?? was.title }
    if (was !== undefined && was.model === merged.model && was.effort === merged.effort && was.role === merged.role && was.title === merged.title) return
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
    // A session id can outlive a launch.
    const launch = str(rec.resource['fern.run'])
    const owner = this.sessions.get(session)
    const known = launch && launch !== owner?.run ? undefined : owner
    const run_id = known?.run ?? launch ?? session
    const worker = str(rec.resource['fern.agent'])
    const agent_id = sub ?? worker ?? known?.agent ?? MAIN
    if (agent_id === MAIN && spec.main_when !== undefined && !matches(rec.attrs, spec.main_when)) return out
    if (!known || (worker && worker !== known.agent)) this.sessions.set(session, { run: run_id, agent: worker ?? MAIN })
    if (agent_id === MAIN) this.run(out, run_id, m.harness, recv)
    const model = str(rec.attrs[m.model])
    const effortKey = spec.effort ?? m.effort
    const effort = effortKey === undefined ? null : str(rec.attrs[effortKey])
    this.agent(out, { run_id, agent_id, role: null, title: null, family: m.family, model, effort, access: null, first_ms: recv })
    const stamp = m.time === undefined ? null : rec.attrs[m.time] ?? null
    const time = Date.parse(String(stamp ?? ''))
    const ts_ms = Number.isNaN(time) ? recv : time
    const event = blank({
      run_id,
      agent_id,
      session_id: session,
      harness: m.harness,
      kind: spec.kind,
      ts_ms,
      recv_ms: recv,
      dkey: hash([run_id, agent_id, m.harness, session, name, stamp, spec.ref === undefined ? null : (rec.attrs[spec.ref] ?? null), Object.entries(rec.attrs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]),
    })
    const tokens = spec.tokens ?? {}
    event.tok_in = num(rec.attrs[tokens.in ?? ''])
    event.tok_out = num(rec.attrs[tokens.out ?? ''])
    event.tool = str(rec.attrs[spec.tool ?? ''])
    const duration = num(rec.attrs[spec.duration ?? ''])
    if (duration !== null && duration >= 0 && Number.isFinite(duration)) event.duration_ms = duration
    event.ok = flag(rec.attrs[spec.ok ?? ''])
    const version = str(rec.resource['service.version'])
    event.harness_version = version && IDENT.test(version) ? version : null
    if (agent_id === MAIN && event.harness_version !== null) this.driverVersions.set(run_id, event.harness_version)
    event.error_code = event.ok === 0 ? errorCode(rec.attrs.error_code) : null
    const reported = num(rec.attrs[spec.window ?? ''])
    if (reported !== null) this.lastWindow.set(session, reported)
    const window = reported ?? this.lastWindow.get(session) ?? (model === null ? undefined : this.windows[model])
    if (spec.fill !== undefined && window !== undefined && window > 0) {
      const used = spec.fill.reduce((sum, key) => sum + (num(rec.attrs[key]) ?? 0), 0)
      event.fill_pm = Math.round((1000 * used) / window)
    }
    this.noteEvent(run_id, ts_ms)
    out.push({ event })
    return out
  }

  // A Claude Code hook post. Only these fields are read: session_id, hook_event_name, source, agent_id,
  // agent_type, description, tool_name, and the Agent/Task tool's description and subagent_type.
  hook(body: Record<string, unknown>, runHeader: string | null, recv: number): Msg[] {
    const out: Msg[] = []
    const session = typeof body.session_id === 'string' ? body.session_id : null
    const name = body.hook_event_name
    if (session === null || typeof name !== 'string') throw new Error('hook post without session_id or hook_event_name')
    if (name === 'PreToolUse') {
      if (typeof body.tool_name === 'string' && AGENT_TOOLS.has(body.tool_name)) this.notePending(session, body.tool_input, recv)
      return out
    }
    const launch = runHeader || null
    const owner = this.sessions.get(session)
    const known = launch && launch !== owner?.run ? undefined : owner
    const run_id = known?.run ?? launch ?? session
    if (known === undefined) this.sessions.set(session, { run: run_id, agent: MAIN })
    const sub = typeof body.agent_id === 'string' && body.agent_id !== '' ? body.agent_id : null
    const event = (kind: Kind, agent_id: string, ok: number | null = null) => {
      this.noteEvent(run_id, recv)
      out.push({ event: { ...blank({ run_id, agent_id, session_id: session, harness: 'claude-code', kind, ts_ms: recv, recv_ms: recv, dkey: hash([run_id, session, name, agent_id, recv]) }), ok } })
    }
    this.run(out, run_id, 'claude-code', recv)
    this.agent(out, { run_id, agent_id: MAIN, role: null, title: null, family: 'anthropic', model: null, effort: null, access: null, first_ms: recv })
    if (name === 'SessionStart' && body.source === 'clear') event('clear', MAIN)
    else if (name === 'SubagentStart' && sub !== null) {
      const role = typeof body.agent_type === 'string' && body.agent_type !== '' ? body.agent_type : null
      const pending = this.takePending(session, role, recv)
      const title = cleanTitle(body.description) ?? pending
      this.agent(out, { run_id, agent_id: sub, role, title, family: 'anthropic', model: null, effort: null, access: null, first_ms: recv })
      event('agent_start', sub)
    } else if (name === 'SubagentStop' && sub !== null) event('agent_end', sub, 1)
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

  // A worker Fern started: its agent row now, its native session once the harness names it, its end when it exits.
  workerStart(agent: Agent, harness: string, now: number): Msg[] {
    const out: Msg[] = []
    this.run(out, agent.run_id, null, now)
    this.agent(out, agent)
    this.noteEvent(agent.run_id, now)
    out.push({ event: blank({ run_id: agent.run_id, agent_id: agent.agent_id, session_id: '', harness, kind: 'agent_start', ts_ms: now, recv_ms: now, dkey: hash(['worker', agent.run_id, agent.agent_id, now, this.workerEvents++]) }) })
    return out
  }

  workerSession(run_id: string, agent_id: string, session: string) {
    this.sessions.set(session, { run: run_id, agent: agent_id })
  }

  workerEnd(run_id: string, agent_id: string, harness: string, ok: boolean, now: number): Msg[] {
    this.noteEvent(run_id, now)
    return [{ event: { ...blank({ run_id, agent_id, session_id: '', harness, kind: 'agent_end', ts_ms: now, recv_ms: now, dkey: hash(['worker-end', run_id, agent_id, now, this.workerEvents++]) }), ok: ok ? 1 : 0 } }]
  }
}
