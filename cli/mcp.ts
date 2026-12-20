// Fern sets X-Fern-Run for every harness, and X-Fern-Agent only for workers.
import { loadRoles } from './config'
import { BLAMES, FAILURE_KINDS } from './failures'
import type { Blame, FailureKind } from './failures'
import { cleanTitle } from './ingest'
import { SIZES, TASKS } from './router'
import routingGuide from './routing-guide.json'
import type { StartArgs, Workers } from './workers'

const SHARED_TOOLS = [
  {
    name: 'milestones',
    description:
      'Report progress as milestones so the person watching the garden sees a track fill. Call it with done 0, total and the first milestone as label before starting, then again each time one is reached. Pass optional title to set or refine the task title. Workers started by Fern are known by their own id, so agent can be left out there.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'The worker or subagent id' },
        done: { type: 'integer', minimum: 0 },
        total: { type: 'integer', minimum: 1 },
        label: { type: 'string', description: 'The milestone being worked on' },
        title: { type: 'string', description: 'Optional short plain-language task title to set or refine' },
      },
      required: ['done', 'total', 'label'],
    },
  },
  {
    name: 'roles_list',
    description: 'List optional worker roles and their purposes.',
    inputSchema: { type: 'object', properties: {} },
  },
]

const WORKER_TOOLS = [
  {
    name: 'worker_start',
    description: 'Start a background worker. Fern picks the model and effort for the task and returns its id, route and reason. Check on it with worker_status. Set full_access only when the user asked for it for this task.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', enum: TASKS, description: 'The kind of work' },
        title: { type: 'string', description: 'Short plain-language name for the work, at most about 40 characters (e.g. "CLI picker and fern pref")' },
        size: { type: 'string', enum: SIZES, description: 'Expected scope of work, medium by default' },
        role: { type: 'string', description: 'Optional prompt from roles_list' },
        model: { type: 'string', description: 'Only if the user explicitly named a model. Use agy:claude-opus-5-5 for hosted Opus.' },
        prompt: { type: 'string', description: 'The task' },
        full_access: { type: 'boolean', description: 'Only when the user asked for full access for this task' },
        cwd: { type: 'string', description: 'The workspace, default the garden\'s working directory' },
      },
      required: ['task', 'title', 'prompt'],
    },
  },
  { name: 'worker_status', description: 'A worker\'s status (working, idle, failed or stopped), its last reply once idle, and its error once failed.', inputSchema: { type: 'object', properties: { worker: { type: 'string' } }, required: ['worker'] } },
  { name: 'worker_send', description: 'Send an idle worker a follow-up message in the same session. Check on it with worker_status.', inputSchema: { type: 'object', properties: { worker: { type: 'string' }, message: { type: 'string' } }, required: ['worker', 'message'] } },
  { name: 'worker_stop', description: 'Stop a working worker.', inputSchema: { type: 'object', properties: { worker: { type: 'string' } }, required: ['worker'] } },
]

const WORKER_TOOL_NAMES = new Set(WORKER_TOOLS.map(tool => tool.name))

const WORKER = /^w[1-9]\d*$/
const COMMIT = {
  name: 'commit',
  description: 'Stage all changes in your assigned Git working tree and commit with the configured identity. Returns the new SHA.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { message: { type: 'string', minLength: 1 } },
    required: ['message'],
  },
}

const DRIVER_TOOLS = [
  {
    name: 'report_failure',
    description: 'Report a worker failure so Fern routes around weak models and tracks bad briefs. Call this when a finished worker produced a wrong, incomplete, broken, slow or costly result. Blame yourself honestly by setting blame to "orchestrator" when your brief was under-specified, missing context or misleading.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: { type: 'string', pattern: WORKER.source, description: 'The id from worker_start' },
        kind: { type: 'string', enum: FAILURE_KINDS, description: 'What went wrong' },
        explanation: { type: 'string', minLength: 1, description: 'What went wrong or what the brief missed' },
        blame: { type: 'string', enum: BLAMES, description: 'worker if the model fell short, orchestrator if the brief was bad or under-specified' },
      },
      required: ['worker', 'kind', 'explanation', 'blame'],
    },
  },
  {
    name: 'routing_guide',
    description: 'Read optional model recommendations by domain. This does not start a worker or change routing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

function parseReport(args: Record<string, unknown>): { worker: string; kind: FailureKind; explanation: string; blame: Blame } {
  if (Object.keys(args).some(key => !['worker', 'kind', 'explanation', 'blame'].includes(key))) {
    throw new Error('Unexpected report_failure field.')
  }
  const { worker, kind, explanation, blame } = args
  if (typeof worker !== 'string' || !WORKER.test(worker)) throw new Error('Use a worker id from worker_start.')
  const validKind = FAILURE_KINDS.find(value => value === kind)
  if (!validKind) throw new Error(`Choose a failure kind from ${FAILURE_KINDS.join(', ')}.`)
  if (typeof explanation !== 'string' || explanation.trim() === '') throw new Error('Explain what went wrong.')
  const validBlame = BLAMES.find(value => value === blame)
  if (!validBlame) throw new Error(`Choose blame from ${BLAMES.join(', ')}.`)
  return { worker, kind: validKind, explanation: explanation.trim(), blame: validBlame }
}

type Garden = { workers: Workers }
export type Milestones = (run: string, agent: string, done: number, total: number, label: string, title?: string) => void | Promise<void>

type Rpc = { jsonrpc: '2.0'; id?: string | number; method: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } }

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) })

