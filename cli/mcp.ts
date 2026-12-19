// Fern sets X-Fern-Run for every harness, and X-Fern-Agent only for workers.
import { loadRoles } from './config'
import { cleanTitle } from './ingest'
import { FAILURES, IDENT } from './outbox'
import type { Verdict } from './outbox'
import { SIZES, TASKS } from './router'
import type { Syncer } from './sync'
import type { StartArgs, Workers } from './workers'

const TOOLS = [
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

const WORKER = /^w[1-9]\d*$/
const MAX_DAYS = 2_147_483_647
const DRIVER_TOOLS = [
  {
    name: 'task_verdict',
    description: 'With Routing optimization on, record how a finished task went. Omit worker for your own run. A new verdict for the same worker or run replaces the previous one. Grade only after checking the result. An idle process alone proves nothing. Give a failure reason only for a fail.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        worker: { type: 'string', pattern: WORKER.source, description: 'The id from worker_start' },
        category: { type: 'string', pattern: IDENT.source, description: 'A short task category such as review or implement. Never include task content.' },
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        checked_by: { type: 'string', enum: ['test', 'review', 'user'], description: 'Optional local evidence for a checked outcome. Never send free text.' },
        failure: { type: 'string', enum: FAILURES },
      },
      required: ['category', 'verdict'],
    },
  },
  {
    name: 'routing_profile',
    description: 'Read your synced task counts, pass rates and average costs by category, harness and model over the last N days.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { days: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: 90 } },
    },
  },
]

function taskVerdict(args: Record<string, unknown>): Verdict {
  if (args.checked_by !== undefined && !['test', 'review', 'user'].some(value => value === args.checked_by)) throw new Error('Choose test, review or user.')
  if (Object.keys(args).some(key => !['checked_by', 'worker', 'category', 'verdict', 'failure'].includes(key))) throw new Error('Unexpected verdict field.')
  const { worker, category, verdict, failure } = args
  if (worker !== undefined && (typeof worker !== 'string' || !WORKER.test(worker))) throw new Error('Use a worker id from worker_start.')
  if (typeof category !== 'string' || !IDENT.test(category)) throw new Error('Use a short category without spaces or slashes.')
  if (verdict !== 'pass' && verdict !== 'fail') throw new Error('Choose pass or fail.')
  if (verdict === 'pass' && failure !== undefined) throw new Error('Only failed tasks have a failure reason.')
  const reason = FAILURES.find(value => value === failure)
  if (verdict === 'fail' && !reason) throw new Error(`Choose a failure reason from ${FAILURES.join(', ')}.`)
  return { worker, category, verdict, failure: reason ?? null }
}

type Garden = { workers: Workers; syncer: Syncer }
export type Milestones = (run: string, agent: string, done: number, total: number, label: string, title?: string) => void | Promise<void>

type Rpc = { jsonrpc: '2.0'; id?: string | number; method: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } }

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) })

async function call(name: string, args: Record<string, unknown>, run: string | null, agent: string | null, { workers, syncer }: Garden, milestones: Milestones) {
  if (name === 'roles_list') return { roles: loadRoles().map(({ name, purpose }) => ({ name, purpose })) }
  if (run === null) throw new Error('No run: this harness was not launched by fern, so the garden does not know which run you are. Launch it with fern.')
  if (name === 'milestones') {
    const who = typeof args.agent === 'string' && args.agent !== '' ? args.agent : agent
    if (who === null) throw new Error('Name the agent: a worker id or a subagent id.')
    const done = Number(args.done)
    const total = Number(args.total)
    if (!Number.isInteger(done) || !Number.isInteger(total) || total < 1 || done < 0 || done > total) throw new Error('done and total must be whole numbers with 0 <= done <= total and total >= 1.')
    const title = cleanTitle(args.title)
    await milestones(run, who, done, total, String(args.label ?? ''), title ?? undefined)
    return `${who}: ${done}/${total}`
  }
  if (name === 'task_verdict' || name === 'routing_profile') {
    if (agent !== null) throw new Error('Only the main driver can use this tool.')
    if (name === 'task_verdict') {
      const verdict = taskVerdict(args)
      const worker = verdict.worker && workers.context(run, verdict.worker)
      if (worker && worker.status === 'working') throw new Error('Wait for the worker to finish before grading it.')
      const queued = await syncer.queueRoutingEval(run, verdict)
      if (worker && queued) {
        worker.graded = true
        syncer.reviewContext()?.record(worker.id, worker.scope && args.checked_by && worker.status !== 'stopped'
          ? { scope: worker.scope, run, failure: verdict.failure, at: Date.now() } : null)
      }
      return { queued }
    }
    const days = args.days === undefined ? 90 : args.days
    if (Object.keys(args).some(key => key !== 'days') || typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
      throw new Error('Give days as a positive integer.')
    }
    return syncer.routingProfile(days)
  }
  if (name === 'worker_start') {
    const result = await workers.start(run, args as StartArgs, agent)
    const scope = workers.context(run, result.worker)?.scope
    const suggestion = scope && syncer.reviewContext()?.suggest(run, scope, Date.now())
    return suggestion ? { ...result, suggestion } : result
  }
  const id = String(args.worker ?? '')
  if (name === 'worker_status') {
    const status = workers.status(run, id)
    const worker = workers.context(run, id)
    if (agent === null && worker && !worker.graded && (status.status === 'idle' || status.status === 'failed') && syncer.reviewContext()) {
      return { ...status, review: 'Verify the result independently. If conclusive, call task_verdict for this worker with checked_by. Otherwise leave it ungraded.' }
    }
    return status
  }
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
  if (msg.method === 'tools/list') return reply({ tools: run && agent === null ? [...TOOLS, ...DRIVER_TOOLS] : TOOLS })
  if (msg.method === 'tools/call') {
    try {
      return reply(text(await call(msg.params?.name ?? '', msg.params?.arguments ?? {}, run, agent, garden, milestones)))
    } catch (error) {
      return reply(text((error as Error).message, true))
    }
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
}
