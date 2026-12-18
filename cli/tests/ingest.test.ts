import { expect, test } from 'bun:test'
import { Ingest, MAIN, MAPPINGS, allowlist } from '../ingest'
import { decode } from '../otlp'
import type { Msg } from '../types'
import { logsJson, logsProto } from './otlp'

const KEEP = allowlist()
const CLAUDE = { 'service.name': 'claude-code', 'fern.run': 'r1', 'fern.profile': 'work' }
const CODEX = { 'service.name': 'codex_exec', 'fern.run': 'r2' }
const NOW = 1_800_000_000_000

const apiRequest = (over: Record<string, string | number> = {}) => ({
  'event.name': 'api_request',
  'event.timestamp': '2027-01-15T08:00:00.000Z',
  'session.id': 's1',
  model: 'claude-opus-5-5',
  effort: 'high',
  query_source: 'repl_main_thread',
  input_tokens: 10,
  output_tokens: 20,
  cache_read_tokens: 49_990,
  cache_creation_tokens: 0,
  context_window_size: 200_000,
  'user.email': 'someone@example.com',
  prompt: 'never kept',
  ...over,
})

const events = (msgs: Msg[]) => msgs.flatMap(m => ('event' in m ? [m.event] : []))
const agents = (msgs: Msg[]) => msgs.flatMap(m => ('agent' in m ? [m.agent] : []))

test('the decoder keeps only allowlisted attributes and never a log body that is not an event name', () => {
  for (const [body, type] of [[logsJson(CLAUDE, [apiRequest()]), 'application/json'], [logsProto(CLAUDE, [apiRequest()]), 'application/x-protobuf']] as const) {
    const [rec] = decode(typeof body === 'string' ? new TextEncoder().encode(body) : body, type, '', 'logs', KEEP)
    expect(rec!.attrs['user.email']).toBeUndefined()
    expect(rec!.attrs.prompt).toBeUndefined()
    expect(rec!.name).toBe('')
    expect(rec!.attrs.input_tokens).toBe(10)
    expect(rec!.resource['fern.run']).toBe('r1')
    expect(JSON.stringify(rec)).not.toContain('decoder must drop')
  }
})

test('allowlist holds no identity or content keys', () => {
  for (const key of ['user.email', 'user.id', 'organization.id', 'user.account_id', 'prompt', 'response', 'tool_input', 'gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result']) expect(KEEP.has(key)).toBe(false)
})

test('Claude Code: a main request is the driver, its fill from input and cache over the reported window', () => {
  const ingest = new Ingest()
  const [rec] = decode(logsProto(CLAUDE, [apiRequest()]), 'application/x-protobuf', '', 'logs', KEEP)
  const out = ingest.record(rec!, NOW)
  expect(out[0]).toEqual({ run: { run_id: 'r1', harness: 'claude-code', profile: 'work', label: null, started_ms: NOW } })
  expect(agents(out)[0]).toMatchObject({ agent_id: MAIN, parent_id: null, family: 'anthropic', model: 'claude-opus-5-5', effort: 'high' })
  const [e] = events(out)
  expect(e).toMatchObject({ kind: 'usage', tok_in: 10, tok_out: 20, tok_cache_r: 49_990, fill_pm: 250, ts_ms: Date.parse('2027-01-15T08:00:00.000Z') })
})

test('Claude Code: a side request is skipped, a subagent request is its own agent', () => {
  const ingest = new Ingest()
  const side = decode(logsProto(CLAUDE, [apiRequest({ query_source: 'title', model: 'claude-haiku-5-5' })]), 'x', '', 'logs', KEEP)[0]!
  expect(ingest.record(side, NOW)).toEqual([])
  const sub = decode(logsProto(CLAUDE, [apiRequest({ query_source: 'Explore', agent_id: 'a7' })]), 'x', '', 'logs', KEEP)[0]!
  const out = ingest.record(sub, NOW)
  expect(agents(out)[0]).toMatchObject({ agent_id: 'a7', parent_id: MAIN })
  expect(events(out)[0]!.agent_id).toBe('a7')
})