async function call(name: string, args: Record<string, unknown>, run: string | null, agent: string | null, { workers }: Garden, milestones: Milestones) {
  if (name === 'roles_list') return { roles: loadRoles().map(({ name, purpose }) => ({ name, purpose })) }
  if (agent !== null && WORKER_TOOL_NAMES.has(name)) throw new Error('Workers cannot delegate or manage other workers.')
  if (run === null) throw new Error('No run: this harness was not launched by fern, so the garden does not know which run you are. Launch it with fern.')
  if (name === 'milestones') {
    const who = agent ?? (typeof args.agent === 'string' && args.agent !== '' ? args.agent : null)
    if (who === null) throw new Error('Name the agent: a worker id or a subagent id.')
    const done = Number(args.done)
    const total = Number(args.total)
    if (!Number.isInteger(done) || !Number.isInteger(total) || total < 1 || done < 0 || done > total) throw new Error('done and total must be whole numbers with 0 <= done <= total and total >= 1.')
    const title = cleanTitle(args.title)
    await milestones(run, who, done, total, String(args.label ?? ''), title ?? undefined)
    return `${who}: ${done}/${total}`
  }
  if (name === 'commit') {
    if (agent === null) throw new Error('Only a worker can commit.')
    if (Object.keys(args).length !== 1 || typeof args.message !== 'string' || !args.message.trim() || args.message.includes('\0')) {
      throw new Error('Supply only a nonempty commit message.')
    }
    return workers.commit(run, agent, args.message)
  }
  if (agent !== null && DRIVER_TOOLS.some(tool => tool.name === name)) throw new Error('Only the main driver can use this tool.')
  if (name === 'routing_guide') {
    if (Object.keys(args).length) throw new Error('routing_guide takes no arguments.')
    return routingGuide
  }
  if (name === 'report_failure') {
    const report = parseReport(args)
    const { id, shared } = await workers.reportFailure(run, report.worker, report.kind, report.explanation, report.blame)
    return { recorded: true, shared, id }
  }
  if (name === 'worker_start') return workers.start(run, args as StartArgs, agent)
  const id = String(args.worker ?? '')
  if (name === 'worker_status') return workers.status(run, id)
  if (name === 'worker_send') {
    await workers.send(run, id, String(args.message ?? ''))
    return { worker: id, status: 'working' }
  }
  if (name === 'worker_stop') {
    await workers.stop(run, id)
    return { worker: id, status: 'stopped' }
  }
  throw new Error(`No tool named ${name}.`)
}

// One JSON-RPC message in, its answer out, or null for a notification.
export async function handle(msg: Rpc, run: string | null, agent: string | null, garden: Garden, milestones: Milestones, version: string) {
  if (msg.id === undefined) return null
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fern-garden', version } })
  if (msg.method === 'ping') return reply({})
  if (msg.method === 'tools/list') {
    const base = agent === null ? [...SHARED_TOOLS, ...WORKER_TOOLS] : SHARED_TOOLS
    const extra = !run ? [] : agent === null ? DRIVER_TOOLS : [COMMIT]
    return reply({ tools: [...base, ...extra] })
  }
  if (msg.method === 'tools/call') {
    try {
      return reply(text(await call(msg.params?.name ?? '', msg.params?.arguments ?? {}, run, agent, garden, milestones)))
    } catch (error) {
      return reply(text((error as Error).message, true))
    }
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
}
