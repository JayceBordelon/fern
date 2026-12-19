import { expect, test } from 'bun:test'
import { Ingest, MAIN, allowlist } from '../ingest'
import { decode } from '../otlp'
import type { Msg } from '../types'
import { logsJson, logsProto } from './otlp'

const KEEP = allowlist()
const CLAUDE = { 'service.name': 'claude-code', 'fern.run': 'r1' }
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
  for (const key of ['user.email', 'user.id', 'organization.id', 'user.account_id', 'prompt', 'response', 'tool_input']) expect(KEEP.has(key)).toBe(false)
})

test('tool events keep only short harness versions and known codes for failures', () => {
  const tool = (version: string, error_code: string, success: boolean) => {
    const payload = logsProto({ ...CODEX, 'service.version': version }, [{
      'event.name': 'codex.tool_result', 'conversation.id': 'c1', tool_name: 'exec_command', success, error_code, error: 'private',
    }])
    const [record] = decode(payload, 'x', '', 'logs', KEEP)
    return events(new Ingest().record(record!, NOW))[0]
  }
  expect(tool('0.178.0', 'timeout', false)).toMatchObject({ harness_version: '0.178.0', error_code: 'timeout', ok: 0 })
  expect(tool('v1', 'timeout', true)?.error_code).toBeNull()
  expect(tool('/private/build', 'private error', false)).toMatchObject({ harness_version: null, error_code: null })
})