test('the same record sent twice has the same dedup key', () => {
  const rec = decode(logsProto(CLAUDE, [apiRequest()]), 'x', '', 'logs', KEEP)[0]!
  expect(events(new Ingest().record(rec, NOW))[0]!.dkey).toBe(events(new Ingest().record(rec, NOW + 5))[0]!.dkey)
})

test('Codex: numbers sent as strings count, and the window comes from the catalog', () => {
  const ingest = new Ingest({ 'gpt-6-luna': 272_000 })
  const rec = decode(
    logsProto(CODEX, [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'conversation.id': 'c1', model: 'gpt-6-luna', input_token_count: '27200', output_token_count: '5', cached_token_count: 9600 }]),
    'x', '', 'logs', KEEP,
  )[0]!
  const [e] = events(ingest.record(rec, NOW))
  expect(e).toMatchObject({ harness: 'codex', run_id: 'r2', tok_in: 27_200, tok_out: 5, tok_cache_r: 9600, fill_pm: 100 })
})

test('Codex: a model the catalog does not know reports no fill', () => {
  const rec = decode(logsProto(CODEX, [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'conversation.id': 'c1', model: 'mystery', input_token_count: 5 }]), 'x', '', 'logs', KEEP)[0]!
  expect(events(new Ingest().record(rec, NOW))[0]!.fill_pm).toBeNull()
})

