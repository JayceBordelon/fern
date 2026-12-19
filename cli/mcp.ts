// The garden's MCP tools, served over streamable HTTP at /mcp: milestones, roles_list and the worker tools. A
// request names its run in the X-Fern-Run header (and a worker its own id in X-Fern-Agent), which Fern sets when it
// launches a harness.
import { loadRoles } from './config'
import { cleanTitle } from './ingest'
import { SIZES, TASKS } from './router'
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
    description: 'Start a background worker. Fern picks the model and effort for the task and returns its id, route and reason. The interactive Claude Code driver with the Fern mod gets the result automatically. Set full_access only when the user asked for it for this task.',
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
  { name: 'worker_send', description: 'Send an idle worker a follow-up message in the same session. The Fern mod reports each new result automatically.', inputSchema: { type: 'object', properties: { worker: { type: 'string' }, message: { type: 'string' } }, required: ['worker', 'message'] } },
  { name: 'worker_stop', description: 'Stop a working worker.', inputSchema: { type: 'object', properties: { worker: { type: 'string' } }, required: ['worker'] } },
]

export type Milestones = (run: string, agent: string, done: number, total: number, label: string, title?: string) => void | Promise<void>

type Rpc = { jsonrpc: '2.0'; id?: string | number; method: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } }

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) })

async function call(name: string, args: Record<string, unknown>, run: string | null, agent: string | null, workers: Workers, milestones: Milestones) {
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
export async function handle(msg: Rpc, run: string | null, agent: string | null, workers: Workers, milestones: Milestones, version: string) {
  if (msg.id === undefined) return null
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fern-garden', version } })
  if (msg.method === 'ping') return reply({})
  if (msg.method === 'tools/list') return reply({ tools: TOOLS })
  if (msg.method === 'tools/call') {
    try {
      return reply(text(await call(msg.params?.name ?? '', msg.params?.arguments ?? {}, run, agent, workers, milestones)))
    } catch (error) {
      return reply(text((error as Error).message, true))
    }
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
}