test('Claude Code: a main request is the driver, its fill from input and cache over the reported window', () => {
  const ingest = new Ingest()
  const [rec] = decode(logsProto(CLAUDE, [apiRequest()]), 'application/x-protobuf', '', 'logs', KEEP)
  const out = ingest.record(rec!, NOW)
  expect(out[0]).toEqual({ run: { run_id: 'r1', harness: 'claude-code', label: null, started_ms: NOW } })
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

test('Claude Code: a side request after the driver is known leaves its model and fill alone', () => {
  const ingest = new Ingest()
  ingest.record(decode(logsProto(CLAUDE, [apiRequest()]), 'x', '', 'logs', KEEP)[0]!, NOW)
  const side = decode(logsProto(CLAUDE, [apiRequest({ query_source: 'title', model: 'claude-haiku-5-5', input_tokens: 5, cache_read_tokens: 0 })]), 'x', '', 'logs', KEEP)[0]!
  expect(ingest.record(side, NOW + 1)).toEqual([])
  const sub = decode(logsProto(CLAUDE, [apiRequest({ query_source: 'Explore', agent_id: 'a7' })]), 'x', '', 'logs', KEEP)[0]!
  expect(events(ingest.record(sub, NOW + 2))[0]!.agent_id).toBe('a7')
  ingest.workerSession('r1', 'w1', 'sw1')
  const worker = decode(logsProto(CLAUDE, [apiRequest({ 'session.id': 'sw1', query_source: 'worker' })]), 'x', '', 'logs', KEEP)[0]!
  expect(events(ingest.record(worker, NOW + 3))[0]!.agent_id).toBe('w1')
})

test('a resumed session lands in the new launch, from telemetry and from hooks', () => {
  const ingest = new Ingest()
  const usage = (run?: string) => {
    const resource = run === undefined ? { 'service.name': 'claude-code' } : { ...CLAUDE, 'fern.run': run }
    return events(ingest.record(decode(logsProto(resource, [apiRequest()]), 'x', '', 'logs', KEEP)[0]!, NOW))[0]!
  }
  expect(usage('r1').run_id).toBe('r1')
  expect(usage('r5').run_id).toBe('r5')
  const hook = (run: string | null) => events(ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a1' }, run, NOW))[0]!
  expect(hook('r5').run_id).toBe('r5')
  expect(hook('r6').run_id).toBe('r6')
  expect(usage().run_id).toBe('r6')
  expect(hook(null).run_id).toBe('r6')
  ingest.workerSession('r6', 'w1', 's1')
  expect(usage('r7')).toMatchObject({ run_id: 'r7', agent_id: MAIN })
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

test('hooks: clear, and a subagent starting and stopping', () => {
  const ingest = new Ingest()
  const kinds = (msgs: Msg[]) => events(msgs).map(e => `${e.kind}:${e.agent_id}`)
  expect(kinds(ingest.hook({ session_id: 's1', hook_event_name: 'SessionStart', source: 'clear', transcript_path: '/tmp/x' }, 'r1', NOW))).toEqual([`clear:${MAIN}`])
  const start = ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' }, 'r1', NOW)
  expect(agents(start).at(-1)).toMatchObject({ agent_id: 'a1', role: 'Explore', title: null, parent_id: MAIN })
  expect(kinds(start)).toEqual(['agent_start:a1'])
  expect(kinds(ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStop', agent_id: 'a1', last_assistant_message: 'never kept' }, 'r1', NOW))).toEqual(['agent_end:a1'])
  expect(() => ingest.hook({ hook_event_name: 'SubagentStop' }, null, NOW)).toThrow()
})

test('PreToolUse on Agent or Task pairs tool_input.description with SubagentStart without keeping prompts', () => {
  const ingest = new Ingest()
  expect(ingest.hook({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: 'Search auth middleware', subagent_type: 'Explore', prompt: 'secret prompt' } }, 'r1', NOW)).toEqual([])
  expect(ingest.hook({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: { description: 'Review retry loop', prompt: 'never kept' } }, 'r1', NOW + 10)).toEqual([])
  const first = ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' }, 'r1', NOW + 20)
  expect(agents(first).at(-1)).toMatchObject({ agent_id: 'a1', role: 'Explore', title: 'Search auth middleware' })
  expect(JSON.stringify(first)).not.toContain('secret prompt')
  const second = ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a2', agent_type: 'general-purpose' }, 'r1', NOW + 30)
  expect(agents(second).at(-1)).toMatchObject({ agent_id: 'a2', role: 'general-purpose', title: 'Review retry loop' })
  // A direct description on SubagentStart wins, and expired pending entries are ignored.
  ingest.hook({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: 'Stale call', subagent_type: 'Explore' } }, 'r1', NOW)
  const expired = ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a3', agent_type: 'Explore' }, 'r1', NOW + 60_000)
  expect(agents(expired).at(-1)).toMatchObject({ agent_id: 'a3', role: 'Explore', title: null })
  const direct = ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: 'a4', agent_type: 'Explore', description: 'Direct title' }, 'r1', NOW + 60_010)
  expect(agents(direct).at(-1)).toMatchObject({ agent_id: 'a4', role: 'Explore', title: 'Direct title' })
})

test('a direct subagent description still consumes its pending title', () => {
  const ingest = new Ingest()
  const call = { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { description: 'Old title', subagent_type: 'Explore' } }
  const start = (id: string, over: Record<string, string> = {}) => agents(ingest.hook({ session_id: 's1', hook_event_name: 'SubagentStart', agent_id: id, agent_type: 'Explore', ...over }, 'r1', NOW + 10)).at(-1)
  ingest.hook(call, 'r1', NOW)
  expect(start('a1', { description: 'Direct title' })).toMatchObject({ agent_id: 'a1', title: 'Direct title' })
  expect(start('a2')).toMatchObject({ agent_id: 'a2', title: null })
})

test('a worker session is the worker, not the driver, and keeps its title through telemetry', () => {
  const ingest = new Ingest({ 'gpt-6-luna': 272_000 })
  ingest.workerStart({ run_id: 'r2', agent_id: 'w1', parent_id: MAIN, role: 'reviewer', title: 'Review parser bounds', family: 'openai', model: 'gpt-6-luna', effort: 'low', access: null, first_ms: NOW }, 'codex', NOW)
  ingest.workerSession('r2', 'w1', 'c9')
  const rec = decode(logsProto(CODEX, [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'conversation.id': 'c9', model: 'gpt-6-luna', input_token_count: 100 }]), 'x', '', 'logs', KEEP)[0]!
  const out = ingest.record(rec, NOW)
  expect(events(out)[0]!.agent_id).toBe('w1')
  expect(agents(out)).toEqual([])
  const retitled = ingest.retitle('r2', 'w1', 'Fix parser bounds')
  expect(agents(retitled)).toEqual([expect.objectContaining({ agent_id: 'w1', title: 'Fix parser bounds' })])
  expect(ingest.retitle('r2', 'w1', 'Fix parser bounds')).toEqual([])
})

test('a worker heard from before its driver leaves the run for the driver\'s telemetry to name', () => {
  const ingest = new Ingest()
  const first = ingest.workerStart({ run_id: 'r1', agent_id: 'w1', parent_id: MAIN, role: 'reviewer', title: 'Review diff', family: 'openai', model: 'gpt-6-luna', effort: 'low', access: null, first_ms: NOW }, 'codex', NOW)
  expect(first[0]).toEqual({ run: { run_id: 'r1', harness: 'unknown', label: null, started_ms: NOW } })
  const rec = decode(logsProto(CLAUDE, [apiRequest()]), 'x', '', 'logs', KEEP)[0]!
  expect(ingest.record(rec, NOW + 1)[0]).toEqual({ run: { run_id: 'r1', harness: 'claude-code', label: null, started_ms: NOW } })
})

test('prune forgets stale sessions but keeps runs with live workers', () => {
  const ingest = new Ingest()
  const start = { session_id: 'first', hook_event_name: 'SessionStart' }
  ingest.hook(start, 'old', NOW)
  ingest.hook({ ...start, session_id: 'second' }, 'busy', NOW)
  expect([...ingest.prune(NOW + 100, NOW + 10, new Set(['busy']))]).toEqual(['old'])
  expect(ingest.hasAgent('old', MAIN)).toBe(false)
  expect(ingest.hasAgent('busy', MAIN)).toBe(true)
  ingest.hook(start, 'new', NOW + 101)
  expect(ingest.hasAgent('new', MAIN)).toBe(true)
})

const AGY = { 'service.name': 'antigravity', 'service.version': '1.6.0', 'fern.run': 'r3' }
// As agy 1.6.0 sent it, with the ids shortened.
const agyUsage = (over: Record<string, string | number> = {}) => ({
  'event.name': 'antigravity.gen_ai.usage',
  'gen_ai.operation.name': 'chat',
  'gen_ai.conversation.id': 'g1',
  'gen_ai.request.model': 'MODEL_PLACEHOLDER_M438',
  'gen_ai.response.model': 'gemini-4-carbon',
  'gen_ai.response.id': 'resp1',
  'gen_ai.usage.input_tokens': 2209,
  'gen_ai.usage.output_tokens': 55,
  'gen_ai.usage.cache_read.input_tokens': 8038,
  'gen_ai.usage.cache_creation.input_tokens': 0,
  'antigravity.usage.thinking_output_tokens': 0,
  ...over,
})

test('Antigravity: usage names the driver and its tokens, and with no window sent there is no fill', () => {
  const ingest = new Ingest()
  const rec = decode(logsProto(AGY, [agyUsage()]), 'x', '', 'logs', KEEP)[0]!
  const out = ingest.record(rec, NOW)
  expect(out[0]).toEqual({ run: { run_id: 'r3', harness: 'antigravity', label: null, started_ms: NOW } })
  expect(agents(out)[0]).toMatchObject({ agent_id: MAIN, family: 'neutral', model: 'gemini-4-carbon', effort: null })
  expect(events(out)[0]).toMatchObject({ harness: 'antigravity', kind: 'usage', ts_ms: NOW, tok_in: 2209, tok_out: 55, tok_cache_r: 8038, tok_cache_w: 0, tok_reason: 0, fill_pm: null })
})

test('Antigravity: two answers with the same counts stay two events, and a tool call is a tool', () => {
  const ingest = new Ingest()
  const [a, b] = decode(logsProto(AGY, [agyUsage(), agyUsage({ 'gen_ai.response.id': 'resp2' })]), 'x', '', 'logs', KEEP)
  expect(events(ingest.record(a!, NOW))[0]!.dkey).not.toBe(events(ingest.record(b!, NOW))[0]!.dkey)
  const tool = decode(logsProto(AGY, [{ 'event.name': 'antigravity.tool.execution', 'gen_ai.conversation.id': 'g1', 'gen_ai.tool.name': 'read_file', 'gen_ai.tool.call.id': 'call_1', 'antigravity.duration_ms': 3, 'antigravity.step.status': 'CORTEX_STEP_STATUS_DONE' }]), 'x', '', 'logs', KEEP)[0]!
  expect(events(ingest.record(tool, NOW))[0]).toMatchObject({ kind: 'tool', tool: 'read_file', dur_ms: 3, ok: null })
})

test('continuing an Antigravity conversation reports usage to the new garden', () => {
  const ingest = new Ingest()
  for (const run of ['r3', 'r4']) {
    const rec = decode(logsProto({ ...AGY, 'fern.run': run }, [agyUsage({ 'gen_ai.response.id': run })]), 'x', '', 'logs', KEEP)[0]!
    expect(events(ingest.record(rec, NOW))[0]!.run_id).toBe(run)
  }
})