test('hooks: clear, a subagent starting and stopping, and the plugin milestones replayed', () => {
  const ingest = new Ingest()
  const kinds = (msgs: Msg[]) => events(msgs).map(e => `${e.kind}:${e.agent_id}`)
  expect(kinds(ingest.hook({ session_id: 's1', hook_event_name: 'SessionStart', source: 'clear', transcript_path: '/tmp/x' }, 'r1', NOW))).toEqual([`clear:${MAIN}`])
  const start = ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' }, 'r1', NOW)
  expect(agents(start).at(-1)).toMatchObject({ agent_id: 'a1', role: 'Explore', parent_id: MAIN })
  expect(kinds(start)).toEqual(['agent_start:a1'])
  ingest.hook({ session_id: 's1', hook_event_name: 'PostToolUse', agent_id: 'a1', tool_name: 'mcp__fern__milestones', tool_input: { action: 'set', milestones: ['Read', 'Fix', 'Test'] } }, 'r1', NOW)
  const done = ingest.hook({ session_id: 's1', hook_event_name: 'PostToolUse', agent_id: 'a1', tool_name: 'mcp__fern__milestones', tool_input: { action: 'done', milestone: 1 } }, 'r1', NOW)
  expect(done).toContainEqual({ milestone: { run_id: 'r1', agent_id: 'a1', done: 1, total: 3, label: 'Fix' } })
  expect(kinds(ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStop', agent_id: 'a1', last_assistant_message: 'never kept' }, 'r1', NOW))).toEqual(['agent_end:a1'])
  expect(() => ingest.hook({ hook_event_name: 'SubagentStop' }, null, NOW)).toThrow()
})

test('a worker session is the worker, not the driver', () => {
  const ingest = new Ingest({ 'gpt-6-luna': 272_000 })
  ingest.workerStart({ run_id: 'r2', agent_id: 'w1', parent_id: MAIN, role: 'reviewer', family: 'openai', model: 'gpt-6-luna', effort: 'low', profile: null, access: null, first_ms: NOW }, 'codex', NOW)
  ingest.workerSession('r2', 'w1', 'c9')
  const rec = decode(logsProto(CODEX, [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'conversation.id': 'c9', model: 'gpt-6-luna', input_token_count: 100 }]), 'x', '', 'logs', KEEP)[0]!
  const out = ingest.record(rec, NOW)
  expect(events(out)[0]!.agent_id).toBe('w1')
  expect(agents(out)).toEqual([])
})

test('a worker heard from before its driver leaves the run for the driver\'s telemetry to name', () => {
  const ingest = new Ingest()
  const first = ingest.workerStart({ run_id: 'r1', agent_id: 'w1', parent_id: MAIN, role: 'reviewer', family: 'openai', model: 'gpt-6-luna', effort: 'low', profile: null, access: null, first_ms: NOW }, 'codex', NOW)
  expect(first[0]).toEqual({ run: { run_id: 'r1', harness: 'unknown', profile: null, label: null, started_ms: NOW } })
  const rec = decode(logsProto(CLAUDE, [apiRequest()]), 'x', '', 'logs', KEEP)[0]!
  expect(ingest.record(rec, NOW + 1)[0]).toEqual({ run: { run_id: 'r1', harness: 'claude-code', profile: 'work', label: null, started_ms: NOW } })
})

// What agy 1.6.0 logged for one headless turn, its ids shortened and a content attribute added for the decoder.
const AGY = { 'service.name': 'antigravity', 'service.version': '1.6.0', 'fern.run': 'r3' }
const agyTurn: Array<Record<string, string>> = [
  { 'event.name': 'antigravity.step.completed', 'antigravity.step.type': 'CORTEX_STEP_TYPE_USER_INPUT', 'antigravity.step.status': 'CORTEX_STEP_STATUS_DONE', 'antigravity.step.index': '0', 'gen_ai.conversation.id': 'g1', 'antigravity.execution_id': 'x1' },
  { 'event.name': 'antigravity.step.completed', 'antigravity.step.type': 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', 'gen_ai.conversation.id': 'g1', 'antigravity.execution_id': 'x1' },
  {
    'event.name': 'antigravity.gen_ai.usage', 'gen_ai.conversation.id': 'g1', 'gen_ai.response.model': 'gemini-4-neon', 'gen_ai.response.id': 'resp1',
    'gen_ai.usage.input_tokens': '11035', 'gen_ai.usage.output_tokens': '313', 'gen_ai.usage.cache_read.input_tokens': '8978', 'gen_ai.usage.cache_creation.input_tokens': '0', 'antigravity.usage.thinking_output_tokens': '259',
    'gen_ai.input.messages': 'a prompt never kept',
  },
  { 'event.name': 'antigravity.tool.execution', 'gen_ai.conversation.id': 'g1', 'gen_ai.tool.name': 'read_file', 'antigravity.step.status': 'CORTEX_STEP_STATUS_DONE', 'antigravity.duration_ms': '2', 'gen_ai.tool.call.id': 'call1', 'gen_ai.tool.call.arguments': '{"Path":"/secret"}' },
  { 'event.name': 'antigravity.tool.execution', 'gen_ai.conversation.id': 'g1', 'gen_ai.tool.name': 'run_command', 'antigravity.step.status': 'CORTEX_STEP_STATUS_ERROR', 'antigravity.duration_ms': '9', 'gen_ai.tool.call.id': 'call2' },
  { 'event.name': 'antigravity.hook', 'antigravity.hook.name': 'chain_check', 'antigravity.execution_id': 'x1' },
]

test('Antigravity: a worker turn logs its session, tokens and tools as agy, and none of its content', () => {
  const ingest = new Ingest()
  ingest.workerStart({ run_id: 'r3', agent_id: 'w1', parent_id: MAIN, role: 'explorer', family: 'neutral', model: 'gemini-4-neon', effort: 'low', profile: null, access: null, first_ms: NOW }, 'agy', NOW)
  ingest.workerSession('r3', 'w1', 'g1')
  const recs = decode(logsProto(AGY, agyTurn), 'application/x-protobuf', '', 'logs', KEEP)
  expect(JSON.stringify(recs)).not.toContain('secret')
  expect(JSON.stringify(recs)).not.toContain('never kept')
  const out = recs.flatMap(rec => ingest.record(rec, NOW + 1))
  expect(agents(out)).toEqual([])
  const logged = events(out)
  expect(logged.map(e => `${e.harness}:${e.kind}:${e.agent_id}:${e.run_id}`)).toEqual(['agy:session:w1:r3', 'agy:usage:w1:r3', 'agy:tool:w1:r3', 'agy:tool:w1:r3'])
  expect(logged[1]).toMatchObject({ session_id: 'g1', tok_in: 11_035, tok_out: 313, tok_cache_r: 8978, tok_cache_w: 0, tok_reason: 259, fill_pm: null })
  expect(logged[2]).toMatchObject({ tool: 'read_file', ok: 1, dur_ms: 2 })
  expect(logged[3]).toMatchObject({ tool: 'run_command', ok: 0, dur_ms: 9 })
  expect(new Set(logged.map(e => e.dkey)).size).toBe(4)
})

test('Antigravity: a session the garden did not start is a run of its own, named agy', () => {
  const recs = decode(new TextEncoder().encode(logsJson({ 'service.name': 'antigravity' }, agyTurn.slice(0, 1))), 'application/json', '', 'logs', KEEP)
  const out = new Ingest().record(recs[0]!, NOW)
  expect(out[0]).toEqual({ run: { run_id: 'g1', harness: 'agy', profile: null, label: null, started_ms: NOW } })
  expect(events(out)[0]).toMatchObject({ harness: 'agy', kind: 'session', agent_id: MAIN })
})

test('every path tags its events with one of the three harness names', () => {
  expect(MAPPINGS.map(m => m.harness)).toEqual(['claude-code', 'codex', 'agy'])
  const ingest = new Ingest()
  const agent = { run_id: 'r1', agent_id: 'w1', parent_id: MAIN, role: null, family: 'neutral' as const, model: null, effort: null, profile: null, access: null, first_ms: NOW }
  const all = [
    ...ingest.record(decode(logsProto(CLAUDE, [apiRequest()]), 'x', '', 'logs', KEEP)[0]!, NOW),
    ...ingest.record(decode(logsProto(CODEX, [{ 'event.name': 'codex.conversation_starts', 'conversation.id': 'c1' }]), 'x', '', 'logs', KEEP)[0]!, NOW),
    ...ingest.record(decode(logsProto(AGY, agyTurn.slice(0, 1)), 'x', '', 'logs', KEEP)[0]!, NOW),
    ...ingest.hook({ session_id: 's1', hook_event_name: 'SessionStart', source: 'clear' }, 'r1', NOW),
    ...ingest.workerStart(agent, 'agy', NOW),
    ...ingest.workerEnd('r1', 'w1', 'codex', true, NOW),
    ...ingest.quota([{ harness: 'claude-code', pool: 'claude', label: '5h', percent: 1, reset_ms: null }], NOW),
  ]
  expect(new Set(events(all).map(e => e.harness))).toEqual(new Set(['claude-code', 'codex', 'agy']))
})

test('a plan reading is logged once until its percent or reset changes', () => {
  const ingest = new Ingest()
  const reading = { harness: 'codex' as const, pool: 'codex', label: 'wk', percent: 13, reset_ms: 1_798_143_791_000 }
  const first = events(ingest.quota([reading], NOW))
  expect(first).toHaveLength(1)
  expect(first[0]).toMatchObject({ harness: 'codex', kind: 'measurement', run_id: '', quota_pool: 'codex', quota_window: 'wk', quota_pct: 13, quota_reset_ms: 1_798_143_791_000, tok_in: null })
  expect(ingest.quota([reading], NOW + 300_000)).toEqual([])
  expect(events(ingest.quota([{ ...reading, percent: 14 }], NOW + 600_000))[0]!.quota_pct).toBe(14)
  expect(events(ingest.quota([{ ...reading, percent: 14, reset_ms: null }], NOW + 900_000))).toHaveLength(1)
  expect(events(ingest.quota([{ ...reading, harness: 'agy', pool: 'gemini', percent: 14, reset_ms: null }], NOW + 900_000))).toHaveLength(1)
})
